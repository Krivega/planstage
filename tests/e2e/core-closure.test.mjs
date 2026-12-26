import test from "node:test";
import assert from "node:assert/strict";
import {existsSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {installedModule} from "../helpers/openspec.mjs";
import {activeFinish,ready,start,stage,task} from "../helpers/core-finish.mjs";

const {digest,sha256}=await installedModule("kernel/hash");
const {prepareFinish,applyFinish,prepareBegin}=await installedModule("application/core-actions");
const {deliveryParts,bindParts}=await installedModule("kernel/decision/delivery");
const {advanceClosure,previewClosure}=await installedModule("kernel/closure");
const {reconcile}=await installedModule("application/core");
const A="a".repeat(40),B="b".repeat(40),C="c".repeat(40);
const result=digest("result");
const ok=value=>({status:"READY",value});
const status=(reply,want)=>assert.equal(reply.status,want,JSON.stringify(reply.reasons));
const direct={strategy:"stage",target:"main",provider:"git"};
const finish=async(o,expected,unit)=>ready(await applyFinish(o,ready(await prepareFinish(o,{expected,unit})))).stamp;
const effects=({before,after})=>[...new Set([...before,...after].map(e=>e.path))].sort().map(path=>({
  path,before:before.find(e=>e.path===path)?.sha256??null,after:after.find(e=>e.path===path)?.sha256??null
}));

async function example(t,{plain=false,delivery,extra=false,exclusivity}={}) {
  const units=[stage,task("T"),...extra?[task("U",{required:false})]:[]];
  const capability={preservation:true,jobs:{test:true}};
  const f=await activeFinish(t,{plain,units,archiveRequired:!extra,settings:{delivery:delivery??{strategy:"none"},closure:plain?{publication:"local"}:
      {publication:"git",...(!delivery&&{target:"main"})}},exclusivity,
    deliveryCapabilities:{main:capability,feature:capability}});
  const o=f.client("first");
  const held=exclusivity&&await f.lease(o,f.stamp,"T");
  const expected=await finish(o,held?await start(o,f.stamp,"T"):f.stamp,"T");
  if(held) {
    const active=ready(await f.registry(o).read()).entries;
    if(active.length) await f.lease(o,expected,"T",held);
  }
  const control={calls:0,head:A,publication:null,access:true};
  const publication={
    assess(_request,bundle,published,files) {
      if(!published) {
        for(const {path,sha256:hash} of bundle.after) assert.equal(sha256(files[path]),hash);
        files[bundle.after[0].path].fill(0);
      }
      return {result,build:published?control.build:"first"};
    },
    async observe(request,bundle){
      if(!control.publication) {
        control.calls++;
        control.publication={origin:request,target:delivery?.epicMerge==="none"?"feature":"main",
          base:A,merge:B,reference:"mr-71",integrated:true,complete:true,diffVerified:true,
          activeAbsent:true,effects:effects(bundle)};
        if(control.lose) {control.head=B;throw Error("lost");}
      }
      return ok({...control.publication,head:control.head,...control.patch});
    }
  };
  control.build="first";
  const config=o=>{
    if(!plain) o.projectBinding.branch="main";
    if(extra) Object.assign(o.archiveFacts,{obligations:[],skips:{U:"optional"}});
    o.outcomeFacts={result,targetHeads:{main:A,feature:A}};
    o.publication=publication;
    o.evidence=[];
    return o;
  };
  config(o);
  if(delivery) {
    const {events}=ready(await o.state.inspect(expected));
    const {effective}=ready(await o.state.snapshot(events.find(e=>e.type==="activate").snapshot)).choice;
    const plan={stamp:expected,effective,results:{T:events.find(e=>e.type==="finish").result},facts:o.outcomeFacts};
    const parts=bindParts(plan,ready(deliveryParts(effective.graph)));
    o.evidence=parts.map(part=>({kind:"delivery",id:A,source:"git",author:"alice",input:A,output:A,
      part:part.id,target:part.targets[0],basis:part.basis,units:part.units,results:part.results,
      from:part.from,position:part.position,observedAt:new Date().toISOString(),
      authorized:true,complete:true,revoked:false,reachable:true,preserved:true,integrated:true,
      jobsComplete:true,jobs:[{name:"test",passed:true,revision:A}]}));
  }
  const other=plain?o:config(f.clone("second"));
  other.evidence=structuredClone(o.evidence);
  return {...f,o,other,control,clock:f.control,expected};
}

for(const exclusivity of [undefined,"task"]) test(exclusivity?
  "P21 P32 два клона, истёкший резерв, отмена после потери ответа и восстановление без первой копии":
  "N12 P32 два клона без резервов, потеря ответа после слияния и недоступная копия",async t=>{
  const {o,other,expected,root,control,state,lease,clock}=await example(t,{exclusivity});
  if(exclusivity) {
    const held=await lease(o,expected,"T");
    assert.ok(held.expiresAt>clock.now);
    clock.now=held.expiresAt;
  }
  const first=ready(await previewClosure(o,expected));
  const second=ready(await previewClosure(other,expected));
  let preparations=0;
  const progress=state.progressClosure;
  state.progressClosure=(key,old,next,...args)=>{
    if(next.prepared) preparations++;
    return progress(key,old,next,...args);
  };
  control.lose=true;
  const apply=({request,bundle},options)=>advanceClosure(request,bundle,options);
  const [a,b]=await Promise.all([apply(first,o),apply(second,other)]);
  assert.notEqual(a.status,"READY");
  assert.notEqual(b.status,"READY");
  assert.equal(control.calls,1);
  const initial=control.publication.origin.operationId===first.request.operationId;
  const [winner,loser,successor]=initial?[first,second,other]:[second,first,o];
  rmSync(initial?root:other.root,{recursive:true});
  successor.outcomeFacts.targetHeads.main=B;
  successor.actor.id="bob";
  const {previewCancellation}=await installedModule("kernel/closure");
  const cancellation=await previewCancellation(successor,{expected,action:"cancel",reason:"Reject change"});
  status(cancellation,"UNKNOWN");
  assert.equal(cancellation.reasons[0].code,"RECOVERY_REQUIRED");
  control.patch={effects:control.publication.effects.slice(1)};
  const partial=await reconcile(winner.request,successor);
  assert.equal(partial.status,"UNKNOWN",JSON.stringify(partial));
  assert.equal(ready(await state.closureReceipt(expected)),null);
  assert.equal(control.calls,1);
  control.patch={};
  const done=ready(await reconcile(winner.request,successor));
  status(done,"READY");
  const replay=await apply(winner,successor);
  status(replay,"READY");
  assert.deepEqual(await apply(winner,successor),replay);
  assert.notEqual((await apply(loser,successor)).status,"READY");
  const late=await prepareBegin(successor,{expected,unit:"T"});
  status(late,"BLOCKED");
  assert.equal(late.reasons[0].code,"STALE_REVISION");
  const receipts=ready(await state.inspect(expected)).events.filter(e=>e.type==="complete");
  assert.equal(receipts.length,1);
  const row=ready(await state.operation(winner.request));
  assert.equal(digest(row.proof.protocol),replay.receipt.sha256);
  assert.equal(receipts[0].receipt.sha256,replay.receipt.sha256);
  assert.equal(preparations,1);
  status(await apply(winner,{...successor,authorize:()=>false}),"BLOCKED");
  assert.equal(control.calls,1);
});

test("N14 P33 P35 ожидание MR, частичная публикация, происхождение и продвижение после B",async t=>{
  const {o,expected,control,state}=await example(t,{delivery:direct});
  const {request,bundle}=ready(await previewClosure(o,expected));
  const run=()=>advanceClosure(request,bundle,o);
  control.patch={integrated:false};
  status(await run(),"UNKNOWN");
  assert.equal(ready(await state.operation(request)).closure.reference,"mr-71");
  control.patch={effects:control.publication.effects.slice(1)};
  control.head=B;
  status(await run(),"UNKNOWN");
  assert.equal(ready(await state.closureReceipt(expected)),null);
  control.patch={target:"other"};
  const changed=await run();
  status(changed,"BLOCKED");
  assert.equal(changed.reasons[0].code,"PUBLICATION_MISMATCH");
  assert.equal(ready(await state.closureReceipt(expected)),null);
  control.patch={};
  status(await run(),"BLOCKED");
  const [link]=o.evidence;
  link.output=B;
  o.outcomeFacts.targetHeads.main=B;
  link.jobs[0].revision=B;
  link.id=link.input=B;
  status(await run(),"BLOCKED");
  link.id=link.input=A;
  link.preserved=false;
  status(await run(),"BLOCKED");
  link.preserved=true;
  let observed=0;
  const observe=o.publication.observe;
  o.publication.observe=async()=>{if(++observed===2) control.head=C;return observe();};
  assert.notEqual((await run()).status,"READY");
  assert.equal(ready(await state.inspect(expected)).status,"active");
  o.outcomeFacts.targetHeads.main=link.preservedAt=C;
  status(await run(),"READY");
  assert.equal(ready(await state.operation(request)).proof.protocol.publication.head,C);
  assert.equal(control.calls,1);
});

test("N18 пропущены две необязательные задачи со связью, одной C достаточно для закрытия",async t=>{
  const units=[stage,task("A",{required:false}),task("B",{required:false,dependsOn:["A"]}),task("C")];
  const {client,stamp,state}=await activeFinish(t,{plain:true,archiveRequired:false,units});
  const o=client("one");
  const current=await finish(o,stamp,"C");
  o.archiveFacts={required:false,obligations:[],skips:{A:"optional",B:"optional"}};
  o.outcomeFacts={result};
  o.publication={assess:()=>({result})};
  const {request,bundle}=ready(await previewClosure(o,current));
  assert.deepEqual(bundle.skips,o.archiveFacts.skips);
  status(await advanceClosure(request,bundle,o),"READY");
  assert.equal(ready(await state.inspect(stamp)).status,"completed");
});

test("N13 begin опережает complete без резервов, условия повторно проверяются",async t=>{
  const {o,expected,control}=await example(t,{extra:true});
  const {request,bundle}=ready(await previewClosure(o,expected));
  const current=await start(o,expected,"U");
  assert.ok(current.stateVersion>expected.stateVersion);
  status(await advanceClosure(request,bundle,o),"BLOCKED");
  o.archiveFacts.obligations=["U"];
  const retry=await previewClosure(o,current);
  status(retry,"BLOCKED");
  assert.ok(retry.reasons.some(r=>r.code==="ARCHIVE_OBLIGATION"),JSON.stringify(retry.reasons));
  assert.equal(control.calls,0);
});

test("N10 новая политика и недоступный общий источник запрещают complete в отставшей копии",async t=>{
  const {o,other,expected,control,state,source}=await example(t);
  const {request,bundle}=ready(await previewClosure(other,expected));
  const read=source.read;
  source.read=()=>{throw Error("offline");};
  status(await advanceClosure(request,bundle,other),"UNKNOWN");
  source.read=read;
  const project=ready(await state.project());
  const {policyProof}=await installedModule("kernel/project");
  const config={version:4,project:"shop",constraints:{allowedTypes:["research"]}};
  writeFileSync(join(o.root,".planstage/core.yaml"),JSON.stringify(config));
  const updated=ready(await state.setPolicy(project.version,policyProof(o,config)));
  assert.equal(updated.policyRevision,expected.policyRevision+1);
  assert.notDeepEqual(readFileSync(join(o.root,".planstage/core.yaml")),readFileSync(join(other.root,".planstage/core.yaml")));
  for(const response of [await previewClosure(other,expected),await advanceClosure(request,bundle,other)]) {
    status(response,"BLOCKED");
    assert.equal(response.reasons[0].code,"POLICY_CHANGED");
  }
  assert.equal(control.calls,0);
});

test("N13 опередивший finish и подмена просмотра запрещают запись",async t=>{
  const {o,expected,control}=await example(t,{extra:true});
  const {request,bundle}=ready(await previewClosure(o,expected));
  status(await advanceClosure(request,{...bundle,archive:"openspec/changes/archive/other"},o),"BLOCKED");
  const current=await finish(o,expected,"U");
  status(await advanceClosure(request,bundle,o),"BLOCKED");
  delete o.archiveFacts.skips.U;
  const fresh=ready(await previewClosure(o,current));
  assert.deepEqual(fresh.request.expected,current);
  assert.notEqual(fresh.request.digest,request.digest);
  assert.equal(control.calls,0);
});

test("P35 P42 локальная публикация, отдельное право, изменение сборки и проверка архива перед протоколом",async t=>{
  const {o,root,changeDir,control,expected,state}=await example(t,{plain:true});
  const {request,bundle}=ready(await previewClosure(o,expected));
  const run=()=>advanceClosure(request,bundle,o);
  o.publication.authorize=()=>false;
  status(await run(),"BLOCKED");
  assert.equal(ready(await state.inspect(expected)).pending.length,0);
  delete o.publication.authorize;
  control.build="second";
  status(await run(),"BLOCKED");
  assert.equal(existsSync(changeDir),false);
  for(const {path,sha256:hash} of bundle.after) assert.equal(sha256(readFileSync(join(root,path))),hash);
  control.build="first";
  const path=join(root,bundle.archive,"tasks.md");
  writeFileSync(path,"manual");
  assert.notEqual((await run()).status,"READY");
  assert.equal(readFileSync(path,"utf8"),"manual");
  assert.equal(control.calls,0);
});

test("P35 локальная публикация без повторного запуска после потери ответа",async t=>{
  const {o,expected,state}=await example(t,{plain:true});
  const {request,bundle}=ready(await previewClosure(o,expected));
  const commit=state.commit;
  state.commit=async(...args)=>{await commit(...args);throw Error("lost");};
  status(await advanceClosure(request,bundle,o),"UNKNOWN");
  state.commit=commit;
  const reply=await advanceClosure(request,bundle,o);
  status(reply,"READY");
  assert.equal(reply.stamp.stateVersion,expected.stateVersion+1);
  assert.deepEqual(reply,ready(await state.outcome(expected,request.operationId)));
});

test("P32 истекшая выдача, запрет новой выдачи и запоздалого begin во время ожидания MR",async t=>{
  const {o,expected,control,state,registry,lease,clock}=await example(t,{exclusivity:"task"});
  await lease(o,expected,"T");
  clock.now+=2_000_000;
  const {request,bundle}=ready(await previewClosure(o,expected));
  control.patch={integrated:false};
  status(await advanceClosure(request,bundle,o),"UNKNOWN");
  const {coreEvent}=await installedModule("kernel/revisions");
  const late={expected,operationId:"late",digest:digest("late")};
  const r=registry(o);
  const grant=await r.transition({expected,action:"claim",unit:"T",operationId:"late-lease",session:o.actor.session,
    registryVersion:ready(await r.read()).version,leaseGeneration:0});
  assert.notEqual(grant.status,"READY");
  for(const type of ["begin","finish","revise","cancel","complete"]) {
    const event=coreEvent(late,type,"alice",{unit:"T",intent:digest("other"),receipt:{id:"other",sha256:digest("other")}});
    assert.notEqual((await state.commit(late,[event])).status,"READY");
  }
  clock.now+=2_000_000;
  control.head=o.outcomeFacts.targetHeads.main=B;
  control.patch={};
  status(await advanceClosure(request,bundle,o),"READY");
});

test("P32 исход локальной записи потерян до сохранения ответа источника",async t=>{
  const {o,expected,state}=await example(t,{plain:true});
  const {request,bundle}=ready(await previewClosure(o,expected));
  const progress=state.progressClosure;
  state.progressClosure=(key,old,next,verify,write)=>progress(key,old,next,verify,
    write&&(()=>{write();throw Error("interrupted");}));
  status(await advanceClosure(request,bundle,o),"UNKNOWN");
  state.progressClosure=progress;
  assert.equal(ready(await state.operation(request)).closure.stage,"writing");
  status(await advanceClosure(request,bundle,o),"READY");
});

test("N14 публикация в stageTarget при epicMerge none, отказ при потере связи",async t=>{
  const {o,expected,control}=await example(t,{delivery:{...direct,epic:"feature",stageTarget:"feature",epicMerge:"none"}});
  const {request,bundle,route}=ready(await previewClosure(o,expected));
  assert.equal(route.target,"feature");
  const run=()=>advanceClosure(request,bundle,o);
  control.lose=true;
  status(await run(),"UNKNOWN");
  const observe=o.publication.observe;
  delete o.publication.observe;
  status(await run(),"UNKNOWN");
  o.publication.observe=observe;
  o.outcomeFacts.targetHeads.feature=o.evidence[0].output=B;
  o.evidence[0].reachable=false;
  status(await run(),"BLOCKED");
  o.evidence[0].reachable=true;
  status(await run(),"READY");
  assert.equal(control.calls,1);
});

test("IV-1 P35 смена доверенной ветки при ожидании MR и во время заключительной проверки",async t=>{
  const {o,expected,state,control}=await example(t);
  const {request,bundle}=ready(await previewClosure(o,expected));
  const run=()=>advanceClosure(request,bundle,o);
  control.patch={integrated:false};
  status(await run(),"UNKNOWN");
  control.patch={};
  control.head=o.outcomeFacts.targetHeads.main=B;
  o.projectBinding.branch="release";
  o.outcomeFacts.targetHeads.release=C;
  status(await run(),"BLOCKED");
  o.projectBinding.branch="main";
  let attempts=0;
  const observe=o.publication.observe;
  o.publication.observe=async()=>{
    if(++attempts===2) o.projectBinding.branch="release";
    return observe();
  };
  status(await run(),"BLOCKED");
  assert.equal(ready(await state.inspect(expected)).status,"active");
  o.projectBinding.branch="main";
  status(await run(),"READY");
  assert.equal(control.calls,1);
});

test("IV-1 N12 локальное продолжение требует прежней привязки, повторное закрытие видит протокол",async t=>{
  const {o,state,expected,control}=await example(t,{plain:true});
  const {request,bundle}=ready(await previewClosure(o,expected));
  const run=()=>advanceClosure(request,bundle,o);
  control.build="changed";
  status(await run(),"BLOCKED");
  control.build="first";
  o.projectBinding.branch="main";
  assert.notEqual((await run()).status,"READY");
  assert.equal(ready(await state.inspect(expected)).status,"active");
  delete o.projectBinding.branch;
  const completed=await run();
  status(completed,"READY");
  const duplicate=await advanceClosure({...request,operationId:"other"},undefined,o);
  status(duplicate,"BLOCKED");
  assert.deepEqual(duplicate.receipt,completed.receipt);
});

test("IV-2 P38 обязательство появилось при повторной оценке публикации",async t=>{
  const {o,control,expected}=await example(t,{extra:true});
  const {request,bundle}=ready(await previewClosure(o,expected));
  let attempts=0;
  const assess=o.publication.assess;
  o.publication.assess=(...args)=>{
    if(++attempts===2) o.archiveFacts.obligations=["U"];
    return assess(...args);
  };
  const denied=await advanceClosure(request,bundle,o);
  status(denied,"BLOCKED");
  assert.equal(denied.reasons[0].code,"ARCHIVE_OBLIGATION");
  assert.equal(control.calls,0);
});

test("IV-2 P38 обязательство появилось при ожидании MR и перед записью протокола",async t=>{
  const {o,control,expected,state}=await example(t,{extra:true});
  const {request,bundle}=ready(await previewClosure(o,expected));
  const run=()=>advanceClosure(request,bundle,o);
  control.patch={integrated:false};
  status(await run(),"UNKNOWN");
  control.patch={};
  control.head=o.outcomeFacts.targetHeads.main=B;
  o.archiveFacts.obligations=["U"];
  status(await run(),"BLOCKED");
  o.archiveFacts.obligations=[];
  const commit=state.commit;
  state.commit=(...args)=>{
    o.archiveFacts.obligations=["U"];
    return commit(...args);
  };
  status(await run(),"BLOCKED");
  assert.equal(ready(await state.inspect(expected)).status,"active");
  o.archiveFacts.obligations=[];
  state.commit=commit;
  status(await run(),"READY");
  assert.equal(control.calls,1);
});

test("IV-3 P35 потеря ссылки на открытый MR, восстановление только по подтверждённому ключу",async t=>{
  const {o,control,expected,state}=await example(t);
  const {request,bundle}=ready(await previewClosure(o,expected));
  const run=()=>advanceClosure(request,bundle,o);
  control.lose=true;
  status(await run(),"UNKNOWN");
  control.patch={integrated:false,origin:{...request,operationId:"foreign"}};
  status(await run(),"BLOCKED");
  assert.equal(ready(await state.operation(request)).closure.reference,undefined);
  control.patch={integrated:false};
  status(await run(),"UNKNOWN");
  assert.equal(ready(await state.operation(request)).closure.reference,"mr-71");
  control.patch={integrated:true,reference:"mr-72"};
  status(await run(),"BLOCKED");
  control.patch={};
  o.outcomeFacts.targetHeads.main=B;
  status(await run(),"READY");
  assert.equal(control.calls,1);
});

test("IV-4 N12 второй ключ без исходного каталога получает ссылку только после авторизации",async t=>{
  const {o,expected}=await example(t,{plain:true});
  const {request,bundle}=ready(await previewClosure(o,expected));
  const closed=await advanceClosure(request,bundle,o);
  status(closed,"READY");
  const other={...request,operationId:"other-request"};
  const denied=await advanceClosure(other,bundle,{...o,authorize:()=>false});
  status(denied,"BLOCKED");
  assert.equal(denied.receipt,undefined);
  const duplicate=await advanceClosure(other,bundle,o);
  status(duplicate,"BLOCKED");
  assert.deepEqual(duplicate.receipt,closed.receipt);
});

test("01. Общая публикация требует отдельной оценки влияния",async t=>{
  const {o,expected,control}=await example(t);
  delete o.publication.assess;
  const result=await previewClosure(o,expected);
  status(result,"UNKNOWN");
  assert.equal(result.reasons[0].code,"PUBLICATION_IMPACT");
  assert.equal(control.calls,0);
});

test("02. После переноса в архив восстановление сверяет исходники и отчёт до записи протокола",async t=>{
  const settings={review:{implementation:{required:true}}};
  const {client,stamp,state,root}=await activeFinish(t,{plain:true,settings,units:[stage,task("T",{paths:["code"]})]});
  const o=client("a");
  writeFileSync(join(root,"code"),"original");
  let report;
  o.reviewSource=target=>report??={...target,verified:true,revoked:false,authorsComplete:true,authors:["alice"],
    reviewer:{kind:"chat",id:"other"},remarks:[]};
  const expected=await finish(o,stamp,"T");
  const {request,bundle}=ready(await previewClosure(o,expected));
  const run=()=>advanceClosure(request,bundle,o);
  const commit=state.commit;
  state.commit=()=>({status:"UNKNOWN",reasons:[{code:"OFFLINE"}]});
  status(await run(),"UNKNOWN");
  state.commit=commit;
  assert.equal(ready(await state.operation(request)).closure.stage,"published");
  writeFileSync(join(root,"code"),"changed");
  status(await run(),"BLOCKED");
  writeFileSync(join(root,"code"),"original");
  report.revoked=true;
  status(await run(),"BLOCKED");
  report.revoked=false;
  status(await run(),"READY");
});

test("14. Совместный носитель и отложенные цели сверяются до записи первой интеграции",async t=>{
  const {catalog,call,ready:success}=await import("../helpers/core-public.mjs");
  const {request,id,pkg,unit,open}=await catalog(t);
  const server="git.example.invalid",project="store";
  request.graph.settings={closure:{publication:"included"},
    delivery:{strategy:"plan",provider:"gitlab",target:"main",
      targets:["stable","release"].map(id=>({id,required:true,afterIntegration:true}))}};
  const ids={main:1,stable:2,release:2};
  let stableServer=server;
  const deliverySource=request=>pkg.createGitLabObservations({server:request.target==="stable"?stableServer:server,project,
    link:r=>!ids[r.target]?null:({...r,iid:ids[r.target],input:String(ids[r.target]).repeat(40),source:"code-"+ids[r.target]}),
    merge:({iid,input,target,source})=>({server:target==="stable"?stableServer:server,project,iid,source,target,input,head:B,output:iid===1?B:A,
      author:"alice",complete:true,revoked:false,method:"merge",reachable:true,preserved:true,state:"merged"})})(request);
  const publication={server,assess:()=>({result}),observe(origin,bundle){
    return ok({origin,target:"main",base:C,server,project,reference:"mr-1",iid:1,
      input:"1".repeat(40),source:"code-1",integrated:true,head:B,merge:B,method:"merge",
      complete:true,diffVerified:true,activeAbsent:true,effects:effects(bundle)});
  }};
  const api=open({publication,deliverySource,outcomeFacts:{result,targetHeads:{main:C}}});
  const draft=await call(api,request);
  const active=await call(api,{id,action:"activate",expected:draft.stamp});
  const {stamp:expected}=await call(api,{id,action:"finish",unit,expected:active.stamp});
  const cmd={id,action:"complete",expected};
  const {operationId,digest}=success(await api.preview(cmd));
  const key={expected,operationId,digest};
  const conflict=r=>{
    status(r,"BLOCKED");
    assert.ok(r.reasons.some(v=>v.code==="SHARED_DELIVERY"),JSON.stringify(r.reasons));
  };
  conflict(await api.apply({...cmd,...key}));
  ids.stable=1;
  conflict(await api.recover(key));
  // Оба IID меняются без correction, если конфликт не попал в deferred.
  ids.stable=3;
  stableServer="secondary.example.invalid";
  ids.release=0;
  assert.ok((await api.recover(key)).reasons.some(r=>r.code==="DELIVERY_MISSING"));
  ids.release=4;
  stableServer=server;
  assert.ok((await api.recover(key)).reasons.some(r=>r.code==="DELIVERY_ORIGIN"));
  stableServer="secondary.example.invalid";
  assert.ok(success(await api.recover(key)).receipt);
});
