import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {cpSync,existsSync,mkdirSync,readFileSync,readlinkSync,renameSync,symlinkSync,unlinkSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {digest,sha256} from "../../src/kernel/hash.mjs";
import {call,ready,snapshot} from "../helpers/core-public.mjs";
import {confirmation,interruptedFinish} from "../helpers/interrupted-finish.mjs";
import {bin} from "../helpers/packed.mjs";

const refused=r=>assert.notEqual(r.status,"READY");
const code=(r,reason)=>{refused(r);assert.equal(r.reasons[0].code,reason);};

test("Прерванный writing завершается отказом, работа продолжается после отдельной перепривязки и проверки попытки",async t=>{
  const f=await interruptedFinish(t);
  const {root,options,pkg,key,open,bytes,load,pending,preview,apply,witness,begun,lease,unit,id}=f;
  const before=bytes(),state=load().state;
  const files=()=>[snapshot(join(root,"openspec")),readFileSync(join(root,".git","index")),snapshot(join(root,"src"))];
  const initial=files();
  const client=open({actor:options.actor});
  const read=action=>client.read({action,id});
  const inspect=()=>pkg.rebindLocalRegistry(options,{mode:"preview"});
  code(inspect(),"RECOVERY_REQUIRED");
  code(await read("status"),"STATE_UNAVAILABLE");
  refused(await client.recover(key));
  const view=ready(await preview());
  assert.equal(view.recovered,false);
  assert.equal(view.id,id);
  assert.equal(view.unit,unit);
  assert.equal(view.operationId,key.operationId);
  assert.equal(view.phase,"writing");
  assert.equal(view.files,"before");
  assert.equal(view.head,witness.head);
  assert.equal(view.witnessHash,digest(witness));
  assert.equal(view.journalHash,sha256(before[0]));
  assert.equal(view.projectVersion,state.version);
  assert.equal(view.resultVersion,state.version+1);
  assert.deepEqual(view.expiresAt,[lease.expiresAt]);
  assert.equal(view.digest,ready(await preview()).digest);
  assert.equal(existsSync(view.backup),false);
  assert.deepEqual(bytes(),before);
  const result=ready(await apply(view));
  assert.deepEqual(result,{...view,recovered:true});
  assert.equal(result.finish,"EFFECT_REJECTED");
  assert.equal(result.rebindRequired,true);
  assert.deepEqual(["project.json","clock","registered"].map(name=>readFileSync(join(result.backup,name))),before);
  assert.deepEqual(bytes()[2],before[2]);
  assert.ok(JSON.parse(bytes()[1]).time>=lease.expiresAt);
  assert.deepEqual(files(),initial);
  const recovered=load().state;
  assert.equal(recovered.version,state.version+1);
  for(const field of ["changes","registry","lease","snapshots"]) assert.deepEqual(recovered[field],state[field]);
  assert.equal(pending().phase,"done");
  code(pending().result,"EFFECT_REJECTED");
  assert.equal(pending().proof.reconciledBy.session,options.actor.session);
  assert.deepEqual(ready(await apply(view)),result);
  assert.deepEqual(load().state,recovered);
  code(await read("status"),"STATE_UNAVAILABLE");

  const next=ready(inspect());
  assert.notEqual(next.backup,result.backup);
  ready(pkg.rebindLocalRegistry(options,{mode:"apply",digest:next.digest,confirm:true}));
  assert.deepEqual(readFileSync(join(next.backup,"project.json")),bytes()[0]);
  assert.deepEqual(readFileSync(join(result.backup,"project.json")),before[0]);
  refused(await apply(view));
  code(await client.recover(key),"EFFECT_REJECTED");
  code(await open().apply({...key,id,unit,action:"finish"}),"EFFECT_REJECTED");
  const sibling=pkg.createPlanStageCore({...f.clients[1],root:f.sibling});
  for(const api of [client,sibling]) {
    const status=ready(await api.read({id,action:"status"}));
    assert.deepEqual(status.stamp,begun.stamp);
    assert.equal(status.progress[unit],"in_progress");
    assert.equal(ready(await api.read({id,action:"history"})).events.some(e=>e.type==="finish"),false);
    assert.deepEqual(ready(await api.read({id,action:"registry"})).registry.entries,[]);
  }
  const step={id,unit,expected:begun.stamp};
  const held=await call(client,{...step,action:"claim"});
  assert.notEqual(held.lease.leaseId,lease.leaseId);
  const begin={...step,action:"begin"};
  const unknown=ready(await client.preview(begin));
  code(unknown.context.resume,"ATTEMPT_UNAVAILABLE");
  assert.equal(unknown.context.canEdit,false);
  assert.equal(unknown.context.attempts[0].id,begun.attempt.id);
  const checked=open({actor:options.actor,inspectAttempt(row,{baseline}) {
    assert.equal(row.id,begun.attempt.id);
    assert.equal(baseline.head,witness.head);
    assert.deepEqual(row.operations,[]);
    assert.equal(readFileSync(join(root,"src/a"),"utf8"),"first change\n");
    return {status:"READY",value:{mode:"transfer",proof:digest({witness,row,baseline}),complete:true}};
  }});
  const transfer=ready(await checked.preview(begin));
  assert.equal(ready(transfer.context.resume).value.mode,"transfer");
  const started=ready(await checked.apply({...begin,operationId:transfer.operationId,digest:transfer.digest,
    confirmation:transfer.confirmation}));
  assert.equal(started.canEdit,true);
  await call(checked,{action:"finish",id,unit,expected:started.stamp});
  const events=ready(await read("history")).events.filter(e=>e.type==="finish");
  assert.equal(events.length,1);
  assert.notEqual(events[0].operationId,key.operationId);
  code(await client.recover(key),"EFFECT_REJECTED");
});

test("В связанном дереве ссылка вне задачи сверяется с Git без перехода к каталогу",async t=>{
  const name=".claude/skills",target="../.agents/skills";
  const {root,preview,apply,bytes,git,path,original}=await interruptedFinish(t,{linked:true,beforeCommit({root,put,git}) {
    put(".agents/skills/example.md","Example\n");
    mkdirSync(join(root,".claude"));
    symlinkSync(target,join(root,name),"dir");
    git("add","-f",name,".agents/skills/example.md");
  }});
  const link=join(root,name),before=bytes();
  assert.match(git("ls-tree","HEAD",name),/^120000 blob /);
  const view=ready(await preview());
  // Тот же каталог по иному пути и обычный файл с байтами объекта Git
  // не эквивалентны сохранённой ссылке.
  for(const replace of [()=>symlinkSync("../.agents/./skills",link,"dir"),()=>writeFileSync(link,target)]) {
    unlinkSync(link);
    replace();
    refused(await preview());
    refused(await apply(view));
    assert.deepEqual(bytes(),before);
    assert.equal(existsSync(view.backup),false);
  }
  unlinkSync(link);
  symlinkSync(target,link,"dir");
  refused(await apply(view)); // Новая физическая ссылка требует нового просмотра.
  assert.deepEqual(bytes(),before);
  const result=ready(await apply(ready(await preview())));
  assert.equal(result.finish,"EFFECT_REJECTED");
  assert.equal(result.recovered,true);
  assert.equal(readlinkSync(link),target);
  assert.equal(readFileSync(join(root,path,"tasks.md"),"utf8"),original);
});

test("Установленный CLI требует подтверждение именно просмотренной операции до подготовки замен",async t=>{
  const {root,env,witness,bytes,load}=await interruptedFinish(t,{phase:"pending"});
  const file=join(env.HOME,"witness.json"),token="d".repeat(64);
  writeFileSync(file,JSON.stringify(witness),{mode:0o600});
  function run(mode,input={},session=token) {
    const out=spawnSync(process.execPath,[bin,"core","local-recover-finish",mode,"--json"],{
      cwd:root,env:{...env,PLANSTAGE_SESSION:session,PLANSTAGE_FINISH_WITNESS:file},
      input:JSON.stringify(input),encoding:"utf8",timeout:60000});
    assert.ok(out.stdout,out.stderr);
    assert.equal(out.stdout.includes(token),false);
    assert.equal(out.stdout.includes("first change"),false);
    const result=JSON.parse(out.stdout);
    assert.equal(out.status,{READY:0,BLOCKED:1,UNKNOWN:2}[result.status]);
    return result;
  }
  const before=bytes();
  const view=ready(run("--preview"));
  assert.equal(view.phase,"pending");
  const {mode,...confirm}=confirmation(view.digest);
  refused(run("--preview",{root}));
  refused(run("--apply",{...confirm,mode}));
  refused(run("--apply",{...confirm,copiesStopped:false}));
  refused(run("--apply",{...confirm,originalFilesConfirmed:false}));
  refused(run("--apply",confirm,"a".repeat(64)));
  writeFileSync(file,JSON.stringify({...witness,revoked:true}));
  refused(run("--apply",confirm));
  assert.deepEqual(bytes(),before);
  writeFileSync(file,JSON.stringify(witness));
  const result=ready(run("--apply",confirm));
  assert.equal(result.recovered,true);
  assert.deepEqual(ready(run("--apply",confirm)),result);
  assert.equal(load().state.version,view.projectVersion+1);
});

test("Свидетельство, полномочия, физическая привязка и точный состав рабочих файлов обязательны",async t=>{
  const {root,env,options,preview,apply,witness,sibling,bytes,put,path,git,commit,clock,journal,load,pending}=await interruptedFinish(t);
  const before=bytes(),view=ready(await preview());
  const actor=options.actor;
  for(const extra of [{actor:undefined},{actor:{...actor,revoked:true}},{actor:{...actor,session:"other"}},
    {actor:{...actor,expiresAt:"2001-01-01T00:00:00Z"}},{actor:{...actor,source:"gitlab"}},
    {state:{}},{shared:true},{source:{}},{finishWitness:undefined},{finishWitness:()=>{throw Error("unavailable");}},
    {root:sibling,projectBinding:{...options.projectBinding,root:sibling,store:sibling}}]) refused(await apply(view,extra));
  refused(await preview({root:sibling,projectBinding:{...options.projectBinding,root:sibling,store:sibling}}));
  for(const mutation of [{digest:digest("other")},{operationId:"other"},{revoked:true},{storePath:sibling},
    {root:sibling},{gitDir:sibling},{gitCommonDir:sibling},{revision:witness.revision+1},{result:digest("other")},{head:"0".repeat(40)}])
    refused(await preview({finishWitness:()=>({...witness,...mutation})}));
  const design=join(root,path,"design.md"),manual=readFileSync(design);
  writeFileSync(design,"manual change");
  refused(await preview());
  unlinkSync(design);
  symlinkSync(join(sibling,path,"design.md"),design);
  refused(await preview());
  unlinkSync(design);
  writeFileSync(design,manual);
  refused(await apply(view)); // Тот же текст в другом файле.
  put(path+"extra.md","extra");
  refused(await preview());
  unlinkSync(join(root,path,"extra.md"));
  git("update-index","--assume-unchanged","src/a");
  put("src/a","hidden change\n");
  refused(await preview());
  git("update-index","--no-assume-unchanged","src/a");
  git("add","src/a");
  put("src/a","first change\n");
  refused(await preview()); // В рабочей копии прежние байты, изменён только индекс.
  git("add","src/a");
  const restored=ready(await preview());
  const corrupted=load();
  corrupted.state.snapshots[pending().request.effect.snapshot.sha256].after["tasks.md"]="";
  corrupted.checksum=digest(corrupted.state);
  writeFileSync(journal,JSON.stringify(corrupted));
  refused(await preview());
  writeFileSync(journal,before[0]);
  writeFileSync(clock,JSON.stringify({time:0,checksum:digest("other")}));
  refused(await preview());
  writeFileSync(clock,before[1]);
  const dir=join(root,".git"),old=join(env.HOME,"moved-again");
  renameSync(dir,old);
  cpSync(old,dir,{recursive:true});
  refused(await apply(restored));
  const fresh=ready(await preview());
  commit("-qm","New head","--allow-empty");
  refused(await apply(fresh));
  refused(await preview());
  assert.deepEqual(bytes(),before);
});

test("Нельзя принять частичную либо полную запись отметок из двух списков",async t=>{
  const {preview,apply,bytes,load,pending,put,path,journal}=await interruptedFinish(t,{multi:true});
  const before=bytes(),view=ready(await preview());
  const row=pending();
  const saved=load().state.snapshots[row.request.effect.snapshot.sha256];
  assert.equal(saved.choice.writes.length,2);
  for(const name of saved.choice.writes) {
    put(path+name,Buffer.from(saved.after[name],"base64"));
    refused(await preview());
    refused(await apply(view));
    assert.deepEqual(bytes(),before);
  }
  for(const name of saved.choice.writes) put(path+name,Buffer.from(saved.before[name],"base64"));
  const envelope=load();
  Object.values(envelope.state.plan).find(r=>r.phase==="pending").localPhase="written";
  envelope.checksum=digest(envelope.state);
  writeFileSync(journal,JSON.stringify(envelope));
  refused(await preview());
});

test("Активный резерв препятствует отказу даже при исходных файлах",async t=>{
  const {preview,bytes}=await interruptedFinish(t,{expired:false});
  const before=bytes();
  code(await preview(),"ACTIVE_RESERVATION");
  assert.deepEqual(bytes(),before);
});

test("Два сеанса не публикуют два отказа, задержанный клиент не завершает исходную запись",async t=>{
  const {root,preview,apply,options,bytes,load,pending,originalClient,key,id,unit,original,path}=await interruptedFinish(t);
  const {lockedChange}=await import("../../dist/storage/transactions.mjs");
  const other={actor:{...options.actor,session:"competing"}};
  const before=bytes(),first=ready(await preview()),second=ready(await preview(other));
  assert.notEqual(first.digest,second.digest);
  await lockedChange(root,async lock=>{
    refused(await apply(first));
    lock.check();
    assert.deepEqual(bytes(),before);
  });
  const results=await Promise.all([apply(first),apply(second,other)]);
  const winner=results.findIndex(r=>r.status==="READY");
  assert.notEqual(winner,-1,JSON.stringify(results));
  refused(results[1-winner]);
  const committed=load().state;
  assert.equal(committed.version,first.projectVersion+1);
  assert.equal(pending().proof.reconciledBy.session,[options,other][winner].actor.session);
  refused(await originalClient.apply({...key,id,unit,action:"finish"}));
  assert.deepEqual(load().state,committed);
  assert.equal(readFileSync(join(root,path,"tasks.md"),"utf8"),original);
});

test("Отзыв допуска recover после просмотра или под блокировкой не меняет реестр",async t=>{
  let status="READY";
  const {preview,apply,key,bytes}=await interruptedFinish(t,{authorize:()=>({status})});
  const before=bytes(),view=ready(await preview());
  status="BLOCKED";
  code(await apply(view),"EXTENSION_DECISION");
  status="UNKNOWN";
  code(await preview(),"EXTENSION_DECISION");
  status="READY";
  code(await preview({observe:()=>({status:"UNKNOWN"})}),"ACCESS_UNAVAILABLE");
  for(const denyAt of [1,2]) {
    const calls=[];
    const result=await apply(view,{observe:query=>{
      calls.push(query);
      return {status:calls.length===denyAt?"BLOCKED":"READY"};
    }});
    code(result,"ACCESS_UNAVAILABLE");
    assert.equal(calls.length,denyAt);
    for(const query of calls) {
      assert.equal(query.action,"recover");
      assert.equal(query.phase,"recover");
      assert.equal(query.operationId,key.operationId);
      assert.deepEqual(query.stamp,key.expected);
    }
    assert.deepEqual(bytes(),before);
  }
});
