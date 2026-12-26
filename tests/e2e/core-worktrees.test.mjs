import test from "node:test";
import fs from "node:fs";
import {syncBuiltinESMExports} from "node:module";
import assert from "node:assert/strict";
import {execFileSync,spawn} from "node:child_process";
import {pathToFileURL} from "node:url";
import {join} from "node:path";
import {existsSync,mkdtempSync,readFileSync,readdirSync,realpathSync,renameSync,writeFileSync} from "node:fs";
import {catalog,ready,call} from "../helpers/core-public.mjs";
import {clones} from "../helpers/core-clones.mjs";
import {sha256} from "../../src/kernel/hash.mjs";
import {installedModule} from "../helpers/openspec.mjs";
import {temp,projectEnv} from "../helpers/packed.mjs";
import {testSource} from "../helpers/core-source.mjs";

const {localRevisionSource}=await installedModule("kernel/store");
const {createStateClient}=await installedModule("kernel/revisions");
const {policyProof}=await installedModule("kernel/project");
const commit=git=>{
  git("add",".planstage/core.yaml","openspec");
  git("-c","user.name=t","-c","user.email=t@example.org","commit","-qm","project");
};
const coordination={registry:"local",exclusivity:"task"};
const scratch=()=>realpathSync(mkdtempSync(join(temp,"peer-")));
const isolated=(root,protocol="")=>({...projectEnv(root),
  GIT_ALLOW_PROTOCOL:protocol,GIT_OPTIONAL_LOCKS:"0",XDG_STATE_HOME:join(root,".state")});
const actor=session=>({id:"alice",session,workspace:"copy-"+session});
const open=(root,session,extra={})=>({root,actor:actor(session),finishFacts:{criteria:{"T-01":true}},
  archiveFacts:{required:true},...extra});
const stateFiles=root=>readdirSync(join(root,".git")).filter(s=>s.startsWith("planstage-"));

for(const leases of [false,true]) test("07. Первое чтение не создаёт историю, registry local="+leases,async t=>{
  const config=leases?{coordination}:{};
  const {root,api,git,request,pkg}=await catalog(t,config);
  commit(git);
  const peer=scratch();
  git("worktree","add","--quiet","--detach",peer);
  assert.deepEqual(stateFiles(root),[]);
  for(const client of [api,pkg.createPlanStageCore(open(peer,"b"))]) {
    const list=ready(await client.read({action:"list"}));
    assert.deepEqual(list.plans,[]);
    assert.deepEqual(list.history,[]);
  }
  ready(await api.preview(request));
  assert.deepEqual(stateFiles(root),[]);
  const project={version:4,project:"store",...config};
  const state=createStateClient({root:peer,project:"store",store:"main",...config,
    policyHash:policyProof({projectBinding:{}},project)});
  const view=await state.registry({actor:"alice",session:"b",workspace:"copy-b"}).read();
  assert.equal(view.status,"READY",JSON.stringify(view.reasons));
  assert.deepEqual(view.value.entries,[]);
  assert.deepEqual(stateFiles(root),[]);
  const source=localRevisionSource(peer);
  assert.equal(source.read(),null);
  // До прерванной первой записи могла сохраниться только граница часов.
  source.observeTime(Date.now()+86400000,0);
  const registry=()=>createStateClient({root,project:"store",store:"main",...config,
    policyHash:policyProof({projectBinding:{}},project)}).registry({actor:"alice",session:"a",workspace:"copy-a"});
  const clock=join(source.file,"../clock");
  const original=readFileSync(clock);
  const rollback=await registry().read();
  assert.equal(rollback.status,"UNKNOWN");
  assert.equal(rollback.reasons[0].code,"CLOCK_ROLLBACK");
  assert.deepEqual(readFileSync(clock),original);
  writeFileSync(clock,"{}");
  assert.equal((await registry().read()).status,"UNKNOWN");
  assert.equal(source.read(),null);
});

// Каждый участник открывает пакет заново. Барьер после preview не позволяет
// одному процессу завершить действие до получения второго просмотра.
const worker=`
import {createPlanStageCore} from "planstage";
import fs from "node:fs";
import {syncBuiltinESMExports} from "node:module";
import {basename} from "node:path";
const {options,cmd,interrupt}=JSON.parse(process.argv[1]);
const api=createPlanStageCore(options);
const preview=await api.preview(cmd);
if(preview.status!=="READY") throw Error(JSON.stringify(preview.reasons));
const {operationId,digest,confirmation}=preview;
const apply={...cmd,operationId,digest,...(confirmation&&{confirmation})};
process.once("message",async()=>{
  if(interrupt) {
    const rename=fs.renameSync;
    fs.renameSync=(from,to)=>{
      if(basename(to)==="project.json" && basename(from).startsWith(".pending-") &&
          fs.readFileSync(interrupt,"utf8").includes("[x]")) process.exit(77);
      return rename(from,to);
    };
    syncBuiltinESMExports();
  }
  const result=await api.apply(apply);
  process.send({result},()=>process.disconnect());
});
process.send({apply});
`;
function participant(options,cmd,interrupt) {
  const started=Promise.withResolvers(),done=Promise.withResolvers();
  let proposal,result;
  const child=spawn(process.execPath,["--input-type=module","-e",worker,JSON.stringify({options,cmd,interrupt})],
    {cwd:options.root,env:isolated(options.root),
      timeout:60000,stdio:["ignore","ignore","inherit","ipc"]});
  child.on("message",message=>{
    if(message.apply) started.resolve(proposal=message.apply);
    else result=message.result;
  });
  const fail=error=>proposal?done.reject(error):started.reject(error);
  child.once("error",fail);
  child.once("exit",code=>{
    if(interrupt && code===77 && proposal) done.resolve(proposal);
    else if(code===0 && result) done.resolve(result);
    else fail(Error("Дочерний процесс завершился с кодом "+code));
  });
  return {started:started.promise,async apply(){child.send("go");return done.promise;},stop:()=>child.kill()};
}
async function race(t,options,cmd) {
  const children=options.map(o=>participant(o,cmd));
  t.after(()=>children.forEach(child=>child.stop()));
  const proposals=await Promise.all(children.map(c=>c.started));
  const results=await Promise.all(children.map(c=>c.apply()));
  const winners=results.map(r=>r.status==="READY");
  assert.equal(winners.filter(Boolean).length,1,JSON.stringify(results.map(r=>[r.status,r.reasons])));
  const winner=winners.indexOf(true);
  return {winner,success:results[winner],stale:proposals[1-winner]};
}
async function pair(t,leases,finished=false) {
  const f=await catalog(t,leases?{coordination}:{});
  const {root,git,request,id,unit,pkg}=f;
  const options=[open(root,"a"),open(scratch(),"b")];
  const api=pkg.createPlanStageCore(options[0]);
  const draft=await call(api,request);
  let {stamp:expected}=await call(api,{action:"activate",id,expected:draft.stamp});
  if(finished) ({stamp:expected}=await call(api,{id,unit,expected,action:"finish"}));
  commit(git);
  const peer=options[1].root;
  git("worktree","add","--quiet","--detach",peer);
  assert.notEqual(root,peer);
  assert.equal(localRevisionSource(root).file,localRevisionSource(peer).file);
  const client=i=>pkg.createPlanStageCore(options[i]);
  assert.deepEqual(ready(await client(1).read({action:"status",id})).stamp,expected);
  return {...f,expected,options,client,peer};
}
async function refusesShared(t,pkg,options) {
  const source=testSource(t,options.root,{file:"memory://unused",read:()=>null});
  const result=await pkg.createPlanStageCore({...options,source}).read({action:"settings"});
  assert.equal(result.reasons[0]?.code,"LOCAL_HISTORY",JSON.stringify(result.reasons));
}

test("07. Закрытая история в соседнем дереве сохраняется при отказе registry-bind",async t=>{
  const {cli}=await clones(t,{...coordination,registry:"shared"});
  ready(cli(0,"registry-init"));
  const {client,root,peer,expected,id,unit}=await pair(t,true);
  const owner=client(0);
  await call(owner,{action:"claim",id,unit,expected});
  const begun=await call(owner,{action:"begin",id,unit,expected});
  const done=await call(owner,{action:"finish",id,unit,expected:begun.stamp});
  const closed=await call(owner,{action:"complete",id,expected:done.stamp});
  const history=ready(await owner.read({action:"history",id}));
  assert.equal(history.events.at(-1).type,"complete");
  assert.deepEqual(ready(await client(1).read({action:"history",id})),history);
  const common=join(root,".git");
  const journal=()=>readdirSync(common,{recursive:true}).filter(name=>name.startsWith("planstage-"))
    .sort().map(name=>{
      const path=join(common,name);
      return [name,fs.statSync(path).isFile()?sha256(readFileSync(path)):null];
    });
  const before=journal(),file=localRevisionSource(root).file;
  assert.ok(before.some(([name,hash])=>join(common,name)===file&&hash));
  const result=cli(0,"registry-bind",{},{},peer);
  assert.equal(result.status,"BLOCKED");
  assert.equal(result.reasons[0].code,"LOCAL_HISTORY");
  const after=journal();
  assert.deepEqual(after,before);
  t.diagnostic(JSON.stringify({code:result.reasons[0].code,before,after}));
  assert.deepEqual(ready(await client(1).read({action:"receipt",id})).receipt,closed.receipt);
});

test("07. Два процесса запрашивают один резерв, чужой сеанс не продлевает его",async t=>{
  const {client,options,expected,id,unit,pkg}=await pair(t,true);
  const {winner,success,stale}=await race(t,options,{expected,id,unit,action:"claim"});
  const other=client(1-winner);
  const held=async()=>ready(await other.read({id,action:"registry"})).registry.entries;
  assert.deepEqual(await held(),[success.lease]);
  assert.equal(success.lease.session,options[winner].actor.session);
  const late=await other.apply(stale);
  assert.equal(late.status,"BLOCKED",JSON.stringify(late.reasons));
  const renewal=await other.preview({id,unit,expected,action:"renew"});
  assert.equal(renewal.status,"BLOCKED",JSON.stringify(renewal.reasons));
  assert.deepEqual(await held(),[success.lease]);
  await refusesShared(t,pkg,options[1-winner]);
});

test("Передача резерва между деревьями отменяет просмотр begin и его повтор",async t=>{
  const {client,options,expected,id,unit,path}=await pair(t,true);
  const first=client(0),second=client(1);
  const claim={expected,id,unit,action:"claim"};
  const begin={...claim,action:"begin"};
  await call(first,claim);
  const {operationId,digest,confirmation}=ready(await first.preview(begin));
  assert.ok(confirmation);
  const stale={...begin,operationId,digest};
  await call(first,{...claim,action:"release"});
  const {lease}=await call(second,claim);
  const read=async action=>ready(await second.read({id,action}));
  const files=()=>options.map(({root})=>readFileSync(join(root,path,"tasks.md")));
  const before=files(),history=await read("history");
  for(const request of [stale,{...stale,confirmation}]) {
    const result=await client(0).apply(request);
    assert.equal(result.status,"BLOCKED",JSON.stringify(result.reasons));
    assert.deepEqual(result.reasons.map(reason=>[reason.code,reason.unit]),[["UNIT_BUSY",unit]]);
    assert.deepEqual((await read("registry")).registry.entries,[lease]);
    assert.deepEqual(await read("history"),history);
    assert.deepEqual(files(),before);
  }
  const started=await call(second,begin);
  const retry=await client(0).apply({...stale,confirmation});
  assert.equal(retry.status,"BLOCKED");
  assert.deepEqual(retry.reasons.map(reason=>reason.code),["STALE_REVISION"]);
  assert.equal((await read("history")).events.filter(e=>e.type==="begin").length,1);
  assert.deepEqual((await read("status")).stamp,started.stamp);
  assert.deepEqual(files(),before);
});

for(const action of ["finish","complete"]) test("07. Два процесса без резервов, один "+action,async t=>{
  const {client,options,expected,id,unit,path,pkg}=await pair(t,false,action==="complete");
  const file=({root})=>join(root,path,"tasks.md");
  const before=options.map(o=>readFileSync(file(o)));
  const {winner,success,stale}=await race(t,options,{expected,id,action,...(action==="finish"&&{unit})});
  const other=client(1-winner);
  const late=await other.apply(stale);
  assert.equal(late.status,"BLOCKED",JSON.stringify(late.reasons));
  const history=ready(await other.read({action:"history",id}));
  assert.equal(history.events.filter(e=>e.type===action).length,1);
  assert.deepEqual(readFileSync(file(options[1-winner])),before[1-winner]);
  if(action==="complete") {
    assert.equal(existsSync(file(options[winner])),false);
    assert.deepEqual(ready(await other.read({action:"receipt",id})).receipt,success.receipt);
  } else {
    assert.match(readFileSync(file(options[winner]),"utf8"),/\[x\]/);
    assert.deepEqual(ready(await other.read({action:"status",id})).stamp,success.stamp);
  }
  await refusesShared(t,pkg,options[1-winner]);
});

test("07. Обрыв записи после отметки finish, перезапуск, индекс и файлы соседнего дерева",async t=>{
  const {client,options,expected,id,unit,root,peer,path}=await pair(t,false);
  const git=(...args)=>execFileSync("git",args,{cwd:peer,env:isolated(peer)});
  const index=git("rev-parse","--path-format=absolute","--git-path","index").toString().trim();
  const task=join(peer,path,"tasks.md");
  writeFileSync(join(peer,"manual"),"в индексе");
  git("add","manual");
  writeFileSync(join(peer,"manual"),"в рабочем дереве");
  const snapshot=()=>[index,task,join(peer,"manual")].map(file=>readFileSync(file));
  const before=snapshot();
  const worker=participant(options[0],{id,unit,expected,action:"finish"},join(root,path,"tasks.md"));
  t.after(worker.stop);
  await worker.started;
  const {operationId,digest}=await worker.apply();
  const key={expected,operationId,digest};
  assert.match(readFileSync(join(root,path,"tasks.md"),"utf8"),/\[x\]/);
  assert.notEqual((await client(1).recover(key)).status,"READY");
  assert.deepEqual(snapshot(),before);
  const result=ready(await client(0).recover(key));
  assert.deepEqual(ready(await client(1).read({action:"status",id})).stamp,result.stamp);
  assert.equal(ready(await client(1).read({action:"history",id})).events.filter(e=>e.type==="finish").length,1);
  assert.deepEqual(snapshot(),before);
});

test("07. Попытка видна соседнему дереву, локальная история не переходит в независимый клон",async t=>{
  const {client,options,expected,id,unit,root,peer,pkg}=await pair(t,false);
  const begun=await call(client(0),{id,unit,expected,action:"begin"});
  const history=ready(await client(1).read({id,action:"history"}));
  assert.ok(history.events.some(e=>e.type==="begin"));
  await refusesShared(t,pkg,options[1]);
  const clone=scratch();
  execFileSync("git",["clone","-q","--no-local",root,clone],{env:isolated(clone,"file")});
  const independent=pkg.createPlanStageCore(open(clone,"third"));
  assert.notEqual((await independent.read({action:"history",id})).status,"READY");
  assert.deepEqual(stateFiles(clone),[]);
  assert.notEqual(localRevisionSource(clone).file,localRevisionSource(peer).file);
  assert.deepEqual(ready(await client(1).read({id,action:"status"})).stamp,begun.stamp);
});

test("07. Без Git журнал появляется в каталоге проекта только после подтверждения",async t=>{
  const {root,api,request,id,pkg}=await catalog(t);
  renameSync(join(root,".git"),join(scratch(),"git"));
  const file=join(root,".planstage/local-core/project.json");
  assert.equal(localRevisionSource(root).file,file);
  ready(await api.read({action:"list"}));
  ready(await api.preview(request));
  assert.equal(existsSync(file),false);
  const {stamp}=await call(api,request);
  assert.ok(existsSync(file));
  const next=pkg.createPlanStageCore(open(root,"restart"));
  assert.deepEqual(ready(await next.read({action:"status",id})).stamp,stamp);
});

test("07. Короткая блокировка локальной записи не прерывает параллельное чтение реестра",async t=>{
  const {claim}=await installedModule("storage/git-files");
  const {root}=await catalog(t);
  const policyHash=policyProof({projectBinding:{}},{version:4,project:"store"});
  const state=createStateClient({root,project:"store",store:"main",policyHash});
  const initial=await state.setPolicy(0,policyHash);
  assert.equal(initial.status,"READY");
  const db=localRevisionSource(root);
  const dir=join(db.file,"..");
  const release=claim(dir,{atomicRelease:true});
  const clock=claim(dir,{atomicRelease:true,name:"clock-lock"});
  const timer=setTimeout(()=>{clock();release();},60);
  try {
    const view=await state.registry({actor:"alice",session:"a",workspace:"copy-a"}).read();
    assert.equal(view.status,"READY",JSON.stringify(view.reasons));
    assert.equal(db.read().state.version,initial.value.version);
  } finally {
    clearTimeout(timer);
  }
});

test("07. Фиксация без резервов ждёт освобождения lock между stat и чтением владельца",async t=>{
  const {claim}=await installedModule("storage/git-files");
  const {root}=await catalog(t);
  const policyHash=policyProof({projectBinding:{}},{version:4,project:"store"});
  const state=createStateClient({root,project:"store",store:"main",policyHash});
  const initial=await state.setPolicy(0,policyHash);
  assert.equal(initial.status,"READY");
  const dir=join(localRevisionSource(root).file,"..");
  const release=claim(dir,{atomicRelease:true});
  const original=fs.readdirSync;
  let released=false;
  const mock=t.mock.method(fs,"readdirSync",(path,...args)=>{
    if(path===join(dir,"lock") && !released) {
      released=true;
      release();
    }
    return original(path,...args);
  });
  syncBuiltinESMExports();
  try {
    const next=await state.setPolicy(initial.value.version,policyHash,{changed:true});
    assert.ok(released);
    assert.equal(next.status,"READY",JSON.stringify(next.reasons));
    assert.equal(next.value.version,initial.value.version+1);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
    if(!released) release();
  }
});

for(const file of ["local-core.registered","local-core/project.json","local-core/clock"])
test("12. Смена области запрещена при единственном файле "+file,async t=>{
  const {root,api,request}=await catalog(t);
  fs.mkdirSync(join(root,".planstage/local-core"),{recursive:true});
  writeFileSync(join(root,".planstage",file),"retained");
  assert.equal((await api.preview(request)).status,"UNKNOWN");
  assert.deepEqual(stateFiles(root),[]);
});

test("12. Два процесса не публикуют первые записи в разных областях при git init",t=>{
  const root=scratch(),source=localRevisionSource(root);
  const original=fs.openSync;
  let second;
  // Второй процесс запускается после последнего guard перед созданием метки.
  fs.openSync=function(path,...args) {
    if(path===join(root,".planstage/local-core.registered")){
      execFileSync("git",["init","-q"],{cwd:root,env:isolated(root)});
      second=execFileSync(process.execPath,["--input-type=module","-e",`
        import {localRevisionSource} from ${JSON.stringify(pathToFileURL(join(temp,"node_modules/planstage/dist/kernel/store.mjs")).href)};
        try {console.log(localRevisionSource(process.cwd()).compareAndSwap(null,{state:{},checksum:"second"}))}
        catch(error) {console.log(["EEXIST","ENOTEMPTY","EBUSY"].includes(error.code)?"denied":error.message)}
      `],{cwd:root,env:isolated(root),encoding:"utf8"}).trim();
    }
    return original(path,...args);
  };
  syncBuiltinESMExports();
  try {
    assert.equal(source.compareAndSwap(null,{state:{},checksum:"first"}),true);
    assert.equal(second,"denied");
    assert.deepEqual(stateFiles(root),[]);
  } finally {fs.openSync=original;syncBuiltinESMExports();}
});

test("12. Наблюдение времени до первой версии сохраняется при git init",()=>{
  const root=scratch();
  assert.ok(localRevisionSource(root).observeTime(99,0));
  execFileSync("git",["init","-q"],{cwd:root,env:isolated(root)});
  assert.throws(()=>localRevisionSource(root).observeTime(1,0),/JOURNAL_LOST/);
  assert.deepEqual(stateFiles(root),[]);
  assert.equal(JSON.parse(readFileSync(join(root,".planstage/local-core/clock"))).time,99);
});

test("12. При двух историях Git не получает приоритет",async t=>{
  const {root,api,request}=await catalog(t);
  await call(api,request);
  const files=stateFiles(root);
  const saved=join(scratch(),"saved");
  renameSync(join(root,".git"),saved);
  await call(api,request);
  // Вернуть исходный Git-каталог с уже существующим журналом.
  renameSync(saved,join(root,".git"));
  assert.equal((await api.preview(request)).status,"UNKNOWN");
  assert.deepEqual(stateFiles(root),files);
});
