import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync,spawn,spawnSync} from "node:child_process";
import {writeFileSync,existsSync,readFileSync,readdirSync,renameSync,statSync} from "node:fs";
import {join} from "node:path";
import {clones,clientRule} from "../helpers/core-clones.mjs";
import {call,catalog,ready} from "../helpers/core-public.mjs";

const shared={registry:"shared",exclusivity:"task"};
const localFiles=root=>readdirSync(join(root,".git")).filter(name=>/^planstage-core-[a-f0-9]{64}(\.registered)?$/.test(name));
const denied=(result,status)=>{
  if(status) assert.equal(result.status,status,JSON.stringify(result));
  else assert.ok(["BLOCKED","UNKNOWN"].includes(result.status),JSON.stringify(result));
};

// Обе заявки готовы до начала записи. Для init и bind отдельного просмотра нет.
const worker=`
  import {createPlanStageCore,runCoreCli} from "planstage";
  const {options,request,command}=JSON.parse(process.argv[1]);
  const api=createPlanStageCore(options);
  let apply;
  if(request) {
    const view=await api.preview(request);
    if(view.status!=="READY") throw Error(JSON.stringify(view.reasons));
    const {operationId,digest,confirmation}=view;
    apply={...request,operationId,digest,...(confirmation&&{confirmation})};
  }
  process.once("message",async()=>{
    if(command) process.exitCode=await runCoreCli([command,"--json"],options);
    else console.log(JSON.stringify(await api.apply(apply)));
    process.disconnect();
  });
  process.send("ready");
`;
async function race(env,participants) {
  const children=participants.map(({options,...args})=>{
    const child=spawn(process.execPath,["--input-type=module","-e",worker,JSON.stringify({options,...args})],
      {cwd:options.root,env,stdio:["ignore","pipe","inherit","ipc"],timeout:60000});
    let stdout="";
    child.stdout.setEncoding("utf8").on("data",chunk=>{stdout+=chunk;});
    const started=Promise.withResolvers();
    child.once("message",started.resolve);
    const done=new Promise((resolve,reject)=>{
      child.once("error",reject);
      child.once("close",code=>{
        started.reject(Error("Нет предпросмотра, код "+code));
        if(!stdout || ![0,1,2].includes(code)) reject(Error("Ошибка процесса "+code+" "+stdout));
        else resolve(stdout);
      });
    });
    done.catch(started.reject);
    return {child,started:started.promise,done};
  });
  try {
    await Promise.all(children.map(c=>c.started));
    for(const {child} of children) child.send("go");
    const results=(await Promise.all(children.map(c=>c.done))).map(raw=>JSON.parse(raw));
    assert.equal(results.filter(r=>r.status==="READY").length,1,JSON.stringify(results));
    return results;
  } finally {for(const {child} of children) child.kill();}
}

test("08. У двух клонов один источник shared/task, его политика отличается от local/task",async t=>{
  const local=await catalog(t,{coordination:{...shared,registry:"local"}});
  const personal=ready(await local.api.read({action:"settings"})).policy;
  const {api,cli,pkg,root,peer,db}=await clones(t,shared);
  denied(await api(0).read({action:"list"}),"UNKNOWN");
  assert.deepEqual(localFiles(root),[]);
  ready(cli(0,"registry-init"));
  const installed=pkg.sqliteBinding(root).read();
  assert.equal(installed.address,db);
  assert.ok(installed.id);
  assert.deepEqual(installed.roots,[root]);
  ready(cli(1,"registry-bind"));
  assert.deepEqual(pkg.sqliteBinding(peer).read(),{...installed,roots:[root,peer].sort()});
  const common=ready(await api(0).read({action:"settings"})).policy;
  assert.match(personal.policyHash,/^[a-f0-9]{64}$/);
  assert.match(common.policyHash,/^[a-f0-9]{64}$/);
  assert.notEqual(common.policyHash,personal.policyHash);
  assert.deepEqual(ready(cli(1,"settings")).policy,common);
  t.diagnostic(JSON.stringify({source:installed.id,generation:installed.generation,
    policyHash:{local:personal.policyHash,shared:common.policyHash}}));
  for(const i of [0,1]) {
    const list=ready(await api(i).read({action:"list"}));
    assert.deepEqual(list.plans,[]);
    assert.deepEqual(list.history,[]);
  }
});

test("08. C2 alice и bob получают один резерв, пропажа SQLite не открывает локальную запись",async t=>{
  const {cli,api,db,directory,env,clients,id,unit,request,put,git,peer}=await clones(t,shared);
  env.TMPDIR=env.HOME;
  denied(cli(0,"list"),"UNKNOWN");
  assert.equal(existsSync(db),false);
  denied(cli(0,"registry-init",{},{PLANSTAGE_REGISTRY_DIR:"relative"}));
  ready(cli(0,"registry-init"));
  denied(cli(1,"list"));
  ready(cli(1,"registry-bind"));
  const draft=await call(api(0),request);
  const {stamp:expected}=await call(api(0),{action:"activate",id,expected:draft.stamp});
  git("add","openspec");
  git("-c","user.name=t","-c","user.email=t@example.org","commit","-qm","graph");
  execFileSync("git",["pull","-q","--ff-only"],{cwd:peer,env});
  const ownerStatus=ready(await api(0).read({action:"status",id}));
  const bob={...clients[1],actor:{...clients[1].actor,id:"bob"}};
  const peerStatus=ready(await api(1,bob).read({action:"status",id}));
  assert.deepEqual(ownerStatus.stamp,expected);
  assert.deepEqual(peerStatus.stamp,ownerStatus.stamp);
  const participants=[clients[0],bob];
  const results=await race(env,participants.map(options=>({options,request:{action:"claim",id,unit,expected}})));
  assert.deepEqual(results.map(r=>r.status).sort(),["BLOCKED","READY"]);
  const winner=results.findIndex(r=>r.status==="READY");
  denied(results[1-winner],"BLOCKED");
  const lease=results[winner].lease;
  const {actor}=participants[winner];
  assert.equal(lease.actor,actor.id);
  assert.equal(lease.session,actor.session);
  assert.equal(lease.workspace,actor.workspace);
  denied(cli(1,"registry-init",{},{PLANSTAGE_REGISTRY_DIR:directory+"-other"}),"BLOCKED");
  assert.equal(existsSync(join(directory+"-other","registry.sqlite")),false);
  for(const i of [0,1]) assert.deepEqual(ready(cli(i,"registry",{id})).registry.entries,[lease]);
  // Новый клиент открывает базу заново. Часы до момента выдачи
  // не дают продлить резерв и не меняют его срок для второго клона.
  const real=Date.now();
  const clock=t.mock.method(Date,"now",()=>real-60_000);
  try {
    const refused=await api(winner,participants[winner]).preview({action:"renew",id,unit,expected});
    denied(refused,"UNKNOWN");
    assert.equal(refused.reasons[0].code,"CLOCK_ROLLBACK");
  } finally {clock.mock.restore();}
  assert.deepEqual(ready(cli(1-winner,"registry",{id})).registry.entries,[lease]);
  denied(cli(0,"list",{},{PLANSTAGE_REGISTRY_DIR:undefined}),"UNKNOWN");
  for(const coordination of [undefined,{registry:"local"}]) {
    put(".planstage/core.yaml",JSON.stringify({version:4,project:"store",coordination}));
    denied(cli(0,"list"));
    denied(await api(0).read({action:"status",id}));
  }
  put(".planstage/core.yaml",JSON.stringify({version:4,project:"store",coordination:shared}));
  renameSync(db,db+".saved");
  denied(cli(1,"status",{id}),"UNKNOWN");
  denied(await api(0).read({action:"list"}),"UNKNOWN");
  denied(cli(0,"registry-init"));
  assert.equal(existsSync(db),false);
  for(const {root} of clients) assert.deepEqual(localFiles(root),[]);
});

for(const interrupted of [false,true]) test("C2 SQLite "+(interrupted?
  "прерванный finish сверяется по действию Core и с исходным подтверждением критерия":
  "после потери успешного ответа finish новый процесс видит один результат"),async t=>{
  const {api,cli,clients,request,options,pkg,id,unit,root,env,path}=await clones(t,shared);
  env.TMPDIR=env.HOME;
  ready(cli(0,"registry-init"));
  ready(cli(1,"registry-bind"));
  const facts={finishFacts:options.finishFacts};
  const owner=api(0,facts);
  const draft=await call(owner,request);
  const {stamp}=await call(owner,{action:"activate",id,expected:draft.stamp});
  const {lease}=await call(owner,{action:"claim",id,unit,expected:stamp});
  const {stamp:expected}=await call(owner,{action:"begin",id,unit,expected:stamp});
  const finish={action:"finish",id,unit,expected};
  const {operationId,digest,confirmation}=ready(await owner.preview(finish));
  const saved={...finish,operationId,digest,confirmation};
  const file=join(root,path,"tasks.md");
  const marked=readFileSync(file,"utf8").replace("[ ]","[x]");
  assert.equal(marked.split("[x]").length-1,1);
  if(interrupted) {
    // Провайдер фактов недоступен между заменой файла и фиксацией результата.
    const broken=api(0,{...facts,observe(){
      if(readFileSync(file,"utf8")===marked) throw Error("offline");
      return {};
    }});
    const lost=await broken.apply(saved);
    denied(lost,"UNKNOWN");
    assert.equal(lost.reasons[0].code,"ACCESS_UNAVAILABLE");
    assert.deepEqual(lost.nextActions,["recover"]);
    assert.deepEqual(lost.recovery,{expected,operationId,digest});
    const pending=ready(cli(0,"status",{id}));
    assert.deepEqual(pending.nextActions,["recover"]);
    assert.equal(pending.pending.length,1);
    assert.deepEqual(pending.pending[0],{...lost.recovery,phase:"pending",action:"finish"});
    assert.equal(readFileSync(file,"utf8"),marked);
    const inode=statSync(file).ino;
    const fresh=api(0,facts);
    const result=ready(await fresh.recover(lost.recovery));
    assert.deepEqual(ready(await fresh.recover(lost.recovery)),result);
    assert.equal(statSync(file).ino,inode);
  } else {
    // Процесс подтверждает успех только тесту. Клиент не получает тело ответа.
    const script=`
      import {createPlanStageCore} from "planstage";
      import {readFileSync} from "node:fs";
      const {client,saved}=JSON.parse(readFileSync(0,"utf8"));
      const result=await createPlanStageCore(client).apply(saved);
      if(result.status!=="READY") throw Error(JSON.stringify(result.reasons));
    `;
    execFileSync(process.execPath,["--input-type=module","-e",script],{cwd:root,env,
      input:JSON.stringify({client:{...clients[0],...facts},saved})});
  }
  const status=ready(cli(0,"status",{id}));
  const history=ready(cli(0,"history",{id}));
  const registry=ready(cli(1,"registry",{id}));
  assert.deepEqual(status.pending,[]);
  assert.deepEqual(history.pending,[]);
  assert.deepEqual(status.stamp,history.stamp);
  assert.deepEqual(registry.stamp,history.stamp);
  assert.equal(status.progress[unit],"done");
  const events=history.events.filter(event=>event.type==="finish");
  assert.equal(events.length,1);
  assert.equal(events[0].operationId,operationId);
  assert.equal(events[0].actor,lease.actor);
  assert.equal(events[0].lease.leaseId,lease.leaseId);
  assert.equal(pkg.coreRecoveryKey(saved,history),undefined);
  assert.deepEqual(registry.registry.entries,[]);
  assert.equal(readFileSync(file,"utf8"),marked);
});

test("08. Явная SQLite без резервов исключает локальную подмену через настройки ветки",async t=>{
  const {pkg,directory,root,api,cli,request,id,put}=await clones(t);
  const open=mode=>pkg.openSqliteSource(directory,root,mode,pkg.sqliteBinding(root));
  const {source,close}=ready(await open("init")).value;
  let stamp;
  try {
    const blocked=await api(0,{source,state:undefined}).read({action:"list"});
    assert.equal(blocked.reasons[0].code,"INVALID_STATE_CLIENT");
    ({stamp}=await call(api(0,{source}),request));
  } finally {close();}
  for(const coordination of [undefined,{registry:"local"}]) {
    put(".planstage/core.yaml",JSON.stringify({version:4,project:"store",coordination}));
    denied(cli(0,"status",{id}));
    denied(await api(0).read({action:"list"}));
    denied(await api(0).preview(request));
    assert.deepEqual(localFiles(root),[]);
  }
  put(".planstage/core.yaml",JSON.stringify({version:4,project:"store"}));
  const reopened=ready(await open("open")).value;
  try {assert.deepEqual(ready(await api(0,{source:reopened.source}).read({action:"status",id})).stamp,stamp);}
  finally {reopened.close();}
});

test("08. Локальный CLI и API не загружают SQLite, state отклоняется до init",async t=>{
  const {root,env,db}=await clones(t);
  const script=`
    import {registerHooks} from "node:module";
    import assert from "node:assert/strict";
    let attempted=false;
    registerHooks({resolve(name,context,next) {
      if(name==="node:sqlite") attempted=true;
      return next(name,context);
    }});
    const {createPlanStageCore,runCoreCli}=await import("planstage");
    const root=process.cwd();
    assert.equal((await createPlanStageCore({root}).read({action:"list"})).status,"READY");
    assert.equal(await runCoreCli(["list","--json"],{root}),0);
    assert.equal(await runCoreCli(["registry-init","--json"],{root,state:undefined}),1);
    assert.equal(attempted,false);
  `;
  const stdout=execFileSync(process.execPath,["--input-type=module","-e",script],{cwd:root,env,encoding:"utf8",input:""});
  assert.equal(JSON.parse(stdout.trim().split("\n").at(-1)).reasons[0].code,"INVALID_STATE_CLIENT");
  assert.equal(existsSync(db),false);
});

for(const mode of ["init","bind"]) test("08. Первая локальная запись конкурирует с registry-"+mode,async t=>{
  const {cli,api,env,clients,request,root,db,id}=await clones(t);
  const command="registry-"+mode;
  if(mode==="bind") ready(cli(1,"registry-init"));
  const options=clients[0];
  const [local,registry]=await race(env,[{options,request},{options,command}]);
  if(local.status==="READY") {
    denied(cli(0,command),"BLOCKED");
    assert.deepEqual(ready(await api(0).read({action:"status",id})).stamp,local.stamp);
    assert.equal(existsSync(db),mode==="bind");
  } else {
    ready(registry);
    denied(await api(0).preview(request));
    assert.deepEqual(localFiles(root),[]);
    assert.equal(existsSync(db),true);
  }
});

test("08. История другого рабочего дерева сохраняется при отказе подключения",async t=>{
  const {root,git,api,cli,request,id,db,peer,unit}=await clones(t,{registry:"local",exclusivity:"task"});
  const draft=await call(api(0),request);
  const {stamp}=await call(api(0),{action:"activate",id,expected:draft.stamp});
  await call(api(0),{action:"claim",id,unit,expected:stamp});
  const history=join(root,".git",localFiles(root).find(name=>!name.endsWith(".registered")),"project.json");
  const original=readFileSync(history);
  const tree=join(peer,"../worktree");
  git("worktree","add","--quiet","--detach",tree);
  const init=()=>cli(0,"registry-init",{},{},tree);
  denied(init(),"BLOCKED");
  assert.deepEqual(readFileSync(history),original);
  renameSync(history,history+".saved");
  denied(init(),"UNKNOWN");
  renameSync(history+".saved",history);
  assert.equal(existsSync(db),false);
  assert.deepEqual(ready(cli(0,"status",{id})).stamp,stamp);
});

test("08. Команда установки проверяет проект и хранилище доверенного клиента",async t=>{
  const {root,env,db,options}=await clones(t);
  const script=`
    import {runCoreCli} from "planstage";
    const options=JSON.parse(process.argv[1]);
    process.exitCode=await runCoreCli(["registry-init","--json"],options);
  `;
  for(const extra of [{project:"other"},{projectBinding:{...options.projectBinding,projectHash:"0".repeat(64)}},
    {projectBinding:{...options.projectBinding,storeId:"team"}}]) {
    const out=spawnSync(process.execPath,["--input-type=module","-e",script,JSON.stringify({...options,...extra})],
      {cwd:root,env,encoding:"utf8",input:""});
    denied(JSON.parse(out.stdout),"BLOCKED");
    assert.equal(existsSync(db),false);
  }
});

test("08. Обрыв bind после COMMIT закрывает доступ из обоих клонов до сверки",async t=>{
  const {pkg,directory,root,peer,cli}=await clones(t,shared);
  ready(cli(0,"registry-init"));
  const binding=pkg.sqliteBinding(peer);
  let interrupted=false;
  const broken={...binding,install(record) {
    if(record.installing) return binding.install(record);
    interrupted=true;
    throw Error("Нет подтверждения привязки");
  }};
  denied(await pkg.openSqliteSource(directory,peer,"bind",broken),"UNKNOWN");
  assert.ok(interrupted);
  assert.deepEqual(binding.read().roots,[root,peer].sort());
  assert.equal(binding.read().installing,true);
  for(const i of [0,1]) {
    denied(cli(i,"list"),"UNKNOWN");
    denied(cli(i,"registry-bind"),"UNKNOWN");
    assert.deepEqual(localFiles(i?peer:root),[]);
  }
});

test("08. Утрата доверенной записи исключает init в другом чистом клоне",async t=>{
  const {cli,env,directory}=await clones(t,shared);
  ready(cli(0,"registry-init"));
  const home=join(env.XDG_STATE_HOME,"planstage/sqlite");
  const path=join(home,readdirSync(home).find(name=>!name.endsWith(".registered")),"binding.json");
  renameSync(path,path+".saved");
  denied(cli(0,"list"),"UNKNOWN");
  denied(cli(1,"registry-init",{},{PLANSTAGE_REGISTRY_DIR:directory+"-new"}),"UNKNOWN");
  assert.equal(existsSync(join(directory+"-new","registry.sqlite")),false);
});

test("12. CLI и автоматическое открытие в двух клонах сохраняют определения хоста",async t=>{
  const {root,peer,env,pkg,db,api,request}=await clones(t,shared);
  const first=clientRule(root,shared),second=clientRule(peer,shared);
  function setup(path,action,host) {
    return JSON.parse(execFileSync(process.execPath,["--input-type=module","-e",`
      import {runCoreCli} from "planstage";
      const host=JSON.parse(process.argv[2]);
      await runCoreCli([process.argv[1],"--json"],new class {
        get root(){return process.cwd();}
        get policy(){return host.policy;}
        get projectBinding(){return host.projectBinding;}
      });
    `,action,JSON.stringify(host)],{cwd:path,env,encoding:"utf8"}));
  }
  ready(setup(root,"registry-init",first.host));
  ready(setup(peer,"registry-bind",second.host));
  ready(await api(0,first.host).preview(request));
  ready(setup(peer,"list",second.host));
  const before=readFileSync(db),binding=pkg.sqliteBinding(peer),record=binding.read();
  let changed=false;
  const policyHash=pkg.policyProof({...second.host,root:peer},second.config);
  const result=await api(1,{...second.host,policyAuthority(){
    if(!changed) writeFileSync(second.path,second.rule+"# changed\n");
    changed=true;
    return {policyHash,checkerVerified:true,dependenciesVerified:true};
  }}).read({action:"list"});
  assert.ok(changed);
  assert.equal(result.reasons[0]?.code,"DECLARATION_CHANGED");
  assert.deepEqual(binding.read(),record);
  assert.deepEqual(readFileSync(db),before);
});
