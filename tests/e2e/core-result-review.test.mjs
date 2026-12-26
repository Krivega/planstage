import test from "node:test";
import assert from "node:assert/strict";
import {join} from "node:path";
import {readFileSync} from "node:fs";
import {publicReview} from "../helpers/core-local-result.mjs";
import {call,ready} from "../helpers/core-public.mjs";

test("Один отчёт на один снимок",async t=>{
  const {root,original,path,id,api,delivery,report,localResult,open,request,run,options}=await publicReview(t);
  const history=()=>api.read({id,action:"history"});
  const before=ready(await history());
  const tasks=()=>readFileSync(join(root,path+"tasks.md"));
  const file=tasks();
  const without=ready(await api.read(request));
  assert.equal(without.reason,"PROGRESS_UNKNOWN");
  assert.deepEqual(without.paths,["src/base/a"]);
  assert.deepEqual(without.missing,["REVIEW_MISSING"]);
  assert.equal(without.accepted,false);
  assert.equal(without.runId,run.operationId);
  assert.equal(without.delivery.input,delivery.input);
  assert.equal(without.target.subject,"Base");
  assert.equal(without.target.kind,"implementation");
  assert.equal(without.target.scope,"stage");
  assert.notEqual(without.target.result,without.finish.result);
  const accept={...without.target,...report};
  options.answer=accept;
  const accepted=ready(await api.read(request));
  assert.equal(accepted.accepted,true,JSON.stringify(accepted.missing));
  assert.equal(accepted.artifact,accept.artifact);
  assert.equal(accepted.reportId,accept.reportId);
  assert.deepEqual(accepted.target,without.target);
  assert.ok(!JSON.stringify(accepted).includes('"session"'));
  for(const delta of [{reviewer:{id:"alice",kind:"agent"}},{reviewer:{id:"bob",kind:"chat"}},
    {authors:["alice"]},{authorsComplete:false},{remarks:[{required:true,resolved:false}]},
    {expiresAt:"2001-01-01T00:00:00Z"},{revoked:true},{verified:false},{reportId:""},{inputs:"0".repeat(64)},
    {artifact:"https://user:token@host.invalid/data"}]) {
    options.answer={...accept,...delta};
    assert.equal(ready(await api.read(request)).accepted,false,JSON.stringify(delta));
  }
  options.answer=accept;
  const denied=async extra=>assert.notEqual((await open({localResult,...extra},run.observations).read(request)).accepted,true);
  await denied({localResult:undefined});
  await denied({deliverySource:undefined});
  await denied({root:original});
  await denied({localResult:{...localResult,authors:()=>({authors:["alice"],authorsComplete:false})}});
  await denied({localResult:{...localResult,authors:()=>({authors:["alice","bob","extra"],authorsComplete:true})}});
  await denied({localResult:{...localResult,runId:undefined}});
  assert.notEqual((await api.read({...request,accepted:true,localResult:accept})).status,"READY");
  delivery.merged=false;
  await denied({});
  assert.deepEqual(ready(await history()),before);
  assert.deepEqual(tasks(),file);
  delivery.merged=true;
  const next=await call(api,{id,action:"verify",expected:before.stamp});
  localResult.runId=next.operationId;
  assert.equal(ready(await api.read(request)).accepted,false);
});

test("Обязательное ревью реализации имеет отдельный предмет и голос",async t=>{
  const settings={review:{implementation:{required:true,scope:"stage"}}};
  let ordinary;
  const reviewSource=target=>ordinary={...target,verified:true,revoked:false,authors:["alice","bob"],
    authorsComplete:true,reviewer:{id:"dave",kind:"agent"},remarks:[],reportId:"original"};
  const localActor={id:"runner",principal:"carol",session:"unique",workspace:"two"};
  const {request,api,options,report,open,run,localResult}=await publicReview(t,{settings,reviewSource,localActor});
  const first=ready(await api.read(request));
  assert.deepEqual(first.missing,["REVIEW_MISSING"]);
  assert.notEqual(ordinary.inputs,first.target.inputs);
  options.answer={...report,...ordinary};
  assert.deepEqual(ready(await api.read(request)).missing,["REVIEW_STALE"]);
  const answer={...report,...first.target,reviewer:{id:"eve",kind:"agent"}};
  for(const id of ["runner","carol"]) {
    options.answer={...answer,reviewer:{id,kind:"chat"}};
    assert.deepEqual(ready(await api.read(request)).missing,["REVIEW_SELF"]);
  }
  options.answer={...answer,reportId:"original"};
  assert.deepEqual(ready(await api.read(request)).missing,["REVIEW_REUSED"]);
  options.answer=answer;
  assert.equal(ready(await api.read(request)).accepted,true);
  const missing=open({localResult,reviewSource:undefined},run.observations);
  assert.equal(ready(await missing.read(request)).accepted,false);
});

test("Снимок и поставка сохраняются до получения отчёта",async t=>{
  const {request,open,localResult,run,report,deliverySource,git}=await publicReview(t);
  const direct=open({localResult,deliverySource:async query=>{
    const row=await deliverySource(query);
    const head=git("rev-parse","HEAD");
    Object.assign(row.value.observation,{output:head,method:"fast-forward"});
    row.value.head=head;
    return row;
  }},run.observations);
  assert.deepEqual(ready(await direct.read(request)).missing,["DELIVERY_MISMATCH"]);
  let now=Date.now(),change=()=>{now+=60000;};
  const expiresAt=new Date(now+30000).toISOString();
  const api=open({now:()=>new Date(now),deliverySource:async query=>{
    const row=await deliverySource(query);
    row.value.observation.expiresAt=expiresAt;
    return row;
  },localResult:{...localResult,review:target=>{change();return {...report,...target};}}},run.observations);
  assert.deepEqual(ready(await api.read(request)).missing,["DELIVERY_INCOMPLETE"]);
  now-=60000;
  change=()=>git("-c","user.name=Test","-c","user.email=test@example.invalid","commit","-qm","Empty","--allow-empty");
  assert.deepEqual(ready(await api.read(request)).missing,["RESULT_CHANGED"]);
});
