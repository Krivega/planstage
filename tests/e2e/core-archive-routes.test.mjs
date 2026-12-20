import test from "node:test";
import assert from "node:assert/strict";
import {existsSync,renameSync} from "node:fs";
import {join} from "node:path";
import {catalog,ready,call} from "../helpers/core-public.mjs";
import {temporaryProject,installedModule} from "../helpers/openspec.mjs";
import {testSource} from "../helpers/core-source.mjs";

const {localRevisionSource}=await installedModule("kernel/store");
const {publicationEffects}=await installedModule("kernel/clients");
const A="a".repeat(40),B="b".repeat(40),C="c".repeat(40),D="d".repeat(40);
const result="1".repeat(64),server="git.example.invalid",project="store";
const reason=(r,code)=>assert.ok(r.status!=="READY" && r.reasons.some(v=>v.code===code),JSON.stringify(r.reasons));

for(const [mode,shared] of [["local",true],["mr",false],["mr",true],["external",true]]) {
  test("06. Архив без поставки кода, "+mode+" / "+(shared?"общий":"локальный")+" журнал",async t=>{
    const {id,unit,root,path,request,open}=await catalog(t);
    const store=temporaryProject(t).root;
    renameSync(join(root,".git"),join(store,"saved-git"));
    const source=shared?testSource(t,root,localRevisionSource(store)):undefined;
    const external=mode==="external",target=external?"documents":"main",base=external?result:A;
    request.graph.settings={closure:{publication:mode,...(mode==="mr"&&{target})}};
    let reads=0;
    const publication={server,store:target,base,assess:()=>({result}),
      observe(origin,bundle,route){
        reads++;
        assert.equal(route.mode,mode);
        return {status:"READY",value:{origin,target,reference:"archive-1",base,
          ...(external?{head:"2".repeat(64)}:{head:B,merge:B,iid:1,source:"docs",project,server,input:C,method:"merge"}),
          integrated:true,complete:true,activeAbsent:true,diffVerified:true,effects:publicationEffects(bundle)}};
      }};
    const initial=open({source,publication,outcomeFacts:{result,targetHeads:{main:A}}});
    const draft=await call(initial,request);
    const active=await call(initial,{id,action:"activate",expected:draft.stamp});
    const {stamp:expected}=await call(initial,{id,action:"finish",unit,expected:active.stamp});
    const input={id,action:"complete",expected};
    if(mode!=="local") {
      const unavailable=await open({source}).preview(input);
      assert.equal(unavailable.status,"UNKNOWN");
      assert.ok(existsSync(join(root,path)));
    }
    const {operationId,digest}=ready(await initial.preview(input));
    const key={operationId,digest,expected};
    const done=await initial.apply({...input,...key});
    const completed=mode==="mr"?ready(await open({source,publication,outcomeFacts:{result,targetHeads:{main:B}}}).recover(key)):ready(done);
    assert.ok(completed.receipt);
    assert.equal(reads===0,mode==="local");
    assert.equal(existsSync(join(root,path)),mode!=="local");
    assert.equal(ready(await initial.read({id,action:"history"})).events.filter(e=>e.type==="complete").length,1);
  });
}

test("06. Совместный MR, провал CI после публикации, исправление с собственным SHA",async t=>{
  const {request,id,pkg,unit,open}=await catalog(t);
  request.graph.settings={review:{implementation:{required:true,scope:"stage"}},planning:{publication:"included"},closure:{publication:"included"},
    delivery:{strategy:"plan",provider:"gitlab",server,target:"main",jobs:["build"]}};
  let published,correction,reassessment,job=A,input=A,head=B,merged=false;
  let report;
  const reviewSource=target=>report??={...target,verified:true,revoked:false,authorsComplete:true,authors:["alice"],
    reviewer:{kind:"chat",id:"other"},remarks:[]};
  const reports=[];
  const deliverySource=pkg.createGitLabObservations({server,project,
    link:r=>({...r,iid:input===A?1:2,input,source:"refs/heads/code"}),
    merge:link=>({server,project,iid:link.iid,source:"code",target:"main",input,head,output:head,
      author:"alice",complete:true,revoked:false,materials:link.materials,contentVerified:true,
      method:"squash",reachable:true,preserved:true,state:"merged"}),
    pipeline:()=>({server,project,input,id:1,status:"success",complete:true}),
    jobs(){
      reports.push(job);
      return {page:1,total:1,next:null,rows:[{id:7,pipeline:1,server,project,input:job,name:"build",
        status:job===A?"failed":"success",retried:false}]};
    }});
  const publication={server,
    assess:()=>({result,...(input!==A&&{build:"fixed",correction,reassessment})}),
    observe(origin,bundle) {
      published??={origin,materials:origin.expected.intent,target:"main",base:C,server,project,reference:"mr-1",iid:1,input:A,source:"code"};
      assert.deepEqual(published.origin,origin);
      return {status:"READY",value:{...published,integrated:merged,...(merged&&{head,merge:B,method:"squash",
        contentVerified:true,complete:true,diffVerified:true,activeAbsent:true,effects:publicationEffects(bundle)})}};
    }};
  const api=open({reviewSource,publication,deliverySource,outcomeFacts:{result,targetHeads:{main:C}},
    revisionFacts:{deliveryCapabilities:{main:{preservation:true,jobs:{build:true}}}}});
  const challenge=await api.preview(request);
  const draft=await call(api,{...request,operationId:challenge.operationId,ciConfirmation:challenge.ci.digest});
  const active=await call(api,{id,action:"activate",expected:draft.stamp});
  const {stamp:expected}=await call(api,{id,action:"finish",unit,expected:active.stamp});
  const cmd={id,action:"complete",expected};
  const {operationId,digest}=ready(await api.preview(cmd));
  const key={expected,operationId,digest};
  reason(await api.apply({...cmd,...key}),"PUBLICATION_PENDING");
  assert.deepEqual(reports,[]);
  merged=true;
  reason(await api.recover(key),"CI_FAILED");
  assert.equal((await api.read({id,action:"receipt"})).status,"UNKNOWN");
  input=D;head="e".repeat(40);
  reason(await api.recover(key),"GITLAB_MISMATCH");
  job=D;
  reason(await api.recover(key),"REVIEW_STALE");
  report=undefined;
  const refusal=await api.recover(key);
  reason(refusal,"PUBLICATION_RESULT");
  reassessment={verified:true,target:refusal.reasons[0].message,sha256:result};
  reason(await api.recover(key),"DELIVERY_ORIGIN");
  report=undefined;
  correction={operationId,digest,verified:true,sha256:result,part:"plan",target:"main",head,
    replaces:{id:"1",input:B},replacement:{id:"2",input:D}};
  reason(await api.recover(key),"DELIVERY_ORIGIN");
  correction.replaces.input=A;
  const {receipt}=ready(await api.recover(key));
  assert.deepEqual(ready(await api.recover(key)).receipt,receipt);
  assert.ok(reports.includes(A)&&reports.includes(D));
  assert.equal(ready(await api.read({id,action:"history"})).events.filter(e=>e.type==="complete").length,1);
});

for(const direct of [false,true]) test("06. Отложенная цель и замена после сбоя CI через "+
  (direct?"прямые свидетельства":"GitLab"),async t=>{
  const {request,id,pkg,unit,open}=await catalog(t);
  request.graph.settings={closure:{publication:"included"},
    delivery:{strategy:"plan",provider:"gitlab",server,target:"main",
      jobs:["build"],targets:[{id:"independent",required:true},{id:"dependent",required:true,afterIntegration:true}]}};
  const seen=new Set();
  let merged=false,missing=true,dependent=3,correction,reassessment;
  const deliverySource=pkg.createGitLabObservations({server,project,
    link(r) {
      seen.add(r.target);
      if(missing) return;
      const iid={main:1,independent:2,dependent}[r.target];
      return {...r,iid,input:String(iid).repeat(40),source:"code-"+iid};
    },
    merge:({iid,input,target,source})=>({server,project,iid,source,target,input,head:B,output:iid===1?B:D,
      author:"alice",complete:true,revoked:false,method:"merge",reachable:true,preserved:true,state:"merged"}),
    pipeline:({input})=>({server,project,input,id:1,status:"success",complete:true}),
    jobs:({input})=>({page:1,total:1,next:null,rows:[{id:7,pipeline:1,server,project,input,name:"build",
      status:input==="3".repeat(40) || dependent===2 && input==="2".repeat(40)?"failed":"success",retried:false}]})});
  const publication={server,assess:()=>({result,correction,reassessment}),observe(origin,bundle){
    return {status:"READY",value:{origin,target:"main",base:C,server,project,reference:"mr-1",iid:1,
      input:"1".repeat(40),source:"code-1",integrated:merged,head:B,merge:B,method:"merge",
      complete:true,diffVerified:true,activeAbsent:true,effects:publicationEffects(bundle)}};
  }};
  const deliveryCapabilities=Object.fromEntries(["main","independent","dependent"].map(target=>
    [target,{preservation:true,jobs:{build:true}}]));
  const api=open({publication,deliverySource,outcomeFacts:{result,targetHeads:{main:C}},revisionFacts:{deliveryCapabilities}});
  const challenge=await api.preview(request);
  const draft=await call(api,{...request,operationId:challenge.operationId,ciConfirmation:challenge.ci.digest});
  const active=await call(api,{id,action:"activate",expected:draft.stamp});
  const {stamp:expected}=await call(api,{id,action:"finish",unit,expected:active.stamp});
  const cmd={id,action:"complete",expected};
  assert.notEqual((await api.preview(cmd)).status,"READY");
  assert.deepEqual([...seen],["independent"]);
  missing=false;
  const {operationId,digest}=ready(await api.preview(cmd));
  reason(await api.apply({...cmd,operationId,digest}),"PUBLICATION_PENDING");
  assert.deepEqual([...seen],["independent"]);
  merged=true;
  const key={expected,operationId,digest};
  const recover=()=>api.recover(key);
  dependent=2;
  reason(await recover(),"SHARED_DELIVERY");
  dependent=3;
  if(direct) {
    const evidence=[];
    const targetHeads={};
    const reader=async request=>{
      const response=await deliverySource(request);
      const {observation,head}=response.value??response.integrated;
      evidence.push(observation);
      targetHeads[request.target]=head;
      if(request.target!=="dependent") return response;
      // Даже READY от адаптера не доказывает интеграцию чужого MR.
      return {status:"READY",value:{head,observation:{...observation,id:"99",integrated:false}}};
    };
    const options={publication,revisionFacts:{deliveryCapabilities}};
    const invalid=await open({...options,deliverySource:reader,outcomeFacts:{result}}).recover(key);
    reason(invalid,"DELIVERY_INTEGRATION");
    const collision=evidence.map(row=>row.target==="dependent"?{...row,id:"2"}:row);
    reason(await open({...options,evidence:collision,outcomeFacts:{result,targetHeads}}).recover(key),"SHARED_DELIVERY");
    const failed=await open({...options,evidence,outcomeFacts:{result,targetHeads}}).recover(key);
    reason(failed,"JOB_UNKNOWN");
  } else reason(await recover(),"CI_FAILED");
  dependent=4;
  reason(await recover(),"DELIVERY_ORIGIN");
  correction={operationId,digest,verified:true,sha256:result,part:"plan",target:"dependent",head:B,
    replaces:{id:"3",input:"3".repeat(40)},replacement:{id:"4",input:"4".repeat(40)}};
  const refused=await recover();
  reason(refused,"PUBLICATION_RESULT");
  reassessment={verified:true,target:refused.reasons[0].message,sha256:result};
  assert.ok(ready(await recover()).receipt);
  assert.deepEqual(seen,new Set(["independent","main","dependent"]));
});

test("14. Git различает исходный коммит и вершину проверки для плана, реализации и архива",async()=>{
  const {preservedDeliveries}=await installedModule("kernel/decision/basis");
  const prior={source:"git",part:"plan",id:A,input:A,output:B,head:B,target:"next"};
  const route={mode:"git",target:"next",base:B},publication={head:C,merge:C};
  const check=(patch={},head=C)=>preservedDeliveries({deliveries:[{...prior,...patch}]},
    {deliveries:[{...prior,output:C,...patch,head}]},route,publication,{});
  assert.equal(check(),true);
  const {sharesArchiveCommit}=await installedModule("kernel/decision/git");
  assert.equal(sharesArchiveCommit({...prior,output:C},publication),false);
  assert.equal(sharesArchiveCommit({...prior,input:C},publication),true);
  assert.equal(check({input:C,id:C}),false);
  assert.equal(check({},B),false);
  assert.equal(check({source:"gitlab",id:"42",server}),false);
});

test("14. Отдельный архив не использует MR поставщика в том же проекте",async()=>{
  const {preservedDeliveries}=await installedModule("kernel/decision/basis");
  const route={mode:"mr",target:"main",base:B},publication={server,project,iid:1,head:C,merge:C};
  const supplier={stamp:{project},deliveries:[{source:"gitlab",server,id:"1",target:"stable"}]};
  const basis={deliveries:[],dependencies:[supplier]};
  assert.equal(preservedDeliveries(basis,basis,route,publication,{}),false);
  const changed=structuredClone(basis);
  changed.dependencies[0].deliveries[0].id="2";
  assert.equal(preservedDeliveries(basis,changed,route,publication,{}),false);
  changed.dependencies[0].planPublication={source:"gitlab",server,id:"1"};
  assert.equal(preservedDeliveries(changed,changed,route,publication,{}),false);
  supplier.stamp.project="other";
  assert.equal(preservedDeliveries(basis,basis,route,publication,{}),true);
});
