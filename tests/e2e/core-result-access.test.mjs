import test from "node:test";
import assert from "node:assert/strict";
import {join} from "node:path";
import {readFileSync,writeFileSync} from "node:fs";
import {publicReview} from "../helpers/core-local-result.mjs";
import {call,ready} from "../helpers/core-public.mjs";

test("Доступен только подтверждённый потребитель",async t=>{
  const f=await publicReview(t);
  const {open,localResult,run,api,delivery,deliverySource,options,stamp:expected,id,approve,path,root}=f;
  const unit="Consumer",request={action:"next",id,unit};
  const calls=[];
  const observed=open({localResult,deliverySource:query=>{calls.push(query);return deliverySource(query);}},run.observations);
  const neighbour=async()=>{
    calls.length=0;
    assert.equal(ready(await observed.read({...request,unit:"Other"})).choice.id,"Other");
    assert.deepEqual(calls,[]);
  };
  await neighbour();
  const blocked=async()=>assert.equal((await api.read(request)).reasons[0].code,"PROGRESS_UNKNOWN");
  await blocked();
  const approval=await approve();
  const original=ready(await api.read({id,action:"history"}));
  const {digest}=await import("../../dist/kernel/hash.mjs");
  const {integrity,...competing}=structuredClone(run.observations[0]);
  competing.operationId="competing";
  competing.attempt=digest([competing.subject,competing.operationId,competing.check]);
  competing.report.passed=false;
  competing.report.failed=1;
  const mixed=open({localResult,evidence:[{...competing,integrity:digest(competing)}]});
  assert.notEqual((await mixed.read(request)).status,"READY");
  const next=ready(await observed.read(request));
  assert.equal(next.choice.id,unit);
  assert.equal(next.choice.canClaim,true);
  assert.ok(calls.length>0 && calls.every(c=>c.part==="Base"));
  const view=ready(await api.read({...request,action:"context"}));
  assert.equal(view.context.canEdit,false);
  await neighbour();
  options.answer={...approval,revoked:true};
  await blocked();
  options.answer=approval;
  delivery.merged=false;
  assert.notEqual((await api.read(request)).status,"READY");
  delivery.merged=true;
  const file=join(root,path,"tasks.md"),tasks=readFileSync(file,"utf8");
  writeFileSync(file,tasks.replace("[x]","[ ]"));
  await blocked();
  writeFileSync(file,tasks);
  assert.deepEqual(ready(await api.read({id,action:"history"})),original);
  const step={id,unit,expected};
  await call(api,{...step,action:"claim"});
  const began=await call(api,{...step,action:"begin"});
  assert.equal(began.canEdit,true);
  assert.equal(began.stamp.stateVersion,expected.stateVersion+1);
  assert.deepEqual(ready(await api.read(f.request)).target,approvalTarget(approval));
  const finished=await call(api,{...step,action:"finish",expected:began.stamp});
  const after=ready(await api.read({id,action:"history"}));
  assert.deepEqual(after.events.find(r=>r.type==="finish" && r.unit==="Base"),f.finish);
  assert.equal(after.progress.Consumer,"done");
  const last={id,unit:"Other",expected:finished.stamp};
  await call(api,{...last,action:"claim"});
  const other=await call(api,{...last,action:"begin"});
  const done=await call(api,{...last,action:"finish",expected:other.stamp});
  const closure=await api.preview({action:"complete",id,expected:done.stamp});
  assert.ok(closure.reasons.some(r=>r.code==="PROGRESS_UNKNOWN"),JSON.stringify(closure.reasons));
});

function approvalTarget({project,store,id,generation,revision,scope,kind,subject,inputs,result}) {
  return {project,store,id,generation,revision,scope,kind,subject,inputs,result};
}

test("Поставка опирается на finish, обязательное ревью на локальный результат",async t=>{
  const settings={review:{implementation:{required:true,scope:"stage"}}};
  let current;
  const reviewSource=target=>{
    current=target;
    return {...target,verified:true,revoked:false,authors:["alice","bob"],
      authorsComplete:true,reviewer:{id:"dave",kind:"agent"},remarks:[]};
  };
  const {open,localResult,run,id,approve,request,deliverySource,finish,original,git,stamp}=await publicReview(t,{settings,reviewSource});
  const queries=[];
  const observed=query=>{queries.push(query);return deliverySource(query);};
  const baseline=open({deliverySource:observed},run.observations);
  const api=open({localResult,deliverySource:observed},run.observations);
  const next={action:"next",id,unit:"Consumer"};
  await approve();
  const status={action:"status",id};
  const before=ready(await baseline.read(status));
  const after=ready(await api.read(status));
  assert.deepEqual(after.progress,before.progress);
  assert.deepEqual(after.reviewBlocks,before.reviewBlocks);
  const view=ready(await api.read(request));
  assert.match(view.decisionDigest,/^[a-f0-9]{64}$/);
  const {digest}=await import("../../dist/kernel/hash.mjs");
  assert.equal(current.result,digest({members:[["Base",view.target.result]]}));
  assert.notEqual(current.result,digest({members:[["Base",finish.result]]}));
  const query=queries.at(-1);
  const {stateVersion,...revision}=stamp;
  assert.equal(query.basis,digest({revision,id:"Base",units:["Base"],targets:["main"],provider:"gitlab",
    results:[["Base",finish.result]]}));
  const sameCopy={root:original,actor:{id:"alice",session:"a",workspace:"one"},deliverySource:observed};
  const fromOrigin=open(sameCopy);
  await fromOrigin.read(next);
  assert.equal(queries.at(-1).basis,query.basis);
  const source=join(original,"src/base/a");
  const bytes=readFileSync(source);
  writeFileSync(source,"changed in original");
  await fromOrigin.read(next);
  const old=queries.at(-1).basis;
  assert.notEqual(old,query.basis);
  await open({...sameCopy,localResult}).read(next);
  assert.equal(queries.at(-1).basis,old);
  writeFileSync(source,bytes);
  queries.length=0;
  ready(await api.read(next));
  assert.ok(queries.length>0 && queries.every(row=>row.basis===query.basis));
  assert.notEqual((await baseline.read(next)).status,"READY");
  const invalid=open({localResult,deliverySource:observed,reviewSource:undefined},run.observations);
  assert.notEqual((await invalid.read(next)).status,"READY");
  git("-c","user.name=Test","-c","user.email=test@example.invalid","commit","-qm","Empty","--allow-empty");
  assert.notEqual((await api.read(next)).status,"READY");
  const fresh=await call(open({localResult}),{id,action:"verify",expected:stamp});
  localResult.runId=fresh.operationId;
  assert.notEqual((await api.read(next)).status,"READY");
  const updated=open({localResult},fresh.observations);
  const target=ready(await updated.read(request)).target;
  const previous=localResult.review(target);
  localResult.review=()=>({...previous,...target,reportId:"new"});
  ready(await updated.read(next));
});

test("Две зависимости done не могут использовать один MR или коммит",async()=>{
  const {dependencyDeliveries}=await import("../../dist/kernel/decision/delivery.mjs");
  const {observeDeliveries}=await import("../../dist/application/core-delivery.mjs");
  const {finishedResults}=await import("../../dist/kernel/decision/basis.mjs");
  const stamp={project:"store",store:"main",id:"catalog",generation:1,revision:1,policyRevision:1,
    stateVersion:4,intent:"d".repeat(64)};
  const units=["A","B","Consumer"].map(id=>({id,kind:"stage"}));
  const delivery={strategy:"stage",provider:"gitlab",target:"main",server:"git.example.invalid"};
  const graph={units,settings:{delivery}};
  const ref=id=>({key:stamp,revision:1,id,kind:"stage"});
  const edges=["A","B"].map(id=>({from:ref("Consumer"),to:ref(id),condition:"done",source:"local"}));
  const head="a".repeat(40);
  for(const duplicate of ["mr","input","none"]) {
    const plan={...graph,unit:"Consumer",stamp,progress:{A:"done",B:"done"},results:{A:"1".repeat(64),B:"2".repeat(64)},
      localAcceptance:[{unit:"A"},{unit:"B"}],effective:{graph,settings:graph.settings},waits:{edges},
      facts:{unsynced:["A","B"]},[finishedResults]:{A:"1".repeat(64),B:"2".repeat(64)},now:new Date().toISOString()};
    await observeDeliveries({deliverySource:({basis,part,target,units,results,now})=>({status:"READY",value:{head,
      observation:{kind:"delivery",basis,part,target,units,results,project:stamp.project,source:"gitlab",
        id:part==="A"||duplicate==="mr"?"1":"2",input:part==="A"||duplicate==="input"?head:"b".repeat(40),
        output:head,server:delivery.server,author:"alice",authorVerified:true,complete:true,observedAt:now,
        method:"merge",authorized:true,revoked:false,integrated:true,reachable:true,preserved:true}}})},plan,"begin");
    assert.equal(plan.deliveryFacts.evidence.length,2);
    const result=dependencyDeliveries(plan,edges);
    if(duplicate==="none") ready(result);
    else assert.ok(result.reasons.some(r=>r.code==="SHARED_DELIVERY"));
    const seen=new Map();
    ready(dependencyDeliveries(plan,[edges[0]],undefined,{seen}));
    const second=dependencyDeliveries(plan,[edges[1]],undefined,{seen});
    if(duplicate==="mr") assert.ok(second.reasons.some(r=>r.code==="SHARED_DELIVERY"));
    else ready(second);
  }
});

test("Общий reportId оставляет спорные этапы закрытыми и сохраняет независимый допуск",async()=>{
  const {checkActive}=await import("../../dist/application/core-actions.mjs");
  const actor={id:"bob",session:"s",workspace:"w"};
  const ids=["A","B","Other"];
  const plan={stamp:{project:"store"},identity:{actor:actor.id,session:actor.session,workspace:actor.workspace},
    units:ids.map(id=>({id,kind:"stage"})),tasks:ids.map(unitId=>({unitId})),stale:[],
    progress:Object.fromEntries(ids.map(id=>[id,"done"])),unsynced:()=>ids,
    effective:{settings:{},obligations:{checks:[]}},
    localInputs:ids.map(unit=>({unit,run:{verification:{result:{observations:[]}}},
      assess:()=>({accepted:true,expiresAt:"2099-01-01T00:00:00Z",delivery:{},target:{subject:unit},
        decisionDigest:unit,reportId:unit==="Other"?"independent":"duplicate"})}))};
  checkActive({actor,finishFacts:{criteria:{A:true,B:true,Other:true}}},plan,{});
  assert.deepEqual(plan.localAcceptance.map(row=>row.unit),["Other"]);
  assert.deepEqual(plan.facts.unsynced,["A","B"]);
  assert.deepEqual(plan.facts.stale,["A","B"]);
});

test("Запись вне плана при наблюдении поставки не даёт допуск по старой версии",async t=>{
  const f=await publicReview(t);
  const {id,open,localResult,run,state,stamp,deliverySource}=f;
  await f.approve();
  const next={id,action:"next",unit:"Consumer"};
  const before=ready(await state.inspect(stamp)).value;
  let changes=0;
  const competing=open({localResult,deliverySource:async query=>{
    // Другой снимок изменяет общую версию без правок в проверяемом плане.
    ready(await state.saveSnapshot({before:{},after:{},choice:{parallel:++changes}}));
    return deliverySource(query);
  }},run.observations);
  const reviewed=ready(await competing.read(f.request));
  assert.equal(reviewed.accepted,false);
  assert.deepEqual(reviewed.missing,["STALE_PROJECT"]);
  const blocked=await competing.read(next);
  assert.notEqual(blocked.status,"READY");
  assert.equal(blocked.reasons[0].code,"STALE_PROJECT");
  const after=ready(await state.inspect(stamp)).value;
  assert.ok(changes>=2);
  assert.equal(after.projectVersion,before.projectVersion+changes);
  assert.deepEqual(after.stamp,before.stamp);
  assert.deepEqual(after.events,before.events);
  const choice=ready(await f.api.read(next)).choice;
  assert.equal(choice.id,next.unit);
  assert.equal(choice.canClaim,true);
});
