import test from "node:test";
import assert from "node:assert/strict";
import {existsSync,readFileSync,readdirSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {call,ready} from "../helpers/core-public.mjs";
import {installedModule} from "../helpers/openspec.mjs";
import {publicReview} from "../helpers/core-local-result.mjs";

async function confirm(api,request) {
  const {digest,operationId,confirmation}=ready(await api.preview(request));
  return {...request,digest,operationId,...(confirmation&&{confirmation})};
}

test("Отзыв между просмотром и записью",async t=>{
  const {open,localResult,run,api,delivery,deliverySource,options,stamp:expected,id,approve,root,git}=await publicReview(t);
  const step={id,unit:"Consumer",expected};
  const answer=await approve();
  const replaced={...answer,reportId:"different",artifact:"reviews/99"};
  const claim={...step,action:"claim"};
  const entries=async()=>ready(await api.read({id,action:"registry"})).registry.entries;
  const rejected=async command=>{
    options.answer=replaced;
    assert.notEqual((await api.apply(command)).status,"READY");
    options.answer=answer;
  };
  const proposal=await confirm(api,claim);
  await rejected(proposal);
  assert.deepEqual(await entries(),[]);
  let reads=0;
  const changed=open({localResult,deliverySource:query=>{
    if(++reads===2) delivery.merged=false;
    return deliverySource(query);
  }},run.observations);
  assert.notEqual((await changed.apply(proposal)).status,"READY");
  assert.ok(reads>=2);
  assert.deepEqual(await entries(),[]);
  delivery.merged=true;
  const racing=open({localResult,observe:({phase})=>{
    if(phase==="apply" && ++attempt===2) options.answer=replaced;
    return {};
  }},run.observations);
  let attempt=0;
  assert.notEqual((await racing.apply(proposal)).status,"READY");
  assert.deepEqual(await entries(),[]);
  options.answer=answer;
  await call(api,claim);
  const begin={...step,action:"begin"};
  const before=await confirm(api,begin);
  await rejected(before);
  options.answer={...answer,revoked:true};
  assert.notEqual((await api.apply(before)).status,"READY");
  await call(api,{...step,action:"release"});
  assert.deepEqual(await entries(),[]);
  options.answer=answer;
  await call(api,claim);
  const {stamp}=await call(api,begin);
  const finish={...step,action:"finish",expected:stamp};
  const command=await confirm(api,finish);
  await rejected(command);
  options.answer={...answer,expiresAt:"2001-01-01T00:00:00Z"};
  assert.notEqual((await api.apply(command)).status,"READY");
  options.answer=answer;
  delivery.targetHead=git("rev-parse","HEAD");
  assert.notEqual((await api.apply(command)).status,"READY");
  delivery.targetHead=delivery.output;
  const file=join(root,"src/base/a");
  const saved=readFileSync(file);
  writeFileSync(file,"dirty");
  assert.notEqual((await api.apply(command)).status,"READY");
  writeFileSync(file,saved);
  reads=0;
  const rejectedStart=await changed.apply(command);
  assert.notEqual(rejectedStart.status,"READY");
  assert.equal(rejectedStart.recovery,undefined);
  delivery.merged=true;
  const {lockedChange}=await installedModule("storage/transactions");
  let time=performance.now();
  const clock=t.mock.method(performance,"now",()=>time+=31000);
  await lockedChange(root,async lock=>{
    const busy=await api.apply(command);
    assert.equal(busy.reasons[0].code,"WORKTREE_BUSY");
    assert.equal(busy.recovery,undefined);
    lock.check();
  });
  clock.mock.restore();
  const history=ready(await api.read({id,action:"history"}));
  assert.deepEqual(history.pending,[]);
  assert.equal(history.events.some(e=>e.type==="finish" && e.unit==="Consumer"),false);
});

for(const mode of ["before","after"]) test("Прерванный finish и отзыв — "+mode,async t=>{
  const {open,api,root,path,git,deliverySource,localResult,run,id,stamp,options,approve}=await publicReview(t);
  const answer=await approve();
  const step={id,unit:"Consumer",expected:stamp};
  await call(api,{...step,action:"claim"});
  const {stamp:expected}=await call(api,{...step,action:"begin"});
  const request=await confirm(api,{...step,expected,action:"finish"});
  const file=join(root,path,"tasks.md");
  const tasks=()=>readFileSync(file,"utf8");
  const marked=()=>tasks().includes("[x] 1.2 Consumer");
  const temp=join(root,".planstage/local-core");
  const armed=()=>existsSync(temp) && readdirSync(temp).some(p=>p.startsWith(".finish-"));
  const lock=join(git("rev-parse","--absolute-git-dir"),"agent-plan.lock");
  const locks=[];
  const observed=query=>{locks.push(existsSync(lock));return deliverySource(query);};
  const stopped=open({localResult,deliverySource:observed,now(){
    if(mode==="before"?armed():marked()) throw Error("offline");
    return new Date();
  }},run.observations);
  const lost=await stopped.apply(request);
  assert.notEqual(lost.status,"READY");
  assert.ok(locks.length>=2 && locks.every(held=>!held));
  const {recovery}=lost;
  assert.equal(recovery?.operationId,request.operationId,JSON.stringify(lost));
  assert.equal(marked(),mode==="after");
  const after=tasks();
  options.answer={...answer,revoked:true};
  const history=async()=>ready(await api.read({id,action:"history"}));
  const result=await api.recover(recovery);
  if(mode==="after") {
    assert.notEqual(result.status,"READY");
    assert.equal((await history()).pending.length,1);
    options.answer=answer;
    assert.equal((await api.recover(recovery)).reasons[0].code,"RESULT_NEW_REVIEW_REQUIRED");
    options.answer={...answer,reportId:"replacement",artifact:"reviews/54"};
    const done=ready(await api.recover(recovery));
    assert.deepEqual(ready(await api.recover(recovery)),done);
  }
  const current=await history();
  assert.deepEqual(current.pending,[]);
  assert.equal(current.events.filter(e=>e.type==="finish" && e.unit==="Consumer").length,mode==="after"?1:0);
  assert.equal(tasks(),after);
});

test("Поставщик изменился в момент выдачи резерва без исходного расхождения",async t=>{
  const {open,localResult,run,root,id,stamp:expected,api}=await publicReview(t,{unchanged:true});
  const file=join(root,"src/base/a");
  let seen=0;
  const racing=open({localResult,observe:({phase})=>{
    if(phase==="apply" && ++seen===2) writeFileSync(file,"changed");
    return {};
  }},run.observations);
  const claim=await confirm(racing,{action:"claim",unit:"Consumer",id,expected});
  assert.notEqual((await racing.apply(claim)).status,"READY");
  assert.equal(seen,2);
  assert.deepEqual(ready(await api.read({id,action:"registry"})).registry.entries,[]);
});
