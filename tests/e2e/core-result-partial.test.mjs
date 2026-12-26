import assert from "node:assert/strict";
import {readFileSync,statSync} from "node:fs";
import {join} from "node:path";
import test from "node:test";
import {publicReview} from "../helpers/core-local-result.mjs";
import {call,ready} from "../helpers/core-public.mjs";

test("После первой отметки отзыв останавливает finish до новой сверки того же результата",async t=>{
  const {root,path,api,open,id,stamp,approve,localResult,run,state,options,delivery,git}=await publicReview(t,{multi:true});
  const answer=await approve();
  const step={id,unit:"Consumer",expected:stamp};
  await call(api,{...step,action:"claim"});
  const {stamp:expected}=await call(api,{...step,action:"begin"});
  const request={...step,expected,action:"finish"};
  const {operationId,digest}=ready(await api.preview(request));
  const key={expected,operationId,digest};
  const file=name=>join(root,path,"work",name+".md");
  const read=name=>readFileSync(file(name),"utf8");
  const inode=name=>statSync(file(name)).ino;
  const base={text:read("base"),inode:inode("base")};
  const lists=["consumer","other"];
  const marked=()=>lists.filter(name=>read(name).includes("[x]"));
  assert.deepEqual(marked(),[]);
  const interrupted=open({localResult,now(){
    if(marked().length===1) throw Error("interrupted");
    return new Date();
  }},run.observations);
  const lost=await interrupted.apply({...request,...key});
  assert.equal(lost.status,"UNKNOWN",JSON.stringify(lost));
  assert.deepEqual(lost.recovery,key);
  assert.equal(ready(await state.operation(key)).value.localPhase,"writing");
  const written=marked();
  assert.equal(written.length,1);
  const first=inode(written[0]);
  const inspect=async()=>ready(await state.inspect(expected)).value;
  const finishes=events=>events.filter(e=>e.type==="finish" && e.unit==="Consumer");
  options.answer={...answer,revoked:true};
  assert.notEqual((await api.recover(key)).status,"READY");
  const pending=await inspect();
  assert.deepEqual(pending.pending.map(row=>row.request.operationId),[operationId]);
  assert.deepEqual(finishes(pending.events),[]);
  assert.deepEqual(marked(),written);

  // Валидный отчёт о другой вершине цели не подтверждает исходное намерение.
  const head=delivery.targetHead;
  delivery.targetHead=git("rev-parse","HEAD");
  assert.notEqual(delivery.targetHead,head);
  const changed=open({localResult:{...localResult,review(target){
    return {...answer,...target,reportId:"report-other",artifact:"reviews/other"};
  }}},run.observations);
  assert.notEqual((await changed.recover(key)).status,"READY");
  assert.deepEqual((await inspect()).pending,pending.pending);
  assert.deepEqual(marked(),written);
  delivery.targetHead=head;

  options.answer={...answer,reportId:"report-43",artifact:"reviews/43"};
  const result=ready(await api.recover(key));
  assert.deepEqual(ready(await api.recover(key)),result);
  const after=await inspect();
  assert.deepEqual(after.pending,[]);
  assert.deepEqual(finishes(after.events).map(e=>e.operationId),[operationId]);
  assert.deepEqual(marked(),lists);
  assert.equal(inode(written[0]),first);
  assert.deepEqual({text:read("base"),inode:inode("base")},base);
});
