import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdirSync,rmSync,writeFileSync,readFileSync,readdirSync,lstatSync,symlinkSync} from "node:fs";
import {join,dirname} from "node:path";
import {pathToFileURL} from "node:url";

const [prefix,base,phase]=process.argv.slice(2);
const load=name=>import(pathToFileURL(join(prefix,"node_modules/planstage/dist",name)));
const {createPlanStageCore,createCoreClient}=await load("index.js");
const {digest,sha256}=await load("kernel/hash.mjs");
const {lookupOperation,reserveOperation}=await load("kernel/operations.mjs");
const store=await load("kernel/store.mjs");
const {bind}=await load("application/core.mjs");
const project="store",id="add-catalog",unit="T-01";
const actor={id:"alice",workspace:"one",session:"a",authorized:true};
const ready=r=>{assert.equal(r.status,"READY",JSON.stringify(r.reasons));return r};
const confirm=async(api,input)=>{
  const {digest,operationId,confirmation}=ready(await api.preview(input));
  return {...input,digest,operationId,...confirmation&&{confirmation}};
};
const call=async(api,input)=>ready(await api.apply(await confirm(api,input)));
const root=name=>join(base,name);
const save=(name,data)=>writeFileSync(root(name),JSON.stringify(data));
const read=name=>JSON.parse(readFileSync(root(name),"utf8"));
function init(name) {
  const cwd=root(name);
  mkdirSync(cwd);
  execFileSync("git",["init","-q"],{cwd});
  return (path,text)=>{
    mkdirSync(dirname(join(cwd,path)),{recursive:true});
    writeFileSync(join(cwd,path),text);
  };
}

const phases=["pending","external","after"];
const desktop=(name,fn)=>name==="external"?store.withDesktopJournal(root(name),fn):fn();
const bindings={};
function remember(name,request) {
  const {operationId}=request;
  const [row]=desktop(name,()=>store.pendingEntries(store.localArea(root(name)),project));
  assert.equal(row.phase,name);
  assert.match(row.root,/^[a-f0-9]{64}$/);
  bindings[name]={operationId,root:row.root,actorDigest:digest(actor),fingerprint:digest(request)};
}

async function interruptDesktop() {
  const name="external";
  setup(name);
  const api=apiFor(name);
  const draft=await call(api,attach(name));
  await call(api,{id,action:"activate",expected:draft.stamp});
  const thread="bound",intent="discuss";
  const sent=[],lookups=[];
  let known=false;
  const adapter={
    probe:async()=>({profileHash:"local",canDiscuss:true}),
    read:async id=>({id,cwd:root(name),status:{type:"idle"}}),
    confirmIntent:async(chat,action)=>chat===thread&&action===intent,
    enqueue:async(chat,op)=>{sent.push([chat,op]);throw Error("Ответ потерян")},
    lookup:async(chat,op)=>{
      lookups.push([chat,op]);
      return known?{status:"READY",queueId:"one"}:{status:"UNKNOWN"};
    }
  };
  const connect=()=>createCoreClient({...options(name),desktop:adapter});
  const input={tool:"desktop",mode:"preview",thread,intent,id,unit};
  const {operationId,digest:hash}=ready(await connect().tools(input));
  const result=await connect().tools({...input,mode:"apply",operationId,digest:hash});
  assert.equal(result.status,"UNKNOWN",JSON.stringify(result.reasons));
  assert.deepEqual(sent,[[thread,operationId]]);
  remember(name,{project,actor,action:"desktop",thread,id,unit,intent,operationId,digest:hash});
  return async()=>{
    const view=ready(await connect().recoverDesktop({operationId}));
    const lookup=()=>connect().recoverDesktop({operationId,digest:view.digest});
    assert.equal((await lookup()).status,"UNKNOWN");
    assert.deepEqual(audit(),["external","after","preparing"]);
    known=true;
    const done=ready(await lookup());
    assert.equal(done.outcome.queueId,"one");
    assert.deepEqual(ready(await connect().recoverDesktop({operationId})),done);
    assert.deepEqual(lookups,[[thread,operationId],[thread,operationId]]);
    assert.deepEqual(sent,[[thread,operationId]]);
  };
}
async function interruptFile(name) {
  const cwd=root(name);
  init(name);
  let calls=0;
  const effect=()=>{calls++;return {status:name==="pending"?"READY":"UNKNOWN"}};
  const prepare=()=>({files:{"docs/plans/result.md":name},access:{},...name==="after"?{after:effect}:{effect}});
  const req={project,actor,operationId:name,action:"sync"};
  const original={...req,digest:ready(await store.transact(cwd,req,prepare,true)).digest};
  // Для pending останавливаем запись после сохранения ответа эффекта.
  const result=await store.transact(cwd,original,prepare,false,()=>({status:"UNKNOWN"}));
  assert.equal(result.status,"UNKNOWN");
  assert.equal(calls,1);
  remember(name,original);
  return async()=>{
    const recover=options=>store.recover(cwd,{...req,original,...options},(key,stage)=>{
      assert.equal(key,name);
      assert.equal(stage,name);
      return {status:"READY",reasons:[]};
    });
    for(const patch of [{actor:{...actor,session:"wrong"}},{actor:{...actor,authorized:false}},
      {original:{...original,action:"other"}}])
      assert.equal((await recover(patch)).reasons[0].code,"OPERATION_CONFLICT");
    const view=ready(await recover());
    assert.equal(view.phase,name);
    const done=ready(await recover({digest:view.digest}));
    assert.deepEqual(ready(await store.transact(cwd,original,prepare)),done);
    assert.equal(readFileSync(join(cwd,"docs/plans/result.md"),"utf8"),name);
    assert.equal(calls,1);
  };
}

const options=name=>({root:root(name),actor,archiveFacts:{required:true}});
const apiFor=(name,extra)=>createPlanStageCore({...options(name),...extra});
const delivery={strategy:"stage",provider:"gitlab",target:"main",jobs:["build"]};
const attach=name=>({action:"attach",id,graph:{
  units:[{id:unit,kind:"stage",paths:["src/a"],criterion:"Works"}],noDeltaReason:"Internal change",
  ...name==="ci"?{settings:{delivery}}:{checks:[{id:"C",type:"contract",required:true,fresh:true,unit}],settings:{checks:{policy:"explicit"}}}
}});
function setup(name) {
  const put=init(name);
  put(".planstage/core.yaml",JSON.stringify({version:4,project,coordination:{registry:"local",exclusivity:"task"}}));
  put("openspec/config.yaml","schema: spec-driven\n");
  const path="openspec/changes/"+id+"/";
  put(path+".openspec.yaml","schema: spec-driven\nskip_specs: true\n");
  put(path+"proposal.md","# Change: Catalog\n\n## Why\nLong sessions expire.\n\n## What Changes\nRaise timeout.\n");
  put(path+"design.md","## Context\nCatalog API design\n");
  put(path+"tasks.md","## 1. Catalog\n- [ ] 1.1 API\n");
}
async function interruptPlan(recoverFiles) {
  setup("plan");
  const input=attach("plan");
  const api=apiFor("plan");
  const command=await confirm(api,input);
  const {state}=ready(await bind(options("plan"),input,"apply")).value;
  const stop=apiFor("plan",{state:{...state,async register(req){
    ready(await state.register(req));
    throw Error("offline");
  }}});
  assert.notEqual((await stop.apply(command)).status,"READY");
  assert.deepEqual(audit(),[...phases,"preparing"]);
  for(const [i,name] of phases.entries()) {
    await recoverFiles[i]();
    assert.deepEqual(audit(),[...phases.slice(i+1),"preparing"]);
  }
  const draft=ready(await api.apply(command));
  const active=await call(api,{id,action:"activate",expected:draft.stamp});
  const {lease}=await call(api,{id,unit,action:"claim",expected:active.stamp});
  const begin=await confirm(api,{id,unit,action:"begin",expected:active.stamp});
  const {stamp:expected}=ready(await api.apply(begin));
  const [attempt]=journal("plan").registry.attempts;
  assert.equal(attempt.id,begin.operationId);
  assert.equal(attempt.actor,actor.id);
  assert.equal(attempt.session,actor.session);
  assert.equal(attempt.workspace,actor.workspace);
  assert.equal(attempt.lease.leaseGeneration,lease.leaseGeneration);
  assert.equal(attempt.lease.session,lease.session);
  assert.equal(attempt.operationId,begin.operationId);
  assert.equal(attempt.expected.generation,expected.generation);
  assert.equal(attempt.lease.leaseId,lease.leaseId);
  assert.equal(lease.session,actor.session);
  baseline={lease,attempt};
  checkWork(journal("plan").registry);
  for(const attempts of [[],[{...attempt,id:"other"}],[{...attempt,session:"other"}]])
    assert.throws(()=>checkWork({entries:[lease],attempts}),assert.AssertionError);
  let calls=0;
  const runners={C:{version:"1",run(){
    calls++;
    return {passed:true,complete:true,observed:"OK",selected:1,executed:1,failed:0,skipped:0};
  }}};
  const inputVerify={action:"verify",id,expected};
  const {observations}=await call(apiFor("plan",{runners}),inputVerify);
  const decision=async()=>ready(await apiFor("plan",{runners,evidence:observations}).read({id,action:"checks"})).decision;
  ready(await decision());
  assert.equal(calls,1);
  const client=apiFor("plan",{runners,state:{...state,async commit(){throw Error("offline")}}});
  const verify=await confirm(client,inputVerify);
  assert.notEqual((await client.apply(verify)).status,"READY");
  assert.equal(calls,2);
  assert.deepEqual(ready(await state.inspect(expected)).value.pending,[]);
  assert.deepEqual(audit(),["checking"]);
  const {operationId,digest:hash}=verify;
  const key={expected,operationId,digest:hash};
  assert.equal((await api.recover(key)).status,"UNKNOWN");
  assert.deepEqual(audit(),["checking"]);
  const fresh=apiFor("plan",{runners,resolveOutcome:(op,kind)=>{
    assert.deepEqual([op,kind],[operationId,"verify"]);
    return {...key,final:true,status:"READY",absent:false,sha256:digest("receipt")};
  }});
  const result=await fresh.recover(key);
  assert.equal(result.reasons[0].code,"CHECK_REVIEW_REQUIRED");
  assert.ok((await decision()).reasons.some(r=>r.code==="FRESH_REQUIRED"));
  assert.equal(calls,2);
  return {lease,key};
}

function journal(name) {
  const {state,checksum}=store.localRevisionSource(root(name),{project,store:"main"}).read();
  assert.equal(digest(state),checksum);
  assert.equal(state.project,project);
  assert.equal(state.store,"main");
  assert.equal(digest(state.registry),state.registryDigest);
  return state;
}
let baseline;
function checkWork(registry) {
  const {lease,attempt}=baseline;
  assert.deepEqual(registry.entries,[lease]);
  assert.equal(registry.attempts.length,1);
  // При verify меняются лишь доказательства и список текущих запусков.
  const identity=({checks,operations,...rest})=>rest;
  assert.deepEqual(identity(registry.attempts[0]),identity(attempt));
}
function inventory(area) {
  const directory=path=>{
    const stat=lstatSync(path,{throwIfNoEntry:false});
    if(!stat) return false;
    assert.ok(stat.isDirectory(),"Недопустимый каталог журнала");
    return true;
  };
  if(!directory(area)) return [];
  const list=dir=>{
    const path=join(area,dir);
    if(!directory(path)) return [];
    const entries=readdirSync(path).sort();
    for(const entry of entries) assert.ok(lstatSync(join(path,entry)).isFile(),"Недопустимый файл журнала");
    return entries;
  };
  const keys=list("keys"),files=list("operations");
  assert.deepEqual(keys,files,"Непарные записи ключей и операций");
  return files;
}
function revisionSnapshots() {
  return ["ci","plan","external"].map(name=>{
    const cwd=root(name);
    const {file}=store.localRevisionSource(cwd,{project,store:"main"});
    const dir=join(cwd,"openspec/changes",id);
    return [sha256(readFileSync(file)),...readdirSync(dir).sort().map(path=>[path,sha256(readFileSync(join(dir,path)))])];
  });
}
function artifacts() {
  return phases.map(name=>desktop(name,()=>{
    const cwd=root(name),area=store.localArea(cwd);
    const [file]=inventory(area);
    const paths=[join(area,"keys",file),join(area,"operations",file)];
    if(name!=="external") paths.push(join(cwd,"docs/plans/result.md"));
    return paths.map(path=>sha256(readFileSync(path)));
  }));
}
// В изолированных корнях нет других писателей. Проверяем обе области
// файлового журнала, включая любые неожиданные записи, и полное состояние
// редакций. Любая ошибка чтения прерывает процесс до замены установки.
function audit() {
  const open=[];
  for(const name of [...phases,"ci","plan"]) {
    const cwd=root(name);
    for(const desktopArea of [false,true]) {
      const area=desktopArea?store.withDesktopJournal(cwd,()=>store.localArea(cwd)):store.localArea(cwd);
      const expected=phases.includes(name)&&desktopArea===(name==="external");
      const files=inventory(area);
      if(!expected) {
        assert.deepEqual(files,[]);
        continue;
      }
      const binding=bindings[name];
      const {operationId,fingerprint}=binding;
      assert.deepEqual(files,[digest([project,operationId])+".json"]);
      assert.deepEqual(lookupOperation(area,{project,operationId}),{project,operationId,kind:"core",fingerprint});
      const {checksum,...entry}=JSON.parse(readFileSync(join(area,"operations",files[0]),"utf8"));
      assert.equal(checksum,digest(entry));
      assert.equal(entry.project,project);
      for(const [field,value] of Object.entries(binding)) assert.equal(entry[field],value,field);
      const rows=store.pendingEntries(area,project);
      for(const row of rows) {
        assert.equal(row.operationId,operationId);
        assert.equal(row.actorDigest,digest(actor));
        open.push(row.phase);
      }
      if(!rows.length) assert.ok(desktop(name,()=>store.completedAt(cwd,project,operationId)));
    }
    if(phases.includes(name)&&name!=="external") {
      assert.equal(store.localRevisionSource(cwd,{project,store:"main"}).read(),null);
      continue;
    }
    const {plan,lease,registry,registrations,changes}=journal(name);
    const [registration]=Object.values(registrations);
    assert.equal(Object.keys(registrations).length,1);
    assert.equal(changes[id].stamp.generation,registration.stamp.generation);
    assert.ok(Object.values(plan).some(row=>row.request.operationId===registration.request.operationId));
    if(name==="plan"&&baseline) {
      const {attempt}=baseline;
      assert.ok(changes[id].events.some(e=>e.type==="begin"&&e.operationId===attempt.operationId));
      assert.ok(Object.values(plan).some(row=>row.request.operationId===attempt.operationId));
      assert.ok(Object.values(lease).some(row=>row.request.operationId===baseline.lease.operationId));
    }
    assert.ok(Array.isArray(registry.entries)&&Array.isArray(registry.attempts));
    assert.ok(!registry.pending);
    if(name==="plan"&&baseline) checkWork(registry);
    const checking=Object.values(plan).filter(row=>row.phase==="checking").map(row=>row.request.operationId);
    assert.deepEqual((registry.verifications??[]).map(row=>row.operationId),checking);
    for(const attempt of registry.attempts) assert.deepEqual(attempt.operations??[],checking);
    for(const row of [...Object.values(plan),...Object.values(lease)])
      if(row.phase!=="done"||row.result?.cleanupPending||row.request.verification?.result?.pendingChecks?.length)
        open.push(row.phase);
  }
  return open;
}
if(phase==="previous") {
  init("orphan");
  const area=store.localArea(root("orphan"));
  assert.ok(reserveOperation(area,{project,operationId:"orphan",kind:"core",fingerprint:digest("orphan")}));
  assert.throws(()=>inventory(area),/Непарные записи/);
  const empty=join(root("orphan"),"empty");
  mkdirSync(empty);
  rmSync(join(area,"keys"),{recursive:true});
  symlinkSync(empty,join(area,"keys"),"junction");
  assert.throws(()=>inventory(area),/Недопустимый каталог/);
  rmSync(root("orphan"),{recursive:true});
  setup("ci");
  await call(apiFor("ci"),attach("ci"));
  const recover=[];
  for(const name of phases) recover.push(await (name==="external"?interruptDesktop():interruptFile(name)));
  const plan=await interruptPlan(recover);
  assert.deepEqual(audit(),[]);
  save("closed",{...plan,bindings,baseline,files:artifacts(),registry:journal("plan").registry,ci:journal("ci").policyHash,
    snapshots:revisionSnapshots()});
} else {
  const closed=read("closed");
  Object.assign(bindings,closed.bindings);
  baseline=closed.baseline;
  assert.deepEqual(audit(),[]);
  assert.deepEqual(artifacts(),closed.files);
  const {lease,key,registry,ci,snapshots}=closed;
  assert.deepEqual(revisionSnapshots(),snapshots);
  assert.deepEqual(journal("plan").registry,registry);
  assert.deepEqual(registry.entries,[lease]);
  assert.equal(registry.attempts.length,1);
  const clean={id:actor.id,session:actor.session,workspace:actor.workspace};
  const candidate=apiFor("ci",{actor:clean});
  const status={action:"status",id};
  assert.equal((await apiFor("ci").read(status)).reasons[0].code,"CORE_ACCESS_MIGRATION_REQUIRED");
  const stale=await candidate.read(status);
  assert.equal(stale.reasons[0].code,"CORE_POLICY_MIGRATION_REQUIRED",JSON.stringify(stale.reasons));
  assert.equal(stale.policyHash,ci);
  const transition={action:"confirm-ci",id,expected:stale.stamp,expectedVersion:stale.projectVersion};
  const preview=ready(await candidate.preview(transition));
  assert.equal(preview.previous.contract,"legacy");
  assert.equal(preview.confirmation.contract,"source-sha-v1");
  const {operationId,digest:hash,confirmation}=preview;
  const result=ready(await candidate.apply({...transition,operationId,digest:hash,confirmation}));
  const confirmed=ready(await candidate.read(status));
  assert.equal(confirmed.policyHash,ci);
  const change={action:"revise",id,expected:result.stamp,
    graph:{settings:{delivery:{...delivery,jobs:["lint"]}}}};
  const refusal=await candidate.preview(change);
  assert.equal(refusal.reasons[0].code,"CORE_POLICY_MIGRATION_REQUIRED");
  assert.notEqual(refusal.ci.conditions,confirmed.conditions);
  const proposal={...change,operationId:refusal.operationId,ciConfirmation:refusal.ci.digest};
  ready(await candidate.preview(proposal));
  const retry=await candidate.preview({...proposal,graph:{settings:{delivery:{...delivery,jobs:["unit"]}}}});
  assert.notEqual(retry.ci.digest,refusal.ci.digest);
  assert.equal(retry.reasons[0].code,"CORE_POLICY_MIGRATION_REQUIRED");
  assert.deepEqual(ready(await candidate.read(status)).stamp,confirmed.stamp);
  const current=apiFor("plan",{actor:clean});
  ready(await current.read(status));
  assert.equal((await current.recover(key)).reasons[0].code,"CHECK_REVIEW_REQUIRED");
  assert.deepEqual(journal("plan").registry.entries,[lease]);
  assert.deepEqual(audit(),[]);
}
