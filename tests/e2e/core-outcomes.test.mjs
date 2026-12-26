import {catalog,call,ready as apiReady} from "../helpers/core-public.mjs";
import {example} from "../helpers/core-reference.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {mkdirSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {installedModule,temporaryProject} from "../helpers/openspec.mjs";
import {activeFinish,ready} from "../helpers/core-finish.mjs";

const {resolveSettings}=await installedModule("kernel/settings");
const {digest}=await installedModule("kernel/hash");
const {buildWaits}=await installedModule("kernel/decision/waits");
const {workAdmission}=await installedModule("kernel/decision/execution");
const {deliveryParts,bindParts,verifyParts}=await installedModule("kernel/decision/delivery");
const {localGitEvidence}=await installedModule("kernel/decision/git");
const {decide}=await installedModule("kernel/decision/public");
const {evaluateOutcome}=await installedModule("kernel/decision/decide");
const {outcomeTarget}=await installedModule("kernel/decision/basis");
const {clientOutcome}=await installedModule("application/core-access");
const {coveragePlan,runCoverage}=await installedModule("application/core-extension-results");
const {prepareFinish,applyFinish,prepareBegin}=await installedModule("application/core-actions");
const now="2026-12-17T10:00:00Z", feature="feature/catalog";
const direct={strategy:"stage",provider:"git",target:"main"};
const epic={...direct,epic:feature,stageTarget:feature,epicMerge:"mr"};
const stable={...epic,targets:[{id:"stable",required:true},{id:"preview"}]};
const stage=id=>({kind:"stage",id,criterion:"Works",paths:["src/"+id]});
const stages=[stage("S-01"),stage("S-02")];
const chain=[stages[0],{...stages[1],dependsOn:["S-01"]}];
const sha=s=>digest(s).slice(0,40);
const planSubject={kind:"plan",id:"catalog"};
const result=id=>digest("result "+id);
const common={authorized:true,revoked:false,complete:true,observedAt:now};
function fixture({settings={},units=stages,checks=[],constraints}={}) {
  const effective=ready(resolveSettings({version:4,project:"shop",...(constraints&&{constraints})},
    undefined,{units,checks,settings}));
  const stamp={project:"shop",store:"local",id:"catalog",generation:1,policyRevision:1,
    revision:1,stateVersion:4,intent:digest(effective.graph)};
  const waits=ready(buildWaits({...effective.graph,...stamp}));
  const facts={targetHeads:Object.fromEntries([feature,"main","stable"].map(id=>[id,sha(id)])),
    authors:["alice","bob"],authorsComplete:true,reviewsComplete:true,acceptancesComplete:true,
    result:digest("catalog"),criteria:Object.fromEntries(units.map(u=>[u.id,true]))};
  return {...effective.graph,effective,stamp,now,waits,facts,status:"active",
    progress:Object.fromEntries(units.map(u=>[u.id,"done"])),
    results:Object.fromEntries(units.map(u=>[u.id,result(u.id)]))};
}
function rows(plan,unit="plan") {
  return bindParts(plan,ready(deliveryParts(plan,unit))).flatMap(part=>part.targets.map(target=>{
    const source=part.provider==="mr"?"gitlab":part.provider;
    const input=sha(part.id+target);
    return {...common,kind:"delivery",id:source==="git"?input:"mr-"+input,part:part.id,target,
      basis:part.basis,units:part.units,results:part.results,position:part.position,from:part.from,
      source,server:"git.example.invalid",author:"alice",authorVerified:true,input,
      output:plan.facts.targetHeads[target],preserved:true,integrated:true,reachable:true};
  }));
}
const deliveryPlan=delivery=>fixture({units:chain,settings:{delivery,execution:{dependency:"delivered"}}});
function admission(plan,evidence) {
  const facts={...plan.facts,evidence,satisfies:()=>true};
  return workAdmission({...plan,facts,progress:{"S-01":"done"}},plan.units.find(u=>u.id==="S-02"));
}
const outcome=(plan,evidence=[],action="complete")=>evaluateOutcome(plan,evidence,action);
const status=(decision,expected)=>assert.equal(decision.status,expected,JSON.stringify(decision.reasons??[]));
const vote=(p,patch={})=>({...common,kind:"acceptance",type:"acceptance",id:"carol",principal:"carol",
  subject:planSubject,source:"user",decision:"approved",target:outcomeTarget(p,patch.subject??planSubject),...patch});

test("01. Второй набор фактов не подменяет исходный план при закрытии",()=>{
  const plan={...fixture(),version:6};
  const input={plan,action:"complete",evidence:[]};
  status(decide(input),"READY");
  for(const [patch,code,path] of [
    [{allowed:{A:false}},"CORE_ACCESS_MIGRATION_REQUIRED","facts.allowed.A"],
    [{beginReviews:{}},"CORE_POLICY_MIGRATION_REQUIRED","facts.beginReviews"]
  ]) {
    const result=decide({...input,plan:{...plan,facts:{...plan.facts,...patch}},facts:plan.facts});
    status(result,"BLOCKED");
    assert.equal(result.reasons[0].code,code);
    assert.equal(result.reasons[0].message,path);
  }
  for(const patch of [{facts:plan.facts},{now:plan.now}]) {
    const result=decide({...input,plan:{...plan,facts:{...plan.facts,criteria:{}}},...patch});
    status(result,"BLOCKED");
    assert.equal(result.reasons[0].code,"INVALID_INPUT");
  }
});

test("N24 R13 P40 feature/catalog и stable до начала S-02, итоговый MR ждёт приёмки плана",()=>{
  const plan=deliveryPlan(stable);
  const [a,b,c,d,final]=rows(plan);
  final.integrated=false;
  status(admission(plan,[a]),"UNKNOWN");
  status(admission(plan,[a,{...b,integrated:false}]),"BLOCKED");
  const canBeginS02=e=>admission(plan,e).status==="READY";
  assert.equal(canBeginS02([a,final]),false);
  assert.equal(canBeginS02([a,b,final]),true);
  status(outcome(plan,[a,b,c,d,final]),"BLOCKED");
  final.integrated=true;
  status(outcome(plan,[a,b,c,final]),"UNKNOWN");
  status(outcome(plan,[a,b,c,d,final]),"READY");
});
test("N20 N22 четыре маршрута этапов, чужая цель, отзыв и отмена коммита",()=>{
  for(const provider of ["git","gitlab"]) for(const route of [direct,epic]){
    const p=deliveryPlan({...route,provider,server:"git.example.invalid"});
    const [a,b,final]=rows(p);
    for(const patch of [{integrated:false},{reachable:false},{preserved:false},{revoked:true},{reverted:true},
      {units:["S-02"]},{results:[]},{basis:digest("old")},{server:"foreign"}])
      status(admission(p,[{...a,...patch}]),"BLOCKED");
    status(admission(p,[{...a,target:"wrong"}]),"UNKNOWN");
    status(admission(p,[a]),"READY");
    status(outcome(p,[a,b]),final?"UNKNOWN":"READY");
    status(outcome(p,[a,{...b,input:a.input,id:a.id},...final?[final]:[]]),"BLOCKED");
  }
});
test("Подтверждённый finish и реальный Git, коммит остаётся в истории после отмены",async t=>{
  const {client,root,stamp,git}=await activeFinish(t,{units:chain,rows:chain,
    settings:{delivery:direct,execution:{dependency:"delivered"}}});
  const o=client("one");
  o.now=()=>new Date(now);
  mkdirSync(join(root,"src/S-01"),{recursive:true});
  const path="src/S-01/api";
  const file=join(root,path);
  writeFileSync(file,"v1");
  git("add",path);
  const commit=message=>git("-c","user.name=A","-c","user.email=a@example.invalid","commit","-qm",message);
  commit("API");
  const input=git("rev-parse","HEAD");
  const finish=ready(await prepareFinish(o,{expected:stamp,unit:"S-01"}));
  const {stamp:expected}=ready(await applyFinish(o,finish));
  const request={expected,unit:"S-02"};
  o.workFacts={satisfies:()=>true};
  status(await prepareBegin(o,request),"UNKNOWN");
  const p=deliveryPlan(direct);
  p.stamp=expected;
  p.results["S-01"]=finish.result;
  const [link]=rows(p);
  async function observe(){
    const row=await localGitEvidence({git,link:{...link,id:input,paths:[path]},now});
    o.workFacts={targetHeads:{main:git("rev-parse","HEAD")},evidence:[row]};
    return prepareBegin(o,request);
  }
  status(await observe(),"READY");
  git("rm","-q",path);
  commit("Undo");
  status(await observe(),"BLOCKED");
});
test("P39 проходят API и UI, общий сценарий нарушен, complete.enabled не отменяет проверок",async t=>{
  const {root}=temporaryProject(t);
  const p=fixture({checks:["API","UI","ALL"].map(id=>({id,type:"e2e"})),
    settings:{complete:{enabled:false,require:["release"]}}});
  const runners=Object.fromEntries(p.checks.map(({id})=>[id,{version:"v1",run:async()=>({
    complete:true,passed:id!=="ALL",observed:id,selected:1,executed:1,failed:id==="ALL"?1:0,skipped:0})}]));
  const options={root,runners,actor:{id:"alice"},operationId:"one",now:()=>new Date(now)};
  const {observations}=await runCoverage(p,options);
  const decision=outcome(coveragePlan(p,options),observations);
  status(decision,"BLOCKED");
  assert.deepEqual({...decision.coverage.checks},{API:true,UI:true,ALL:false});
});
test("Дополнительные условия complete, подтверждение перед протоколом и обязательные условия проекта",()=>{
  for(const enabled of [false,true]) for(const verifyBeforeReceipt of [false,true]){
    const p=fixture({settings:{complete:{enabled,require:["deployment"],verifyBeforeReceipt}},
      constraints:{complete:{require:["release"]}}});
    const release={...common,kind:"release",target:outcomeTarget(p,planSubject),source:"external",id:"v1",version:"1",passed:true};
    const deployment={...release,kind:"deployment",environment:"prod"};
    status(outcome(p,[],"accept"),"BLOCKED");
    status(outcome(p),"UNKNOWN");
    status(outcome(p,[release]),enabled?"UNKNOWN":"READY");
    if(enabled) status(outcome(p,[release,{...deployment,version:"2"}]),"BLOCKED");
    const initial=outcome(p,[release,deployment]);
    status(initial,"READY");
    p.receipt={basis:initial.basis};
    status(outcome(p,[release]),enabled&&verifyBeforeReceipt?"UNKNOWN":"READY");
    status(outcome(p,[deployment]),"UNKNOWN");
  }
});
test("N16 N17 порядок строк не меняет наследуемое условие и явное done",()=>{
  const a={id:"T-01",kind:"task",parent:"S-01",criterion:"API"};
  const b={...a,id:"T-02",parent:"S-02",dependsOn:["S-01"]};
  const c={...b,id:"T-03",dependsOn:[{id:"T-01",condition:"done"}]};
  for(const tasks of [[a,b,c],[c,b,a]]) for(const dependency of ["delivered","done"]) {
    const units=[...stages,...tasks];
    const project={version:4,project:"shop",defaults:{execution:{dependency}}};
    const delivery={...direct,provider:"gitlab",server:"git.example.invalid"};
    const effective=ready(resolveSettings(project,undefined,{units,settings:{delivery}}));
    const p=fixture({units,settings:effective.settings});
    p.progress={"T-01":"done","S-01":"done"};
    assert.equal(p.waits.edges.find(e=>e.from.id===b.id).condition,dependency);
    status(workAdmission(p,c),"READY");
    status(workAdmission(p,b),dependency==="done"?"READY":"UNKNOWN");
    p.facts.evidence=rows(p,"S-01");
    status(workAdmission(p,b),"READY");
  }
});

test("N18 обязательная B ждёт finish необязательной A, независимая C доступна",async t=>{
  const a={id:"A",kind:"task",parent:"S",criterion:"works",required:false};
  const units=[stage("S"),a,{...a,id:"B",required:true,dependsOn:[{id:"A",condition:"done"}]},{...a,id:"C",required:true}];
  const {client,stamp,state}=await activeFinish(t,{units});
  const o=client("one");
  const blocked=await prepareBegin(o,{expected:stamp,unit:"B"});
  status(blocked,"BLOCKED");
  assert.equal(blocked.reasons[0].code,"DEPENDENCY_PENDING");
  ready(await prepareBegin(o,{expected:stamp,unit:"C"}));
  const {stamp:expected}=ready(await applyFinish(o,ready(await prepareFinish(o,{expected:stamp,unit:"A"}))));
  const {applyBegin}=await installedModule("application/core-actions");
  ready(await applyBegin(o,ready(await prepareBegin(o,{expected,unit:"B"}))));
  const record=ready(await state.inspect(stamp));
  const snap=ready(await state.snapshot(record.events.find(e=>e.type==="activate").snapshot));
  assert.equal(snap.choice.effective.graph.units.find(u=>u.id==="A").required,false);
});

test("N21 свидетельство промежуточной ветки после сброса и восстановления маршрута",()=>{
  const p=deliveryPlan({...epic,integrationRequired:true});
  const [delivery]=rows(p);
  status(admission(p,[delivery]),"READY");
  const change=(saved,delivery)=>ready(resolveSettings({version:4,project:"shop"},saved,{settings:{delivery}})).graph;
  const reset=change(p.effective.graph,{epic:null});
  const changed=fixture(reset);
  status(admission(changed,[delivery]),"UNKNOWN");
  status(admission(changed,rows(changed,"S-01")),"READY");
  const restored=fixture(change(reset,{...epic,integrationRequired:true}));
  status(admission(restored,[delivery]),"READY");
});

test("N19 необязательная A вне этапа и её поставка остаются обязательными для B",()=>{
  const units=[{kind:"task",id:"A",required:false,criterion:"A"},{...stage("B"),dependsOn:["A"]}];
  const p=fixture({units,settings:{delivery:direct,execution:{dependency:"delivered"}}});
  const [a]=rows(p,"A"),[b]=rows(p);
  assert.equal(a.part,"plan");
  const begin=evidence=>workAdmission({...p,progress:{A:"done"},facts:{...p.facts,evidence}},units[1]);
  status(begin([]),"UNKNOWN");
  status(begin([{...a,results:[]}]),"BLOCKED");
  status(begin([a]),"READY");
  status(outcome(p,[b]),"UNKNOWN");
  status(outcome(p,[a,b]),"READY");
  status(outcome(p,[{...a,results:[]},b]),"BLOCKED");
});
test("Неполные сведения о цели и недоступный источник не равны известному отсутствию",()=>{
  const p=deliveryPlan(stable);
  const [a,b]=rows(p);
  status(admission(p,[a,{kind:"delivery",part:b.part,target:b.target,unavailable:true}]),"UNKNOWN");
  status(admission(p,[a,{...b,present:false}]),"BLOCKED");
  status(admission(p,[a,{...b,observedAt:"2026-12-19T10:00:00Z"}]),"UNKNOWN");
});
test("Происхождение, контрольная сумма и срок дополнительного свидетельства",()=>{
  const p=fixture({settings:{complete:{require:["planning"]}}});
  const row={...common,kind:"planning",source:"artifact",target:outcomeTarget(p,planSubject),
    id:"run",passed:true,checksum:digest("report")};
  p.facts.logs={run:JSON.stringify("report")};
  status(outcome(p,[row]),"READY");
  status(outcome(p,[{...row,source:"unregistered"}]),"BLOCKED");
  status(outcome(p,[{...row,checksum:digest("changed")}]),"BLOCKED");
  status(outcome(p,[{...row,expiresAt:now}]),"UNKNOWN");
});
test("Группы, серия и ручное подтверждение без ветки",()=>{
  for(const delivery of [{...direct,strategy:"group",groups:[["S-01","S-02"]]},
    {...direct,strategy:"incremental",parts:["one","two"]},{strategy:"manual",provider:"manual"}]){
    const p=fixture({settings:{delivery}});
    const records=rows(p);
    if(delivery.strategy==="manual") {
      status(outcome(p),"UNKNOWN");
      for(const part of bindParts(p,ready(deliveryParts(p)))) records.push({...common,kind:"delivery",part:part.id,
        units:part.units,results:part.results,basis:part.basis,id:part.id,author:"carol",source:"manual",
        reason:"Delivered",reference:"doc",human:true});
    }
    status(outcome(p,records),"READY");
    records[0].position=42;
    status(outcome(p,records),"BLOCKED");
  }
});
test("Путь от attach и finish до решения complete. Активный резерв, отзыв и смена результата",async t=>{
  const {client,stamp}=await activeFinish(t,{units:[stages[0]],rows:[stages[0]]});
  const options=client("one");
  const finish=ready(await prepareFinish(options,{expected:stamp,unit:"S-01"}));
  const {stamp:expected}=ready(await applyFinish(options,finish));
  const {withVerifiedBinding}=await installedModule("application/core-root");
  const {activeWork}=await installedModule("application/core-actions");
  const {outcomeSnapshot}=await installedModule("application/core-access");
  options.outcomeFacts={result:digest("current"),acceptancesComplete:true};
  const work=await withVerifiedBinding(options,{id:expected.id},context=>activeWork(options,{expected},context));
  const snapshot=()=>coveragePlan(outcomeSnapshot(work,options),options);
  const p=snapshot();
  const approval=vote(p,{subject:{kind:"plan",id:expected.id},observedAt:p.now});
  status(await clientOutcome(options,p,[],"complete"),"READY");
  status(outcome({...p,leases:[{}]},[]),"BLOCKED");
  const changed=outcome({...p,results:{"S-01":digest("new")}});
  assert.notEqual(changed.basis?.target,outcome(p).basis.target);
  status(outcome(p,[{...approval,revoked:true}]),"BLOCKED");
  options.finishFacts.criteria["S-01"]=false;
  status(outcome(snapshot(),[]),"BLOCKED");
});
test("Поставка задачи не обходит критерий составного этапа",()=>{
  const units=[...chain,{id:"T",kind:"task",parent:"S-01",criterion:"Works"}];
  const p=fixture({units,settings:{delivery:direct,execution:{dependency:"delivered"}}});
  p.facts.evidence=rows(p,"S-01");
  p.progress={T:"done"};
  status(workAdmission(p,chain[1]),"BLOCKED");
  p.progress["S-01"]="done";
  status(workAdmission(p,chain[1]),"READY");
});
test("R16 совокупность связей delivered не позволяет зачесть один коммит дважды",()=>{
  const units=[...stages,{...stage("S-03"),dependsOn:["S-01","S-02"]}];
  const p=fixture({units,settings:{delivery:direct,execution:{dependency:"delivered"}}});
  delete p.progress["S-03"];
  const [a,b]=rows(p);
  p.facts.evidence=[a,{...b,input:a.input,id:a.id}];
  status(workAdmission(p,units[2]),"BLOCKED");
  p.facts.evidence=[a,b];
  status(workAdmission(p,units[2]),"READY");
  p.waits.edges.push(structuredClone(p.waits.edges[0]));
  status(workAdmission(p,units[2]),"READY");
});
test("R16 межплановая поставка требует свидетельств действующей редакции при начале и приёмке",()=>{
  const p=fixture(),supplier=fixture({settings:{delivery:direct}});
  supplier.now=new Date().toISOString();
  supplier.stamp.id="api";
  const subject=({stamp:{project,store,id,generation,revision}})=>({key:{project,store,id,generation},revision,
    kind:"stage",id:"S-01"});
  const link={type:"depends-on",condition:"delivered",source:"registry",from:subject(p),to:subject(supplier)};
  p.waits=ready(buildWaits({...p.effective.graph,...p.stamp,workspacePlans:[{...supplier.effective.graph,...supplier.stamp}]},[link]));
  p.facts.satisfies=()=>true;
  function expect(expected) {
    status(workAdmission({...p,progress:{}},stages[0]),expected);
    status(outcome(p),expected);
  }
  expect("UNKNOWN");
  p.facts.suppliers=[supplier];
  expect("UNKNOWN");
  supplier.facts.evidence=rows(supplier,"S-01");
  expect("READY");
  supplier.facts.evidence[0].revoked=true;
  expect("BLOCKED");
  supplier.stamp.revision++;
  supplier.facts.evidence=rows(supplier,"S-01");
  expect("UNKNOWN");
});
test("C02 C07 задача T-01, предупреждение, поставка и обязательная проверка",async t=>{
  const {finishSizes}=await installedModule("kernel/decision/execution");
  const config=example(2);
  const {review,acceptance,...settings}=config.settings;
  const plan=fixture({...config,...example(7),settings});
  const task=id=>plan.units.find(u=>u.id===id);
  const api=task("T-01");
  const sizes=actual=>ready(finishSizes(plan.effective,[api],{"T-01":{actual}}));
  assert.deepEqual(sizes(500).warnings,[]);
  assert.deepEqual(sizes(501).warnings,[{code:"SIZE_LIMIT",unit:"T-01"}]);
  const deliveries=rows(plan);
  assert.deepEqual(deliveries.map(row=>[row.part,row.source,row.target]),[["S-01","gitlab","main"],["S-02","gitlab","main"]]);
  const start=(id,evidence)=>workAdmission({...plan,progress:{"T-01":"done","S-01":"done"},
    facts:{...plan.facts,evidence}},task(id));
  status(start("T-03",[]),"READY");
  assert.equal(start("T-02",[]).reasons[0].code,"DELIVERY_MISSING");
  status(start("T-02",[deliveries[0]]),"READY");
  const {root}=temporaryProject(t);
  mkdirSync(join(root,"src/api"),{recursive:true});
  writeFileSync(join(root,"src/api/items.ts"),"export const items = ['Tea'];");
  const runners={"C-01":{version:"1",run:async()=>({complete:true,passed:true,observed:"GET /items",
    selected:1,executed:1,failed:0,skipped:0})}};
  const options={root,runners,actor:{id:"alice"},operationId:"one",now:()=>new Date(now)};
  const {observations}=await runCoverage(plan,options);
  const checked=coveragePlan(plan,options);
  const approval=vote(checked);
  status(outcome(checked,[...deliveries,...observations]),"READY");
  status(outcome(checked,[...deliveries,...observations,vote(checked)]),"BLOCKED");
  status(outcome(checked,deliveries),"UNKNOWN");
});

test("C09 C12 C14 C16 сброс маршрута, три MR и две группы приёмки",()=>{
  const project={version:4,project:"shop"};
  const graph={...example(10),...example(12)};
  const saved=ready(resolveSettings(project,undefined,graph)).graph;
  const direct=ready(resolveSettings(project,saved,example(9))).graph;
  assert.deepEqual(direct.settings.delivery,example(14).settings.delivery);
  status(resolveSettings(project,{...saved,...example(9)},{}),"BLOCKED");
  status(resolveSettings({...project,defaults:example(9).settings},undefined,graph),"BLOCKED");
  const plan=fixture(graph);
  const [a,b,final]=rows(plan);
  assert.deepEqual([a,b,final].map(r=>[r.source,r.target]),[["gitlab",feature],["gitlab",feature],["gitlab","main"]]);
  status(admission(plan,[a]),"READY");
  status(outcome(plan,[a,b]),"UNKNOWN");
  status(outcome(plan,[a,b,{...final,integrated:false}]),"BLOCKED");
  status(outcome(plan,[a,b,final]),"READY");
  status(resolveSettings(project,undefined,{...example(10),settings:example(16).settings}),"BLOCKED");
});

test("C10 C13 C15 два коммита Git, проверка ветки и отдельное свидетельство итогового MR",async t=>{
  for(const number of [13,15]) {
    const {root,git}=temporaryProject(t);
    const plan=fixture({...example(10),...example(number)});
    const target=number===13?feature:"main";
    git("branch","other");
    if(number===13) git("switch","-qc",feature);
    const [a,b,final]=rows(plan);
    const commits=[];
    for(const unit of plan.units) {
      const [path]=unit.paths;
      mkdirSync(join(root,path),{recursive:true});
      writeFileSync(join(root,path,"items"),unit.criterion);
      git("add",path);
      git("-c","user.name=A","-c","user.email=a@example.invalid","commit","-qm",unit.id);
      commits.push(git("rev-parse","HEAD"));
    }
    const head=git("rev-parse",target);
    plan.facts.targetHeads[target]=head;
    const observe=(part,i,branch=target)=>localGitEvidence({git,now,link:{kind:"delivery",id:commits[i],
      paths:[plan.units[i].paths[0]+"/items"],target:branch,part:part.part,basis:part.basis,
      units:part.units,results:part.results,author:"alice",revoked:false,authorized:true}});
    const first=await observe(a,0),second=await observe(b,1);
    for(const row of [first,second]) {
      assert.equal(row.integrated,true);
      assert.equal(row.preserved,true);
      assert.equal(row.output,head);
    }
    status(admission(plan,[first]),"READY");
    const wrong=await observe(b,1,"other");
    assert.equal(wrong.integrated,false);
    status(outcome(plan,[first,wrong]),"UNKNOWN");
    if(number===13) {
      status(outcome(plan,[first,second]),"UNKNOWN");
      git("switch","-q","main");
      git("merge","-q","--ff-only",feature);
      plan.facts.targetHeads.main=git("rev-parse","main");
      status(outcome(plan,[first,second]),"UNKNOWN");
      status(outcome(plan,[first,second,{...final,input:head,output:head}]),"READY");
    } else {
      assert.equal(final,undefined);
      status(outcome(plan,[first,second]),"READY");
    }
  }
});

for(const action of ["activate","revise"]) test("R16 после "+action+" межплановая поставка проверяется при начале и приёмке",async t=>{
  const {request,api,open,id,unit}=await catalog(t);
  const draft=await call(api,request);
  const prior=action==="activate"?draft:await call(api,{id,action:"activate",expected:draft.stamp});
  const supplier=fixture({settings:{delivery:direct}});
  supplier.now=new Date().toISOString();
  supplier.stamp.id="api";
  supplier.stamp.revision=4;
  supplier.facts.evidence=rows(supplier,"S-01");
  const {waitSubject}=await installedModule("kernel/decision/links");
  const from=waitSubject(prior.stamp,request.graph.units[0]),to=waitSubject(supplier.stamp,stages[0]);
  const link={type:"depends-on",condition:"delivered",source:"registry",from,to};
  const revisionFacts={links:[link],workspacePlans:[{...supplier.effective.graph,...supplier.stamp}]};
  const client=()=>open({revisionFacts,workFacts:{suppliers:[supplier]},
    outcomeFacts:{result:digest("Catalog shown")}});
  const graph={units:[{...request.graph.units[0],criterion:"Catalog shown"}]};
  const update={action,id,expected:prior.stamp,graph};
  const active=await call(client(),update);
  assert.equal(active.stamp.revision,prior.stamp.revision+1);
  const begin={id,action:"begin",unit,expected:active.stamp};
  supplier.stamp.revision++;
  status(await client().preview(begin),"UNKNOWN");
  supplier.stamp.revision--;
  const started=await call(client(),begin);
  const done=await call(client(),{...begin,action:"finish",expected:started.stamp});
  const accept={id,action:"complete",expected:done.stamp};
  supplier.facts.evidence[0].revoked=true;
  status(await client().preview(accept),"BLOCKED");
  supplier.facts.evidence[0].revoked=false;
  status(await client().preview(accept),"READY");
  const {waits}=apiReady(await client().read({id,action:"status"}));
  assert.deepEqual(waits.edges[0].from,{...from,revision:active.stamp.revision});
  assert.deepEqual(waits.edges[0].to,to);
  assert.deepEqual(waits.blocks[0].to,waits.edges[0].from);
  assert.deepEqual(waits.blocks[0].from,to);
});

function independent(target,patch={}) {
  return {...target,verified:true,revoked:false,authorsComplete:true,authors:["alice","bob"],
    reviewer:{kind:"chat",id:"other"},remarks:[],...patch};
}

test("02. Закрытие сверяет источник, предмет, обоих авторов, отзыв и замечания",()=>{
  const plan=fixture({settings:{review:{implementation:{required:true,scope:"plan"}}}});
  const check=source=>evaluateOutcome(plan,[],"complete",source);
  status(check(),"UNKNOWN");
  for(const [patch,expected,code] of [
    [{verified:undefined},"UNKNOWN","REVIEW_ORIGIN_UNKNOWN"],
    [{verified:false},"BLOCKED","REVIEW_UNVERIFIED"],
    [{authorsComplete:false},"UNKNOWN","REVIEW_AUTHORS_UNKNOWN"],
    [{reviewer:{kind:"agent",id:"bob",session:"fresh"}},"BLOCKED","REVIEW_SELF"],
    [{authors:["alice"],reviewer:{kind:"chat",id:"bob"}},"BLOCKED","REVIEW_SELF"],
    [{authors:["alice"]},"UNKNOWN","REVIEW_AUTHORS_UNKNOWN"],
    [{kind:"plan"},"BLOCKED","REVIEW_STALE"],
    [{scope:"unit"},"BLOCKED","REVIEW_STALE"],
    [{result:sha("other")},"BLOCKED","REVIEW_STALE"],
    [{revoked:true},"BLOCKED","REVIEW_REVOKED"],
    [{remarks:[{required:true,resolved:false}]},"BLOCKED","REVIEW_OPEN"]
  ]) {
    const decision=check(target=>independent(target,patch));
    status(decision,expected);
    assert.ok(decision.reasons.some(r=>r.code===code),JSON.stringify(decision));
  }
  status(check(target=>independent(target,{remarks:[{required:false},{required:true,resolved:true}]})),"READY");
  status(check(target=>independent(target,{reviewer:{kind:"agent",id:"third"}})),"READY");
});

for(const scope of ["unit","stage","plan"]) test("02. Отчёт "+scope+" и повторная сверка при закрытии",async t=>{
  const {open,request,id,unit,put}=await catalog(t);
  request.graph.settings={review:{plan:{required:true},implementation:{independent:true,scope}}};
  const reports=new Map();
  let auto=true;
  const original="archive-result";
  let build,updated,result=original;
  const api=open({outcomeFacts:{result:original},publication:{assess:()=>({result,build})},reviewSource:target=>{
    if(auto && !reports.has(target.kind)) reports.set(target.kind,independent(target));
    const report=reports.get(target.kind);
    if((build || result!==original) && target.kind==="implementation" && report && report.result!==target.result) {
      if(auto) updated??=independent(target);
      return updated??report;
    }
    return report;
  }});
  const draft=await call(api,request);
  const {stamp:expected}=await call(api,{action:"activate",id,expected:draft.stamp});
  auto=false;
  const input={id,unit,expected,action:"finish"};
  if(scope!=="plan") assert.equal((await api.preview(input)).status,"UNKNOWN");
  auto=true;
  const finished=await call(api,input);
  assert.equal(reports.has("implementation"),scope!=="plan");
  auto=false;
  const close={id,action:"complete",expected:finished.stamp};
  if(scope==="plan") assert.equal((await api.preview(close)).status,"UNKNOWN");
  auto=true;
  apiReady(await api.preview(close));
  auto=false;
  result="changed-result";
  assert.equal((await api.preview(close)).reasons[0]?.code,"REVIEW_STALE");
  result=original;
  build="includes-specs";
  assert.equal((await api.preview(close)).reasons[0]?.code,"REVIEW_STALE");
  auto=true;
  apiReady(await api.preview(close));
  assert.notEqual(updated.result,reports.get("implementation").result);
  auto=false;
  updated.revoked=true;
  assert.equal((await api.preview(close)).reasons[0]?.code,"REVIEW_REVOKED");
  build=undefined;
  for(const kind of ["plan","implementation"]) {
    reports.get(kind).revoked=true;
    const view=apiReady(await api.read({id,action:"status"}));
    if(kind==="plan") assert.equal(view.scope.admission.status,"BLOCKED");
    if(kind==="implementation" && scope!=="plan") {
      assert.equal(view.recordedProgress[unit],"done");
      assert.notEqual(view.progress[unit],"done");
    }
    const refusal=await api.preview(close);
    assert.equal(refusal.reasons[0]?.code,"REVIEW_REVOKED",JSON.stringify(refusal.reasons));
    reports.get(kind).revoked=false;
  }
  put("src/a","changed");
  assert.equal((await api.preview(close)).reasons[0]?.code,"REVIEW_STALE");
  auto=true;
  reports.delete("implementation");
  updated=undefined;
  build="includes-specs";
  await call(api,close);
  assert.notEqual(updated.result,reports.get("implementation").result);
  assert.equal(apiReady(await api.read({id,action:"history"})).events.filter(e=>e.type==="finish").length,1);
});

test("02. Недоступность источника не скрывает блокировку, основание плана сверяется отдельно",()=>{
  const plan=fixture({settings:{review:{implementation:{required:true}}}});
  plan.facts.criteria["S-01"]=false;
  const decision=outcome(plan);
  status(decision,"BLOCKED");
  assert.ok(decision.reasons.some(r=>r.code==="CRITERION_REQUIRED"));
  const p=fixture({settings:{review:{plan:{required:true}}}});
  p.intentTarget=digest("proposal");
  const {project,store,id,generation,revision,intent}=p.stamp;
  p.planReview={project,store,id,generation,revision,kind:"plan",scope:"plan",subject:"plan",
    inputs:digest("another proposal"),result:intent};
  status(evaluateOutcome(p,[],"complete",independent),"UNKNOWN");
});

test("02. Доказанная поставка не подменяет отозванный отчёт, при восстановлении слияние не повторяется",()=>{
  const plan=fixture({units:chain,settings:{delivery:direct,execution:{dependency:"delivered"},
    review:{implementation:{required:true}}}});
  delete plan.progress["S-02"];
  plan.facts.evidence=rows(plan,"S-01");
  const history=structuredClone(plan.facts.evidence);
  let revoked=false;
  const check=()=>workAdmission(plan,chain[1],target=>independent(target,{revoked}));
  status(check(),"READY");
  revoked=true;
  status(check(),"BLOCKED");
  revoked=false;
  status(check(),"READY");
  assert.deepEqual(plan.facts.evidence,history);
});

test("02. После смены клиента сохраняется известный автор плана",async t=>{
  const {request,id,unit,open}=await catalog(t);
  request.graph.settings={review:{plan:{required:true}}};
  const api=open({reviewSource:independent,revisionFacts:{authors:["alice","bob"],authorsComplete:true}});
  const draft=await call(api,request);
  const active=await call(api,{id,action:"activate",expected:draft.stamp});
  const {stamp:expected}=await call(api,{id,action:"finish",unit,expected:active.stamp});
  const next=open({reviewSource:target=>independent(target,{authors:["bob"],reviewer:{kind:"chat",id:"alice"}})});
  const refused=await next.preview({id,action:"complete",expected});
  assert.equal(refused.reasons[0].code,"REVIEW_SELF");
});

test("02. Состав этапа включает выполненную необязательную задачу, от которой зависит результат",()=>{
  const units=[stage("S"),{kind:"task",id:"A",parent:"S",paths:["src/a"],required:false,criterion:"A"},
    {kind:"task",id:"B",parent:"S",paths:["src/b"],dependsOn:["A"],criterion:"B"}];
  const p=fixture({units,settings:{review:{implementation:{required:true,scope:"stage"}}}});
  let report;
  const check=()=>evaluateOutcome(p,[],"complete",target=>report??=independent(target));
  status(check(),"READY");
  assert.equal(report.subject,"S");
  p.results.A=digest("new A");
  const decision=check();
  status(decision,"BLOCKED");
  assert.equal(decision.reasons[0].code,"REVIEW_STALE");
});

test("02. Перед захватом перепроверяется отзыв отчёта внешнего поставщика",async t=>{
  const {request,api,open,id,unit}=await catalog(t,{coordination:{registry:"local",limit:1}});
  const draft=await call(api,request);
  const supplier=fixture({settings:{delivery:direct,review:{implementation:{required:true}}}});
  supplier.stamp.id="api";
  supplier.now=new Date().toISOString();
  supplier.facts.evidence=rows(supplier,"S-01");
  const {waitSubject}=await installedModule("kernel/decision/links");
  const from=waitSubject(draft.stamp,request.graph.units[0]),to=waitSubject(supplier.stamp,stages[0]);
  const link={type:"depends-on",condition:"delivered",source:"registry",from,to};
  const revisionFacts={links:[link],workspacePlans:[{...supplier.effective.graph,...supplier.stamp}]};
  let reads=0;
  const client=open({revisionFacts,workFacts:{suppliers:[supplier]},
    observe:({action,phase})=>{if(action==="claim" && phase==="apply") reads++;return {};},
    reviewSource:target=>independent(target,{revoked:reads>=2})});
  const graph={units:[{...request.graph.units[0],criterion:"Catalog shown"}]};
  const {stamp:expected}=await call(client,{action:"activate",id,expected:draft.stamp,graph});
  const input={id,action:"claim",unit,expected};
  const {digest,operationId}=apiReady(await client.preview(input));
  const result=await client.apply({...input,digest,operationId});
  assert.equal(result.reasons[0]?.code,"REVIEW_REVOKED");
  assert.deepEqual(apiReady(await client.read({id,action:"registry"})).registry.entries,[]);
});

test("05. CI исходного коммита до и после продвижения цели, повтор и независимый статус конвейера",async()=>{
  const {ciBinding}=await installedModule("kernel/policy");
  const {resolveCandidate}=await installedModule("kernel/settings");
  const ciPlan=conditions=>{
    const p=deliveryPlan(epic);
    const settings={...p.settings,delivery:{...epic,...conditions}};
    p.effective=ready(resolveCandidate({version:4,project:"shop"},undefined,{settings,units:chain}));
    p.settings=p.effective.graph.settings;
    p.stamp.intent=digest(p.effective.graph);
    p.policyHash=digest("unchanged");
    p.ciConfirmation=ciBinding(p.stamp,p.policyHash,p.effective);
    return p;
  };
  const jobs=["build"],workflow={requireSuccessfulCI:true};
  const p=ciPlan({jobs,workflow});
  const evidence=rows(p).map(row=>({...row,jobsComplete:true,
    jobs:[{name:"build",revision:row.input,passed:true}],
    pipeline:{revision:row.input,passed:true,complete:true}}));
  const [a]=evidence;
  const [job]=a.jobs;
  const gate=patch=>admission(p,[{...a,...patch}]);
  for (const ciConfirmation of [undefined,{...p.ciConfirmation,revision:0},
    {...p.ciConfirmation,policyHash:digest("other")},{...p.ciConfirmation,conditions:digest("other")}]) {
    const plan={...p,ciConfirmation};
    for (const decision of [admission(plan,evidence),outcome(plan,evidence)]) {
      status(decision,"BLOCKED");
      assert.ok(decision.reasons.some(r=>r.code==="CORE_POLICY_MIGRATION_REQUIRED"));
    }
  }
  status(gate({}),"READY");
  status(outcome(p,evidence),"READY");
  status(decide({plan:{...p,version:6},action:"complete",evidence}),"READY");
  status(gate({jobs:[{...job,passed:false,superseded:true},job]}),"READY");
  status(gate({jobs:[{...job,revision:a.output}]}),"BLOCKED");
  status(gate({jobs:[{...job,passed:false}]}),"BLOCKED");
  status(gate({jobs:[]}),"BLOCKED");
  status(gate({jobsComplete:false}),"UNKNOWN");
  status(gate({jobs:[job,job]}),"UNKNOWN");
  status(gate({jobs:[{...job,stale:true}]}),"BLOCKED");
  status(gate({jobs:[{...job,complete:false}]}),"UNKNOWN");
  status(gate({jobs:[{...job,source:"ci",server:"build.example.invalid"}]}),"READY");
  status(gate({pipeline:{...a.pipeline,superseded:true}}),"BLOCKED");
  status(gate({pipeline:undefined}),"UNKNOWN");
  status(gate({pipeline:{...a.pipeline,revision:a.output}}),"BLOCKED");
  status(gate({pipeline:{...a.pipeline,passed:false}}),"BLOCKED");
  status(gate({pipeline:{...a.pipeline,complete:false}}),"UNKNOWN");
  for (const condition of [{jobs},{workflow}]) {
    const separate=ciPlan(condition);
    const [first]=rows(separate);
    status(admission(separate,[{...first,...(condition.jobs?{jobs:a.jobs,jobsComplete:true}:{pipeline:a.pipeline})}]),"READY");
  }
  for(const head of [sha("B"),sha("archive C")]) {
    p.facts.targetHeads[feature]=head;
    status(gate({preservedAt:head}),"READY");
    status(gate({preservedAt:head,jobs:[{...job,revision:head}]}),"BLOCKED");
  }
});

test("05. Встроенный план на основной цели первого этапа, ручная поставка и отказ наблюдателя",()=>{
  const p=fixture({units:chain,settings:{planning:{publication:"included"},delivery:stable,execution:{dependency:"delivered"}}});
  const [first,extra,...rest]=rows(p);
  status(admission(p,[first,extra]),"UNKNOWN");
  status(admission(p,[{...first,materials:digest("other")},extra]),"BLOCKED");
  first.materials=p.stamp.intent;
  status(admission(p,[first,extra]),"READY");
  status(outcome(p,[first,extra,...rest]),"READY");
  const failure={status:"BLOCKED",reasons:[{code:"DELIVERY_PROJECT"}]};
  p.facts.deliveryFailures={"S-02":failure};
  status(admission(p,[first,extra]),"READY");
  p.facts.deliveryFailures={"S-01":failure};
  status(admission(p,[]),"BLOCKED");
  const manual=deliveryPlan({strategy:"manual",provider:"manual"});
  const [part]=bindParts(manual,ready(deliveryParts(manual)));
  const row={...common,id:"ticket",part:part.id,kind:"delivery",basis:part.basis,source:"manual",
    author:"alice",human:true,reason:"Delivered",reference:"ticket-5",units:part.units,results:part.results};
  status(admission(manual,[row]),"READY");
  const [proof]=ready(verifyParts([part],[row]));
  assert.equal(proof.reason,row.reason);
  assert.equal(proof.reference,row.reference);
  for(const patch of [{basis:digest("другая редакция")},{units:["S-02"]},{results:[digest("другой результат")]}])
    status(admission(manual,[{...row,...patch}]),"BLOCKED");
  status(admission(manual,[{...row,reference:undefined}]),"UNKNOWN");
  status(admission(manual,[{...row,source:"gitlab"}]),"BLOCKED");
});

test("05. Наблюдатель учитывает условия предков и обязательную поставку необязательной работы",async()=>{
  const {observeDeliveries}=await installedModule("application/core-delivery");
  const {outcomeParts}=await installedModule("kernel/decision/acceptance");
  const plan=fixture({units:[stage("A"),{kind:"group",id:"G",dependsOn:["A"],criterion:"Group"},
    {...stage("B"),parent:"G"},{kind:"task",parent:"B",id:"T",criterion:"Task"}],
    settings:{delivery:direct,execution:{dependency:"delivered"}}});
  plan.unit="T";
  const reads=[];
  const options={deliverySource:async request=>{reads.push(request.part);return undefined}};
  await observeDeliveries(options,plan,"begin");
  assert.deepEqual(reads,["A"]);
  const optional=fixture({units:[{kind:"task",id:"A",required:false,criterion:"A"},{...stage("B"),dependsOn:["A"]}],
    settings:{delivery:direct,execution:{dependency:"delivered"}}});
  assert.deepEqual(outcomeParts(optional).map(p=>p.id).sort(),["B","plan"]);
});

test("05. Отдельная публикация не заменяет этап тем же коммитом или MR",()=>{
  for(const provider of ["git","gitlab"]) {
    const plan=deliveryPlan({...direct,provider});
    const [first]=rows(plan);
    plan.planPublication={source:provider,server:first.server,id:first.id};
    status(admission(plan,[first]),"BLOCKED");
    status(outcome(plan,rows(plan)),"BLOCKED");
  }
});

function linkPlans(consumer,supplier,condition="delivered",from=consumer.units[0],to=supplier.units[0]) {
  const subject=({stamp:{project,store,id,generation,revision}},unit)=>({key:{project,store,id,generation},
    revision,kind:unit.kind,id:unit.id});
  const link={type:"depends-on",condition,source:"registry",from:subject(consumer,from),to:subject(supplier,to)};
  consumer.waits=ready(buildWaits({...consumer.effective.graph,...consumer.stamp,
    workspacePlans:[{...supplier.effective.graph,...supplier.stamp}]},[link]));
  consumer.facts.suppliers=[supplier];
}

test("13. Поставка зависит от контракта CI поставщика, включая пустые условия",async()=>{
  const {ciBinding}=await installedModule("kernel/policy");
  const {resolveCandidate}=await installedModule("kernel/settings");
  for(const rule of [{},{jobs:[]},{workflow:{requireSuccessfulCI:false}},{jobs:["build"]}]) {
    const p=fixture(),s=fixture();
    s.effective=ready(resolveCandidate({version:4,project:"shop"},undefined,{units:stages,settings:{delivery:{...direct,...rule}}}));
    Object.assign(s,s.effective.graph);
    s.stamp={...s.stamp,id:"api",intent:digest(s.effective.graph)};
    s.waits=ready(buildWaits({...s.effective.graph,...s.stamp}));
    linkPlans(p,s);
    s.facts.evidence=rows(s,"S-01").map(row=>rule.jobs?.length?{...row,jobsComplete:true,
      jobs:[{name:"build",revision:row.input,passed:true}]}:row);
    function expect(code) {
      for(const decision of [workAdmission({...p,progress:{}},stages[0]),outcome(p)]) {
        status(decision,code?"BLOCKED":"READY");
        if(code) assert.ok(decision.reasons.some(r=>r.code===code),JSON.stringify(decision));
      }
    }
    if(!Object.keys(rule).length) {expect();continue;}
    const migration="CORE_POLICY_MIGRATION_REQUIRED";
    s.policyHash=digest("supplier");
    const ci=ciBinding(s.stamp,s.policyHash,s.effective);
    p.policyHash=s.policyHash;
    p.ciConfirmation=ciBinding(p.stamp,p.policyHash,p.effective);
    for(const ciConfirmation of [undefined,p.ciConfirmation,...Object.entries({store:"other",project:"other",id:"other",
      generation:2,revision:2,policyHash:digest("wrong"),conditions:digest("wrong")}).map(([k,v])=>({...ci,[k]:v}))]) {
      s.ciConfirmation=ciConfirmation;
      expect(migration);
    }
    s.ciConfirmation=ci;
    expect();
    if(rule.jobs?.length) {
      s.facts.evidence[0].jobs[0].passed=false;
      status(outcome(p),"BLOCKED");
    }
  }
});

function upstream(condition="delivered",scope="unit") {
  const p=fixture({units:chain,settings:{delivery:direct,execution:{dependency:"done"},
    review:{implementation:{required:true,scope}}}});
  p.stamp.id="api";
  p.waits=ready(buildWaits({...p.effective.graph,...p.stamp}));
  if(condition==="delivered") p.facts.evidence=rows(p,"S-02");
  const q=fixture({units:[stage("C"),{...stage("D"),dependsOn:["C"]},stage("E")],
    settings:{execution:{dependency:"done"}}});
  linkPlans(q,p,condition,q.units[0],p.units[1]);
  q.facts.satisfies=()=>true;
  return {p,q};
}

for(const condition of ["delivered","done"]) test("13. Отзыв A снимает B для C и завершённый C для D · "+condition,()=>{
  const {p,q}=upstream(condition);
  let revoked=false;
  const source=target=>independent(target,{revoked:revoked&&target.subject==="S-01"});
  const check=expected=>{
    for(const i of [0,1]) {
      const item=q.units[i];
      status(workAdmission({...q,progress:{...q.progress,[item.id]:"in_progress"}},item,source),expected);
    }
    status(workAdmission({...q,progress:{}},q.units[2],source),"READY");
    status(evaluateOutcome(q,[],"complete",source),expected);
  };
  check("READY");
  revoked=true;
  check("BLOCKED");
  revoked=false;
  check("READY");
  if(condition==="done") {
    q.facts.satisfies=()=>false;
    check("BLOCKED");
    q.facts.satisfies=()=>undefined;
    check("UNKNOWN");
    q.facts.satisfies=()=>true;
  }
  for(const suppliers of [[],[p,p],[{...p,stamp:{...p.stamp,generation:2}}],[{...p,waits:undefined}],
    [{...p,results:{}}],[{...p,effective:undefined}],[{...p,progress:undefined}]]) {
    q.facts.suppliers=suppliers;
    check("UNKNOWN");
  }
  q.facts.suppliers=[p];
  status(workAdmission({...q,progress:{}},q.units[0]),"UNKNOWN");
  const planOnly=upstream(condition,"plan").q;
  status(workAdmission({...planOnly,progress:{}},planOnly.units[0]),"READY");
});

test("13. Общие предшественники проверяются один раз за решение, цикл не даёт допуск",()=>{
  const {p,q}=upstream("done");
  const seen=[];
  const source=target=>{seen.push(target.subject);return independent(target);};
  const edge=q.waits.edges.find(e=>e.source==="registry");
  q.waits.edges.push({...edge,to:{...edge.to,id:"S-01"}});
  status(workAdmission({...q,progress:{}},q.units[0],source),"READY");
  assert.deepEqual(seen.sort(),["S-01","S-02"]);
  p.waits.edges.push({...edge,from:{...edge.to,id:"S-01"}});
  status(workAdmission({...q,progress:{}},q.units[0],source),"UNKNOWN");
});

test("13. Ссылка P → R из общего графа сохраняется при локальном снимке P",async()=>{
  const {p,q}=upstream("done");
  const r=fixture({settings:{review:{implementation:{required:true}}}});
  r.stamp.id="base";
  const {waitSubject}=await installedModule("kernel/decision/links");
  const edge={from:waitSubject(p.stamp,p.units[0]),to:waitSubject(r.stamp,r.units[0]),
    condition:"done",source:"registry",type:"depends-on"};
  q.waits=ready(buildWaits({...q.effective.graph,...q.stamp,workspacePlans:[p,r].map(s=>({...s.effective.graph,...s.stamp}))},
    [q.waits.edges.find(e=>e.source==="registry"),edge]));
  let calls=0;
  p.facts.satisfies=()=>{calls++;return true;};
  let revoked=true;
  const source=target=>independent(target,{revoked:revoked&&target.id==="base"});
  const check=expected=>{
    status(workAdmission({...q,progress:{}},q.units[0],source),expected);
    status(evaluateOutcome(q,[],"complete",source),expected);
  };
  check("UNKNOWN");
  q.facts.suppliers.push(r);
  check("BLOCKED");
  revoked=false;
  check("READY");
  assert.equal(calls,6);
});

test("13. Внешний done плана и контракта учитывает отзыв составного этапа",async()=>{
  const {waitSubject}=await installedModule("kernel/decision/links");
  const p=fixture({units:[stage("S"),{kind:"task",parent:"S",id:"A",criterion:"works"}],
    settings:{review:{implementation:{required:true,scope:"stage"}}}});
  p.stamp.id="api";
  delete p.results.S;
  p.contracts=[{id:"http",units:["S"]}];
  const q=fixture();
  q.facts.suppliers=[p];
  q.facts.satisfies=()=>true;
  for(const to of [waitSubject(p.stamp),waitSubject(p.stamp,{kind:"contract",id:"http"})]) {
    const link={from:waitSubject(q.stamp,q.units[0]),to,type:"depends-on",condition:"done",source:"registry"};
    q.waits=ready(buildWaits({...q.effective.graph,...q.stamp,
      workspacePlans:[{...p.effective.graph,...p.stamp,contracts:p.contracts}]},[link]));
    for(const [source,expected] of [[undefined,"UNKNOWN"],[target=>independent(target,{revoked:true}),"BLOCKED"],
      [target=>independent(target),"READY"]]) {
      status(workAdmission({...q,progress:{}},q.units[0],source),expected);
      status(evaluateOutcome(q,[],"complete",source),expected);
    }
  }
});

test("13. При двух версиях общего поставщика выбор и закрытие требуют сверки",async()=>{
  const {selectWork}=await installedModule("kernel/context");
  const {p,q}=upstream("done");
  const r=fixture({settings:{review:{implementation:{required:true}}}});
  r.stamp.id="base";
  linkPlans(p,r,"done");
  p.facts.satisfies=()=>true;
  const other=fixture();
  other.stamp.id="other";
  linkPlans(other,{...r,results:{...r.results,"S-01":digest("changed")}},"done");
  other.facts.satisfies=()=>true;
  q.facts.suppliers.push(other);
  const {waitSubject}=await installedModule("kernel/decision/links");
  const link={from:waitSubject(q.stamp,q.units[2]),to:waitSubject(other.stamp,other.units[0]),condition:"done",
    source:"registry",type:"depends-on"};
  q.waits=ready(buildWaits({...q.effective.graph,...q.stamp,workspacePlans:[p,other].map(s=>({...s.effective.graph,...s.stamp}))},
    [q.waits.edges.find(e=>e.source==="registry"),link]));
  const actor={id:"alice",workspace:"one",session:"a"};
  const select=()=>selectWork({...q,progress:{},attempts:[],reviewSource:target=>independent(target)},actor,[]);
  status(select(),"UNKNOWN");
  status(evaluateOutcome(q,[],"complete",target=>independent(target)),"UNKNOWN");
  other.facts.suppliers=[r];
  status(select(),"READY");
});

test("13. Сбор свидетельств для D учитывает локальную поставку предшественника C",async()=>{
  const {observeDeliveries}=await installedModule("application/core-delivery");
  const p=fixture({settings:{delivery:direct},units:[stage("B"),
    {...stage("C"),dependsOn:[{id:"B",condition:"delivered"}]},
    {...stage("D"),dependsOn:[{id:"C",condition:"done"}]}]});
  p.unit="D";
  delete p.progress.D;
  const [observation]=rows(p,"B");
  const requests=[];
  await observeDeliveries({deliverySource:req=>{
    requests.push(req.part);
    return {status:"READY",value:{observation,head:observation.output}};
  }},p,"begin");
  assert.deepEqual(requests,[observation.part]);
  status(workAdmission(p,p.units[2]),"READY");
});

test("13. Сбор свидетельств проходит из Q через P обратно к другому этапу Q",async()=>{
  const {observeDeliveries}=await installedModule("application/core-delivery");
  const {waitSubject}=await installedModule("kernel/decision/links");
  const q=fixture({settings:{delivery:direct},units:[stage("A"),stage("D"),stage("E")]});
  const p=fixture();
  p.stamp.id="api";
  q.unit="D";
  delete q.progress.D;
  const edges=[{from:waitSubject(q.stamp,q.units[1]),to:waitSubject(p.stamp,p.units[0]),condition:"done"},
    {from:waitSubject(p.stamp,p.units[0]),to:waitSubject(q.stamp,q.units[0]),condition:"delivered"}];
  q.waits=ready(buildWaits({...q.effective.graph,...q.stamp,workspacePlans:[{...p.effective.graph,...p.stamp}]},
    edges.map(edge=>({...edge,type:"depends-on",source:"registry"}))));
  q.facts.suppliers=[p];
  q.facts.satisfies=()=>true;
  const [observation]=rows(q,"A");
  const requests=[];
  await observeDeliveries({deliverySource:req=>{
    requests.push(req.part);
    return {status:"READY",value:{observation,head:observation.output}};
  }},q,"begin");
  assert.deepEqual(requests,[observation.part]);
  status(workAdmission(q,q.units[1]),"READY");
});

test("13. Пропажа контракта не мешает сбору свидетельств и выбору независимого E",async()=>{
  const {observeDeliveries}=await installedModule("application/core-delivery");
  const {selectWork}=await installedModule("kernel/context");
  const {waitSubject}=await installedModule("kernel/decision/links");
  const q=fixture({settings:{delivery:direct},units:[stage("D"),stage("E")]});
  const p=fixture();
  p.stamp.id="api";
  const link={from:waitSubject(q.stamp,q.units[0]),to:waitSubject(p.stamp,{kind:"contract",id:"api"}),
    condition:"done",source:"registry",type:"depends-on"};
  q.waits=ready(buildWaits({...q.effective.graph,...q.stamp,workspacePlans:[
    {...p.effective.graph,...p.stamp,contracts:[{id:"api",units:["S-01"]}]}]},[link]));
  q.facts.suppliers=[p];
  q.facts.satisfies=()=>true;
  q.attempts=[];
  q.progress={};
  await observeDeliveries({deliverySource:()=>assert.fail("Лишний запрос")},q,"begin");
  const next=ready(selectWork(q,{id:"alice",workspace:"one",session:"a"},[]));
  assert.equal(next.id,"E");
  assert.equal(next.excluded[0].status,"UNKNOWN");
});

function sharedDelivery(decision) {
  status(decision,"BLOCKED");
  assert.ok(decision.reasons.some(r=>r.code==="SHARED_DELIVERY"),JSON.stringify(decision.reasons));
}

test("14. GitLab не допускает один IID на две цели, Git допускает продвижение одного SHA",()=>{
  for(const provider of ["gitlab","git"]) {
    const plan=deliveryPlan({...direct,provider,targets:[{id:"stable",required:true}]});
    const evidence=rows(plan);
    const first=evidence[0],extra=evidence.find(r=>r.part===first.part && r.target==="stable");
    status(admission(plan,evidence),"READY");
    status(outcome(plan,evidence),"READY");
    extra.id=first.id;
    if(provider==="git") extra.input=first.input;
    for(const result of [admission(plan,evidence),outcome(plan,evidence)])
      if(provider==="git") status(result,"READY"); else sharedDelivery(result);
    extra.project="other";
    assert.ok(outcome(plan,evidence).reasons.some(r=>r.code==="DELIVERY_PROJECT"));
  }
});

test("14. Идентичность MR охватывает поставщиков и сам план, но ограничена проектом",()=>{
  function supplier(id,target,project="shop") {
    const s=fixture({units:[stage("S-01")],settings:{delivery:{...direct,provider:"gitlab",target}}});
    Object.assign(s.stamp,{id,project});
    s.waits=ready(buildWaits({...s.effective.graph,...s.stamp}));
    s.facts.evidence=rows(s).map(r=>({...r,project,id:"17"}));
    return s;
  }
  for(const project of ["shop","other"]) {
    const p=fixture(),a=supplier("api","main"),b=supplier("data","stable",project);
    linkPlans(a,b);
    linkPlans(p,a);
    for(const decision of [workAdmission({...p,progress:{}},stages[0]),outcome(p),outcome(a,a.facts.evidence)])
      if(project==="shop") sharedDelivery(decision); else status(decision,"READY");
    b.facts.evidence[0].id="18";
    status(outcome(p),"READY");
    status(outcome(a,a.facts.evidence),"READY");
  }
});

test("14. Статус объединяет связи одной работы, а публикация плана не заменяет внешнюю поставку",async()=>{
  const {externalBlocks}=await installedModule("kernel/decision/delivery");
  const p=fixture();
  const suppliers=["main","stable"].map(target=>{
    const s=fixture({settings:{delivery:{...direct,provider:"gitlab",target}}});
    s.stamp.id="api-"+target;
    s.waits=ready(buildWaits({...s.effective.graph,...s.stamp}));
    s.facts.evidence=rows(s,"S-01").map(row=>({...row,id:"17"}));
    return s;
  });
  const links=suppliers.map(s=>{
    linkPlans(p,s);
    return p.waits.edges.find(e=>e.source==="registry");
  });
  const bind=()=>{
    p.facts.suppliers=suppliers;
    p.waits=ready(buildWaits({...p.effective.graph,...p.stamp,
      workspacePlans:suppliers.map(s=>({...s.effective.graph,...s.stamp}))},links));
  };
  bind();
  sharedDelivery(workAdmission({...p,progress:{}},stages[0]));
  sharedDelivery(outcome(p));
  assert.deepEqual([...externalBlocks(p).keys()],["S-01"]);
  links[1].from={...links[1].from,id:"S-02"};
  bind();
  assert.equal(externalBlocks(p).size,0);
  status(workAdmission({...p,progress:{}},stages[0]),"READY");
  const joint={...stage("S-03"),dependsOn:stages.map(({id})=>({id,condition:"done"}))};
  const q=fixture({units:[...stages,joint,stage("S-04")]});
  q.facts.suppliers=suppliers;
  q.waits=ready(buildWaits({...q.effective.graph,...q.stamp,
    workspacePlans:suppliers.map(s=>({...s.effective.graph,...s.stamp}))},links));
  const next=()=>workAdmission({...q,progress:{...q.progress,"S-03":"pending"}},joint);
  const recorded=structuredClone(q.progress);
  const valid=()=>{
    const blocked=externalBlocks(q);
    return Object.keys(q.progress).filter(id=>!blocked.has(id));
  };
  suppliers[0].facts.evidence[0].id="18";
  assert.deepEqual(valid(),Object.keys(recorded));
  status(next(),"READY");
  suppliers[0].facts.evidence[0].id="17";
  sharedDelivery(next());
  sharedDelivery(outcome(q));
  assert.deepEqual(valid(),["S-01","S-02","S-04"]);
  assert.deepEqual(q.progress,recorded);
  suppliers[0].facts.evidence[0].id="18";
  assert.deepEqual(valid(),Object.keys(recorded));
  status(next(),"READY");
  status(outcome(q),"READY");
  p.planPublication={source:"gitlab",server:"git.example.invalid",id:"17",target:"main"};
  sharedDelivery(workAdmission({...p,progress:{}},stages[1]));
  sharedDelivery(outcome(p));
  p.planPublication.server="another.example.invalid";
  suppliers[0].planPublication={source:"gitlab",server:"git.example.invalid",id:"21"};
  const decision=outcome(p);
  status(decision,"READY");
  assert.deepEqual(decision.basis.dependencies.find(d=>d.stamp.id==="api-main").planPublication,
    suppliers[0].planPublication);

  const local=deliveryPlan({...direct,provider:"gitlab"});
  linkPlans(local,suppliers[1],"delivered",stages[1]);
  local.facts.evidence=rows(local,"S-01").map(row=>({...row,id:"17"}));
  sharedDelivery(admission(local,local.facts.evidence));
  assert.deepEqual([...externalBlocks(local).keys()],["S-02"]);
  local.facts.evidence[0].id="19";
  assert.equal(externalBlocks(local).size,0);
});

test("13. Явная зависимость от необязательной задачи наследует условия этапа при закрытии",async()=>{
  const {externalBlocks}=await installedModule("kernel/decision/delivery");
  for(const condition of ["done","delivered"]) {
    const {p}=upstream(condition);
    const q=fixture({settings:{execution:{dependency:"done"}},units:[
      {...stage("G"),required:false},
      {kind:"task",parent:"G",id:"A",criterion:"A",required:false},
      {kind:"task",parent:"G",id:"other",criterion:"other",required:false},
      {...stage("B"),dependsOn:["A"]}]});
    linkPlans(q,p,condition,q.units[0],p.units[1]);
    q.facts.satisfies=()=>true;
    q.progress={A:"done",B:"done"};
    for(const revoked of [false,true,false]) {
      q.reviewSource=target=>independent(target,{revoked:revoked&&target.subject==="S-01"});
      const expected=revoked?"BLOCKED":"READY";
      status(workAdmission({...q,progress:{A:"done"}},q.units[3]),expected);
      assert.equal(externalBlocks(q).has("B"),revoked);
      status(evaluateOutcome(q,[],"complete",q.reviewSource),expected);
    }
  }
});

test("13. Обязательный результат снимает применимость предка через необязательный этап",async()=>{
  const {externalBlocks}=await installedModule("kernel/decision/delivery");
  const {reviewBlocks}=await installedModule("kernel/decision/independent");
  const {p}=upstream("done");
  const q=fixture({units:[stage("S"),{...stage("G"),parent:"S",required:false},
    {kind:"task",parent:"G",id:"T",criterion:"T"},
    {kind:"task",parent:"G",id:"other",criterion:"other",required:false},stage("E")]});
  q.facts.satisfies=()=>true;
  for(const item of [q.units[3],q.units[2]]) {
    linkPlans(q,p,"done",item,p.units[1]);
    for(const revoked of [false,true,false]) {
      q.reviewSource=target=>independent(target,{revoked:revoked&&target.subject==="S-01"});
      const blocked=reviewBlocks(q,[],externalBlocks(q));
      assert.equal(blocked.has(item.id),revoked);
      assert.equal(blocked.has("S"),revoked && item.id==="T");
      assert.equal(blocked.has("E"),false);
      status(evaluateOutcome(q,[],"complete",q.reviewSource),blocked.has("S")?"BLOCKED":"READY");
    }
  }
});

test("C3. После пересмотра поставщика delivered требует новое основание на каждой цели",()=>{
  const consumer=fixture();
  const supplier=deliveryPlan({...stable,provider:"gitlab"});
  supplier.stamp.id="api";
  function bind() {
    supplier.waits=ready(buildWaits({...supplier.effective.graph,...supplier.stamp}));
    linkPlans(consumer,supplier);
  }
  const check=expected=>{
    status(workAdmission({...consumer,progress:{}},consumer.units[0]),expected);
    status(outcome(consumer),expected);
  };
  bind();
  const previous=rows(supplier,"S-01");
  supplier.facts.evidence=previous;
  check("READY");
  supplier.stamp={...supplier.stamp,revision:supplier.stamp.revision+1};
  bind();
  const current=rows(supplier,"S-01");
  assert.deepEqual(current.map(r=>r.target),[feature,"stable"]);
  for(const [i,row] of current.entries()) {
    assert.notEqual(row.basis,previous[i].basis);
    for(const invalid of [previous[i],{...row,revoked:true}]) {
      supplier.facts.evidence=current.with(i,invalid);
      check("BLOCKED");
    }
    supplier.facts.evidence=current.filter(r=>r!==row);
    check("UNKNOWN");
  }
  supplier.facts.evidence=current;
  check("READY");
});
