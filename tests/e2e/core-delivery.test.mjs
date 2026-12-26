import test from "node:test";
import assert from "node:assert/strict";
import {catalog,call,ready} from "../helpers/core-public.mjs";

const server="git.example.invalid",project="store";
const A="a".repeat(40),B="b".repeat(40),C="c".repeat(40);
function transport(pkg) {
  const calls=[];
  const state={calls,head:B,merged:true,job:A};
  state.deliverySource=pkg.createGitLabObservations({server,project,
    link(request) {
      calls.push(request);
      if(state.revokeAt===calls.length) state.merged=false;
      const iid=({"S-01":1,"S-02":2,"@integration":3})[request.part]??4;
      return {...request,iid,input:iid===2?C:A,source:request.from??"work"};
    },
    merge({source,target,iid,input,materials}) {
      return {server,project,iid,source,target,input,materials:state.materials??materials,
        output:state.merged?B:undefined,head:state.head,state:state.merged?"merged":"opened",author:"alice",
        method:"squash",reachable:state.merged,preserved:true,contentVerified:true,complete:true,revoked:false};
    },
    pipeline({input}) {
      state.ci=(state.ci??0)+1;
      return {server,project,input,id:1,status:"success",complete:true};
    },
    jobs(){return {page:1,total:1,next:null,rows:[{server,project,id:1,pipeline:1,input:state.job,
      name:"build",status:"success",retried:false}]} }
  });
  return state;
}
const expect=(r,status,code)=>{
  assert.equal(r.status,status,JSON.stringify(r.reasons));
  if(code) assert.ok(r.reasons.some(x=>x.code===code),JSON.stringify(r.reasons));
};

test("05. Отдельный MR привязан к активируемой редакции и пересмотру без CI",async t=>{
  const {request,id,pkg,open,api}=await catalog(t);
  request.graph.settings={planning:{publication:"mr",target:"main"}};
  const {stamp:expected}=await call(api,request);
  const control=transport(pkg),client=open({deliverySource:control.deliverySource});
  const input={id,action:"activate",expected};
  expect(await api.preview(input),"UNKNOWN");
  control.merged=false;
  expect(await client.preview(input),"BLOCKED","MR_NOT_MERGED");
  control.merged=true;
  const preview=ready(await client.preview(input));
  control.materials=preview.intent;
  const {stamp}=await call(client,input);
  const revise={action:"revise",id,expected:stamp,graph:{units:[{...request.graph.units[0],criterion:"Changed"}]}};
  expect(await client.preview(revise),"BLOCKED","GITLAB_MISMATCH");
  control.materials=undefined;
  const next=await call(client,revise);
  assert.notEqual(next.stamp.intent,preview.intent);
  assert.equal(control.calls.at(-1).stamp.revision,next.stamp.revision);
  assert.equal(control.ci,undefined);
});

test("05. included с S-01 открывает S-02 до слияния эпика, затем локальный архив",async t=>{
  const {pkg,id,request,open,path,put,options}=await catalog(t);
  put(path+"tasks.md","## 1. API\n- [ ] 1.1 Первый\n- [ ] 1.2 Второй\n");
  request.graph.units=["S-01","S-02"].map((id,i)=>({id,kind:"stage",criterion:"Works",paths:["src/"+i],
    ...(i&&{dependsOn:[{id:"S-01",condition:"delivered"}]})}));
  request.graph.settings={planning:{publication:"included"},delivery:{strategy:"stage",
    provider:"gitlab",server,target:"main",epic:"epic",stageTarget:"epic",epicMerge:"mr"}};
  options.finishFacts.criteria={"S-01":true,"S-02":true};
  const control=transport(pkg);
  const api=open({deliverySource:control.deliverySource});
  const draft=await call(api,request);
  const active=await call(api,{id,action:"activate",expected:draft.stamp});
  assert.equal(control.calls.length,0);
  const one=await call(api,{id,action:"finish",unit:"S-01",expected:active.stamp});
  const next={id,action:"next"};
  control.materials="wrong";
  expect(await api.read(next),"BLOCKED");
  control.materials=undefined;
  assert.equal(ready(await api.read(next)).choice.id,"S-02");
  assert.ok(control.calls.every(r=>r.part==="S-01"&&r.target==="epic"&&r.materials===active.stamp.intent));
  const revision={id,action:"revise",expected:one.stamp,graph:{units:request.graph.units}};
  expect(await api.preview(revision),"BLOCKED","PLAN_REPUBLICATION_REQUIRED");
  const finish={id,action:"finish",unit:"S-02",expected:one.stamp};
  const {operationId,digest}=ready(await api.preview(finish));
  control.revokeAt=control.calls.length+2;
  expect(await api.apply({...finish,operationId,digest}),"BLOCKED","MR_NOT_MERGED");
  control.merged=true;
  const two=await call(api,finish);
  const delivery=ready(await api.read({id,action:"delivery"}));
  assert.deepEqual(delivery.proof.map(r=>r.part),["S-01","S-02","@integration"]);
  assert.equal(control.ci,undefined);
  await call(api,{id,action:"complete",expected:two.stamp});
});

test("05. При прежнем policyHash CI подтверждается на A, вершина B и C не заменяет A",async t=>{
  const {pkg,id,request,open,unit}=await catalog(t);
  request.graph.settings={delivery:{strategy:"stage",provider:"gitlab",server,target:"main",jobs:["build"]}};
  const control=transport(pkg);
  const api=open({deliverySource:control.deliverySource,
    revisionFacts:{deliveryCapabilities:{main:{preservation:true,jobs:{build:true}}}}});
  const challenge=await api.preview(request);
  expect(challenge,"BLOCKED","CORE_POLICY_MIGRATION_REQUIRED");
  assert.equal(control.calls.length,0);
  const draft=await call(api,{...request,operationId:challenge.operationId,ciConfirmation:challenge.ci.digest});
  const active=await call(api,{id,action:"activate",expected:draft.stamp});
  assert.equal(active.policyHash,challenge.ci.policyHash);
  const done=await call(api,{id,action:"finish",unit,expected:active.stamp});
  const input={id,action:"delivery"};
  control.job=B;
  expect(await api.read(input),"BLOCKED");
  control.job=A;
  for(const head of [B,C]) {
    control.head=head;
    const [proof]=ready(await api.read(input)).proof;
    assert.equal(proof.input,A);
    assert.equal(proof.head,head);
  }
  await call(api,{id,action:"complete",expected:done.stamp});
});

test("05. Отзыв публикации после начала правки снимает локальное ожидание при повторе",async t=>{
  const {request,id,pkg,open,api}=await catalog(t);
  request.graph.settings={planning:{publication:"mr",target:"main"}};
  const {stamp:expected}=await call(api,request);
  const control=transport(pkg);
  const client=open({deliverySource:control.deliverySource});
  const active=await call(client,{id,action:"activate",expected});
  const input={id,action:"revise",expected:active.stamp,
    graph:{units:[{...request.graph.units[0],criterion:"Changed"}]}};
  const {operationId,digest}=ready(await client.preview(input));
  const pending=async()=>ready(await api.read({id,action:"history"})).pending;
  const interrupted=open({deliverySource:async request=>(await pending()).length?
    {status:"UNKNOWN",reasons:[{code:"OFFLINE"}]}:control.deliverySource(request)});
  const apply={...input,operationId,digest};
  expect(await interrupted.apply(apply),"UNKNOWN");
  assert.equal((await pending()).length,1);
  control.merged=false;
  expect(await client.apply(apply),"BLOCKED","MR_NOT_MERGED");
  assert.equal((await pending()).length,0);
  control.merged=true;
  ready(await client.preview(input));
});

test("16. После finish проверка поставки обязательна для next, claim и begin",async t=>{
  const constraints={execution:{byDeliveryStrategy:{stage:{dependency:"delivered",stageDependency:"delivered"}}}};
  const {pkg,id,request,open,path,put,options}=await catalog(t,{coordination:{registry:"local",exclusivity:"task"}});
  put(path+"tasks.md","## 1. API\n- [ ] 1.1 Первый\n- [ ] 1.2 Второй\n");
  request.graph.units=["S-01","S-02"].map((id,i)=>({id,kind:"stage",criterion:"Works",paths:["src/"+i],
    ...(i&&{dependsOn:["S-01"]})}));
  request.graph.settings={execution:{dependency:"delivered"},delivery:{strategy:"stage",
    provider:"gitlab",server,target:"main",epic:"epic",stageTarget:"epic",epicMerge:"mr"}};
  options.finishFacts.criteria={"S-01":true,"S-02":true};
  const control=transport(pkg);
  const policy={constraints};
  const api=open({policy,deliverySource:control.deliverySource});
  const draft=await call(api,request);
  const active=await call(api,{id,action:"activate",expected:draft.stamp});
  const run=(action,expected,unit="S-01")=>call(api,{id,action,expected,unit});
  await run("claim",active.stamp);
  const started=await run("begin",active.stamp);
  const {stamp:expected}=await run("finish",started.stamp);
  const unit="S-02",claim={id,action:"claim",unit,expected},begin={...claim,action:"begin"};
  const next={id,action:"next"};
  const offline=open({policy});
  for(const result of [await offline.read(next),await offline.preview(claim),await offline.preview(begin)]){
    assert.notEqual(result.status,"READY");
    assert.ok(result.reasons.some(r=>r.code.startsWith("DELIVERY")),JSON.stringify(result.reasons));
  }
  assert.equal(ready(await api.read(next)).choice.id,unit);
  await call(api,claim);
  const {operationId,digest}=ready(await api.preview(begin));
  control.merged=false;
  const refused=await api.apply({...begin,operationId,digest});
  assert.notEqual(refused.status,"READY");
  assert.ok(refused.reasons.some(r=>["MR_NOT_MERGED","DELIVERY_MISSING"].includes(r.code)),JSON.stringify(refused.reasons));
  assert.deepEqual(ready(await api.read({id,action:"status"})).stamp,expected);
  control.merged=true;
  const resumed=await call(api,begin);
  assert.equal(resumed.canEdit,true);
  control.merged=false;
  const revoked=await api.preview({action:"finish",id,unit,expected:resumed.stamp});
  assert.notEqual(revoked.status,"READY");
  assert.ok(revoked.reasons.some(r=>["MR_NOT_MERGED","DELIVERY_MISSING"].includes(r.code)),JSON.stringify(revoked.reasons));  assert.ok(control.calls.every(r=>r.part==="S-01"&&r.target==="epic"));
});

for(const epic of [false,true]) test("C3. Допуск S-02 по обязательным целям и CI · "+(epic?"эпик с пересмотром":"прямой MR"),async t=>{
  const {pkg,id,request,open,path,put}=await catalog(t,{coordination:{registry:"local",exclusivity:"task"}});
  const tasks="## 1. API\n- [ ] 1.1 S-01 Первый\n- [ ] 1.2 S-02 Второй\n";
  put(path+"tasks.md",tasks);
  const primary=epic?"epic":"next";
  const units=["S-01","S-02"].map((id,i)=>({id,kind:"stage",criterion:"Works",paths:["src/"+i],
    ...(i&&{dependsOn:[{id:"S-01",condition:"delivered"}]})}));
  request.graph.units=units;
  request.graph.settings={planning:{publication:"mr",target:"next"},delivery:{
    strategy:"stage",provider:"gitlab",server,target:"next",jobs:["build"],targets:[{id:"stable",required:true}],
    ...(epic&&{epic:primary,stageTarget:primary,epicMerge:"mr"})}};
  const capability={preservation:true,jobs:{build:true}};
  const calls=[];
  let missing,revoked,wrongJob,oldLink,integration=false;
  const deliverySource=pkg.createGitLabObservations({server,project,
    link(r) {
      if((r.part==="@integration"&&!integration) || r.target===missing) return null;
      const iid=10*r.stamp.revision+({"@plan":1,"S-01":2,"S-02":3,"@integration":4})[r.part]+(r.target==="stable"?5:0);
      const link={...r,iid,input:iid.toString(16).padStart(40,"0"),source:r.from??"work-"+iid};
      calls.push(link);
      return r.part==="S-01"&&r.target===primary&&oldLink?oldLink:link;
    },
    merge({target,iid,source,input,materials}) {
      return {server,project,target,iid,source,input,materials,output:B,head:B,state:"merged",method:"merge",
        author:"alice",complete:true,reachable:true,preserved:true,revoked:target===revoked};
    },
    pipeline({input,iid}) {return {server,project,input,id:iid,status:"success",complete:true};},
    jobs({id,input}) {
      const jobInput=wrongJob?.id===id?wrongJob.input:input;
      return {page:1,total:1,next:null,rows:[{server,project,id,pipeline:id,input:jobInput,
        name:"build",status:"success",retried:false}]};
    }
  });
  const api=open({deliverySource,finishFacts:{criteria:{"S-01":true,"S-02":true}},
    revisionFacts:{deliveryCapabilities:{next:capability,epic:capability,stable:capability}}});
  async function confirm(input) {
    const challenge=await api.preview(input);
    expect(challenge,"BLOCKED","CORE_POLICY_MIGRATION_REQUIRED");
    return call(api,{...input,operationId:challenge.operationId,ciConfirmation:challenge.ci.digest});
  }
  async function finish(unit,expected) {
    await call(api,{id,action:"claim",unit,expected});
    const started=await call(api,{id,action:"begin",unit,expected});
    return (await call(api,{id,action:"finish",unit,expected:started.stamp})).stamp;
  }
  const draft=await confirm(request);
  const active=await call(api,{action:"activate",id,expected:draft.stamp});
  assert.ok(calls.some(r=>r.part==="@plan"&&r.target==="next"&&r.materials===active.stamp.intent));
  let expected=await finish("S-01",active.stamp);
  const claim=()=>({id,action:"claim",unit:"S-02",expected});
  const deny=async code=>expect(await api.preview(claim()),"BLOCKED",code);
  const receiptAbsent=async()=>assert.notEqual((await api.read({id,action:"receipt"})).status,"READY");
  const stage=(target=primary)=>calls.findLast(r=>r.part==="S-01"&&r.target===target);
  for(const target of [primary,"stable"]) {
    missing=target;
    await deny("DELIVERY_MISSING");
    missing=undefined;
    revoked=target;
    await deny("DELIVERY_REVOKED");
    revoked=undefined;
    wrongJob={id:stage(target).iid,input:A};
    await deny("GITLAB_MISMATCH");
    wrongJob=undefined;
  }
  const {operationId,digest}=ready(await api.preview(claim()));
  const saved={...claim(),operationId,digest};
  if(epic) {
    const previous=stage();
    assert.equal(previous.stamp.revision,expected.revision);
    const changed=[{...units[0],criterion:"Returns a catalog"},units[1]];
    const revised=await confirm({id,action:"revise",expected,graph:{units:changed}});
    assert.notEqual(revised.stamp.revision,expected.revision);
    assert.ok(calls.some(r=>r.part==="@plan"&&r.target==="next"&&r.materials===revised.stamp.intent));
    expect(await api.apply(saved),"BLOCKED","STALE_REVISION");
    const free=async()=>assert.deepEqual(ready(await api.read({id,action:"registry"})).registry.entries,[]);
    await free();
    const status=ready(await api.read({id,action:"status"}));
    assert.notEqual(status.progress["S-01"],"done");
    // Уточнённый критерий отменил прежний finish. Владелец списка снимает отметку.
    put(path+"tasks.md",tasks);
    expected=await finish("S-01",revised.stamp);
    oldLink=previous;
    await deny("GITLAB_MISMATCH");
    const current=stage();
    assert.equal(current.stamp.revision,expected.revision);
    assert.match(previous.basis,/^[0-9a-f]{64}$/);
    assert.match(current.basis,/^[0-9a-f]{64}$/);
    assert.notEqual(current.basis,previous.basis);
    oldLink={...current,basis:previous.basis};
    await deny("GITLAB_MISMATCH");
    await free();
    oldLink=undefined;
    wrongJob={id:current.iid,input:previous.input};
    await deny("GITLAB_MISMATCH");
    wrongJob=undefined;
    ready(await api.preview(claim()));
    for(const {stamp,basis} of [previous,current]) t.diagnostic("S-01 → epic "+JSON.stringify({revision:stamp.revision,basis}));
  }
  expected=await finish("S-02",expected);
  const delivery=()=>api.read({id,action:"delivery"});
  const complete={id,action:"complete",expected};
  if(epic) {
    expect(await delivery(),"BLOCKED","DELIVERY_MISSING");
    expect(await api.preview(complete),"BLOCKED","DELIVERY_MISSING");
    await receiptAbsent();
    integration=true;
  }
  const closing=ready(await api.preview(complete));
  const last=calls.findLast(r=>epic?r.part==="@integration"&&r.target==="next":r.part==="S-02"&&r.target==="stable");
  wrongJob={id:last.iid,input:A};
  expect(await api.apply({...complete,operationId:closing.operationId,digest:closing.digest}),"BLOCKED","GITLAB_MISMATCH");
  await receiptAbsent();
  wrongJob=undefined;
  const {proof}=ready(await delivery());
  assert.deepEqual(proof.map(r=>[r.part,r.target]),[
    ["S-01",primary],["S-01","stable"],["S-02",primary],["S-02","stable"],...epic?[["@integration","next"]]:[]]);
  await call(api,complete);
  assert.ok(ready(await api.read({id,action:"receipt"})).receipt.sha256);
});
