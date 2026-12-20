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
