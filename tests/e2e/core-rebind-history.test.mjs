import assert from "node:assert/strict";
import test from "node:test";
import {catalog,call} from "../helpers/core-public.mjs";
import {installedModule,temporaryProject} from "../helpers/openspec.mjs";

const {createStateClient,coreEvent,inspectRebindHistory:inspect}=await installedModule("kernel/revisions");
const {localRevisionSource}=await installedModule("kernel/store");
const {digest}=await installedModule("kernel/hash");
const coordination={registry:"local"};
const ready=result=>{assert.equal(result.status,"READY",JSON.stringify(result.reasons));return result.value;};
const denied=(result,code)=>{
  assert.ok(["BLOCKED","UNKNOWN"].includes(result.status));
  assert.deepEqual(result.reasons,[{code,message:code}]);
  assert.deepEqual(Object.keys(result).sort(),["reasons","status"]);
};

test("Перепривязка проверяет локальные выдачи, начало, проверку и завершение, не раскрывая журнал",async t=>{
  const {root,open,id,request,unit}=await catalog(t,{coordination});
  const result=digest("result");
  const api=open({outcomeFacts:{result},publication:{assess:()=>({result})}});
  const draft=await call(api,request);
  const {stamp}=await call(api,{id,action:"activate",expected:draft.stamp});
  const {lease}=await call(api,{id,unit,action:"claim",expected:stamp});
  const source=localRevisionSource(root);
  const reserved=source.read();
  const scope={project:stamp.project,store:stamp.store,policyHash:reserved.state.policyHash,coordination};
  const {stamp:expected}=await call(api,{id,unit,action:"begin",expected:stamp});
  const begun=source.read();
  ready(inspect(begun,scope,lease.expiresAt));
  await t.test("утрата попытки даже после истечения резерва",()=>{
    const {state}=structuredClone(begun);
    state.registry.attempts=[];
    state.registryDigest=digest(state.registry);
    denied(inspect({state,checksum:digest(state)},scope,lease.expiresAt),"JOURNAL_CORRUPT");
  });
  await call(api,{id,action:"verify",expected});
  const {stamp:finished}=await call(api,{id,unit,action:"finish",expected});
  const envelope=source.read();
  const {version,registry:{observed}}=envelope.state;
  const plans=[{id,generation:1,revision:finished.revision,status:"active"}];
  denied(inspect(reserved,scope,lease.expiresAt-1),"ACTIVE_RESERVATION");
  const missing=structuredClone(reserved.state);
  missing.registry.entries=[];
  missing.registryDigest=digest(missing.registry);
  assert.equal(inspect({state:missing,checksum:digest(missing)},scope,lease.expiresAt-1).status,"UNKNOWN");
  assert.deepEqual(ready(inspect(reserved,scope,lease.expiresAt)).plans,plans);
  assert.deepEqual(ready(inspect(envelope,scope,observed)),{version,observed,plans});
  assert.deepEqual(envelope,source.read());
  await call(api,{id,action:"complete",expected:finished});
  assert.equal(ready(inspect(source.read(),scope,Date.now())).plans[0].status,"completed");
  denied(inspect(envelope,scope,observed-1),"CLOCK_ROLLBACK");
  denied(inspect(envelope,{...scope,policyHash:digest("other")},observed),"POLICY_CHANGED");
  denied(inspect({...envelope,checksum:digest("other")},scope,observed),"JOURNAL_CORRUPT");
  for(const [name,mutate] of Object.entries({
    version:s=>s.version=1,
    registration:s=>{s.registrations={};},
    stamp:s=>s.changes[id].stamp.stateVersion++,
    status:s=>s.changes[id].status="completed",
    event:s=>s.changes[id].events.at(-1).unit="secret",
    missingEvent:s=>s.changes[id].events.pop(),
    orphan:s=>delete s.changes[id],
    snapshot:s=>delete s.snapshots[s.changes[id].snapshot.sha256],
    result:s=>Object.values(s.plan)[0].result.stamp.revision++,
    lease:s=>Object.values(s.lease)[0].result.lease.session="secret",
    operation:s=>Object.values(s.plan).at(-1).request.digest=digest("secret"),
    registry:s=>s.registry.sequence++
  })) await t.test(name,()=>{
    const state=structuredClone(envelope.state);
    mutate(state);
    const result=inspect({state,checksum:digest(state)},scope,observed);
    assert.equal(result.status,"UNKNOWN");
    assert.ok(!JSON.stringify(result).includes("secret"));
  });
});

test("Незавершённая операция или проверка соседнего плана блокирует весь журнал после смены политики",async t=>{
  const {root}=temporaryProject(t);
  const source=localRevisionSource(root);
  const project="store",store="main";
  const scope={root,project,store,coordination,policyHash:digest("new")};
  const client=createStateClient(scope);
  const old=createStateClient({...scope,coordination:undefined,policyHash:digest("old")});
  ready(await old.registry({}).switchPolicy({version:0,operationId:"policy",coordination,policyHash:scope.policyHash}));
  const request=(expected,operationId)=>({expected,operationId,digest:digest(operationId)});
  const graph={version:6,units:[{id:"A",kind:"stage",paths:["src/a"]}]};
  const snapshot=ready(await client.saveSnapshot({before:{},after:{},choice:{effective:{coordination,graph}}}));
  const read=()=>inspect(source.read(),scope,Date.now());
  let expected;
  for(const id of ["second","first"]) {
    const input=ready(await client.lookup({project,store,id}));
    const stamp=ready(await client.register({...request(input,"create"),intent:digest(id),snapshot,before:[],after:[]}));
    denied(read(),"RECOVERY_REQUIRED");
    const prepare=request(stamp,"create");
    const draft=ready(await client.commit(prepare,[coreEvent(prepare,"prepare","alice",{snapshot})]));
    const activate=request(draft,"activate");
    expected=ready(await client.commit(activate,[coreEvent(activate,"activate","alice",{snapshot})]));
  }
  assert.deepEqual(ready(read()).plans.map(plan=>plan.id),["first","second"]);
  const registry=client.registry({actor:"alice",workspace:"one",session:"a"});
  const lease=ready(await registry.transition({expected,unit:"A",operationId:"claim",action:"claim",
    session:"a",leaseGeneration:0,registryVersion:ready(await registry.read()).version}));
  denied(read(),"ACTIVE_RESERVATION");
  ready(await registry.transition({expected,unit:"A",operationId:"release",action:"release",
    session:"a",leaseGeneration:lease.leaseGeneration,leaseId:lease.leaseId,registryVersion:lease.registryVersion}));
  ready(read());
  const fresh={...request(expected,"fresh"),verification:{actor:digest("alice"),caller:digest("caller"),units:{C:["A"]},fresh:true}};
  const origin=[coreEvent(fresh,"verify","alice")];
  ready(await client.start({...fresh,verification:{...fresh.verification,prepared:true}},origin));
  ready(await client.start(fresh,origin));
  const evidence={status:"READY",observations:[],reasons:[]};
  ready(await client.commit({...fresh,verification:{...fresh.verification,result:evidence}},
    [coreEvent(fresh,"verify","alice",{freshChecks:[]})]));
  ready(read());
  const {state}=source.read();
  state.changes.first.events=state.changes.first.events.filter(e=>!e.checking);
  assert.equal(inspect({state,checksum:digest(state)},scope,Date.now()).status,"UNKNOWN");
  const verify={...request(expected,"verify"),verification:{actor:digest("alice"),caller:digest("caller"),units:{C:["A"]}}};
  const events=[coreEvent(verify,"verify","alice")];
  ready(await client.start({...verify,verification:{...verify.verification,prepared:true}},events));
  denied(read(),"WORK_IN_PROGRESS");
  ready(await client.start(verify,events));
  const result={status:"UNKNOWN",reasons:[],observations:[],pendingChecks:["C"]};
  ready(await client.commit({...verify,verification:{...verify.verification,result}},events));
  denied(read(),"WORK_IN_PROGRESS");
});

test("Перепривязка сохраняет CI и прошлые поколения без резервирования",async t=>{
  const {root}=temporaryProject(t);
  const scope={root,project:"store",store:"main",policyHash:digest("policy")};
  const source=localRevisionSource(root),client=createStateClient(scope);
  const {project,store,policyHash}=scope,id="plan";
  const snapshot=ready(await client.saveSnapshot({before:{},after:{},choice:{}}));
  const commit=async(expected,type,operationId,details)=>{
    const request={expected,operationId,digest:digest(operationId)};
    return ready(await client.commit(request,[coreEvent(request,type,"alice",details)]));
  };
  for(const generation of [1,2]) {
    const expected=ready(await client.lookup({project,store,id}));
    const operationId="register-"+generation;
    const stamp=ready(await client.register({expected,operationId,digest:digest(operationId),
      snapshot,before:[],after:[],intent:digest(generation)}));
    const draft=await commit(stamp,"prepare",operationId,{snapshot});
    const active=await commit(draft,"activate","activate",{snapshot});
    await commit(active,"lease","lease",{paths:["src/api"]});
    const binding={contract:"source-sha-v1",project,store,id,generation,revision:1,policyHash,conditions:digest("conditions")};
    const request={expected:active,operationId:"ci",expectedVersion:source.read().state.version,binding};
    const confirmed=ready(await client.confirmCI({...request,digest:digest(request)},()=>({status:"READY",value:true})));
    const revised=await commit(confirmed.stamp,"revise","edit",{snapshot,intent:digest("edited")});
    if(generation===1) await commit(revised,"cancel","cancel");
  }
  assert.deepEqual(ready(inspect(source.read(),scope,Date.now())).plans,[{id,generation:2,status:"active",revision:2}]);
  const {state}=source.read();
  delete state.ci[Object.keys(state.ci)[0]];
  assert.equal(inspect({state,checksum:digest(state)},scope,Date.now()).status,"UNKNOWN");
});

async function localPlan(t) {
  const {root}=temporaryProject(t);
  const scope={root,project:"store",store:"main",policyHash:digest("initial")};
  const source=localRevisionSource(root),client=createStateClient(scope);
  const {project,store}=scope,id="plan";
  const graph={version:6,units:[{id:"A",kind:"stage",paths:["src/a"]}]};
  const snapshot=ready(await client.saveSnapshot({before:{},after:{},choice:{effective:{graph},plan:{},proof:{id}}}));
  const request=(expected,operationId)=>({expected,operationId,digest:digest(operationId)});
  const create=request(ready(await client.lookup({project,store,id})),"create");
  const stamp=ready(await client.register({...create,intent:digest(id),snapshot,before:[],after:[]}));
  const commit=async(req,type,details)=>ready(await client.commit(req,[coreEvent(req,type,"alice",details)]));
  const draft=await commit(request(stamp,"create"),"prepare",{snapshot});
  const expected=await commit(request(draft,"activate"),"activate",{snapshot});
  const read=(envelope=source.read())=>inspect(envelope,scope,Date.now());
  return {source,scope,client,snapshot,expected,commit,request,read};
}

test("Отзыв закрытия подтверждается доказательством остановки без повторения ключа операции",async t=>{
  const {withdrawalProof}=await installedModule("kernel/recovery");
  const {client,source,scope,expected,request,read}=await localPlan(t);
  const snapshot=ready(await client.saveSnapshot({before:{},after:{},choice:{plan:{}}}));
  const key=request(expected,"close");
  const effect={snapshot,before:[],after:[],external:true};
  ready(await client.start({...key,effect},[coreEvent(key,"complete","alice",{closure:true})]));
  denied(read(),"RECOVERY_REQUIRED");
  const stopped={processes:true,jobs:true,queues:true,requests:true};
  const proof=ready(await withdrawalProof({publication:{observeWithdrawal:origin=>({status:"READY",
    value:{origin,reason:"cancelled",sha256:digest("proof"),absent:true,history:true,stopped}})}},
    key,{route:{mode:"local"}},undefined,{actor:"bob"}));
  ready(await client.withdraw(key,undefined,proof));
  ready(read());
  denied(inspect(source.read(),{...scope,storeId:"main"},Date.now()),"OPENSPEC_BINDING");
  const {state}=source.read();
  Object.values(state.plan).at(-1).proof.stopped.jobs=false;
  denied(read({state,checksum:digest(state)}),"JOURNAL_CORRUPT");
});

async function freshChecks(t) {
  const plan=await localPlan(t);
  const {client,request,expected}=plan;
  const event=(req,details)=>coreEvent(req,"verify","alice",details);
  const start=async(operationId,reconcile)=>{
    const req={...request(expected,operationId),
      verification:{actor:digest("alice"),caller:digest("caller"),units:{C:["A"]},fresh:true,reconcile}};
    const origin=[event(req)];
    if(!reconcile) ready(await client.start({...req,verification:{...req.verification,prepared:true}},origin));
    ready(await client.start(req,origin));
    return req;
  };
  const finish=async(req,status)=>{
    const observations=status==="READY"?[{fresh:true,integrity:digest(req.operationId)}]:[];
    const result={status,reasons:[],observations,...(status==="UNKNOWN" && {pendingChecks:["C"]})};
    ready(await client.commit({...req,verification:{...req.verification,result}},
      [event(req,{freshChecks:observations.map(row=>row.integrity)})]));
    return ready(await client.operation(req)).fingerprint;
  };
  return {...plan,start,finish};
}

test("Повторная сверка свежей проверки сохраняет промежуточный и окончательный результаты",async t=>{
  const {start,finish,read,source}=await freshChecks(t);
  const first=await finish(await start("retry"),"UNKNOWN");
  denied(read(),"WORK_IN_PROGRESS");
  const second=await finish(await start("retry",first),"UNKNOWN");
  await finish(await start("retry",second),"READY");
  ready(read());
  const {state}=source.read();
  const events=state.changes.plan.events;
  events.push(events.splice(-2,1)[0]);
  denied(read({state,checksum:digest(state)}),"JOURNAL_CORRUPT");
});

test("Новый отрицательный результат нельзя подменить старым успехом, включая запоздалый ответ",async t=>{
  const {start,finish,read,source}=await freshChecks(t);
  await finish(await start("old"),"READY");
  const slow=await start("slow");
  await finish(await start("latest"),"BLOCKED");
  await finish(slow,"READY");
  ready(read());
  const {state}=source.read();
  const events=state.changes.plan.events;
  const changed=structuredClone(state);
  const prior=changed.changes.plan.events.find(e=>e.operationId==="old" && !e.checking);
  prior.freshChecks=[];
  const {digest:ignored,...body}=prior;
  prior.digest=digest(body);
  denied(read({state:changed,checksum:digest(changed)}),"JOURNAL_CORRUPT");
  const pair=structuredClone(state);
  const history=pair.changes.plan.events;
  history.push(...history.splice(history.findIndex(e=>e.operationId==="old"),2));
  denied(read({state:pair,checksum:digest(pair)}),"JOURNAL_CORRUPT");
  events.push(events.splice(events.findIndex(e=>e.operationId==="old" && !e.checking),1)[0]);
  denied(read({state,checksum:digest(state)}),"JOURNAL_CORRUPT");
});

test("Сверка остановки проверки до результата и после потери ответа",async t=>{
  const {client,start,finish,read,source}=await freshChecks(t);
  for(const id of ["stopped","lost"]) {
    const req=await start(id);
    if(id==="lost") await finish(req,"UNKNOWN");
    const row=ready(await client.operation(req));
    const proof={operationId:id,digest:req.digest,sha256:digest("stop"),status:"BLOCKED",reconciledBy:{actor:"bob"},
      verification:{absent:true,fingerprint:row.fingerprint}};
    ready(await client.commit(row.request,row.events,proof));
    ready(read());
    const {state}=source.read();
    state.changes.plan.events.push(coreEvent(req,"verify","alice",{freshChecks:[digest("unexpected")]}));
    denied(read({state,checksum:digest(state)}),"JOURNAL_CORRUPT");
  }
});

test("Снятие попытки при смене политики требует записи об отсутствии работы",async t=>{
  const {source,client,expected,request,scope,commit,read}=await localPlan(t);
  await commit(request(expected,"start"),"begin",{unit:"A",attempt:{id:"attempt"}});
  const registry=client.registry({});
  const [attempt]=ready(await registry.read()).attempts;
  const proof=digest("absent");
  const absent=[{id:attempt.id,expected,attempt:digest(attempt),proof}];
  const policyHash=digest("next");
  ready(await registry.switchPolicy({operationId:"change",coordination,policyHash,absent,version:source.read().state.version},()=>proof));
  Object.assign(scope,{coordination,policyHash});
  ready(read());
  const {state}=source.read();
  Object.values(state.registry.changes)[0].absent[0].attempt=digest("wrong");
  state.registryDigest=digest(state.registry);
  denied(read({state,checksum:digest(state)}),"JOURNAL_CORRUPT");
  delete Object.values(state.registry.changes)[0].absent;
  state.registryDigest=digest(state.registry);
  denied(read({state,checksum:digest(state)}),"JOURNAL_CORRUPT");
});

test("Итог начатой проверки может появиться после перехода соседней работы",async t=>{
  const {start,finish,commit,expected,request,read}=await freshChecks(t);
  const late=await start("late");
  await commit(request(expected,"step"),"begin",{unit:"B"});
  await finish(late,"READY");
  ready(read());
});
