import {readFileSync,readdirSync} from "node:fs";
import {join} from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import {ready,call} from "../helpers/core-public.mjs";
import {localResultCase,manualReport} from "../helpers/core-local-result.mjs";
import {installedModule} from "../helpers/openspec.mjs";

test("Ручной отчёт принадлежит последнему запуску",async t=>{
  const {original,open,state,stamp:expected,actor,runner,id,git}=await localResultCase(t);
  const {latestResultRun,latestVerification}=await installedModule("kernel/events");
  const {readResultRun}=await installedModule("application/core-result-run");
  const localResult={authors:()=>({authors:["alice"],authorsComplete:true}),review:()=>undefined};
  const action="verify",request={id,action,expected};
  const events=async()=>ready(await state.inspect(expected)).value.events;
  const api=open({localResult});
  const first=await call(api,request);
  const preview2=ready(await api.preview(request));
  const command={...request,digest:preview2.digest,operationId:preview2.operationId};
  const second=ready(await api.apply(command));
  assert.deepEqual(await api.apply(command),second);
  const history=await events();
  assert.equal(latestVerification(history,expected),null);
  const latest=(run,stamp=expected)=>latestResultRun(history,stamp,"Base",run.operationId);
  assert.notEqual(latest(first).status,"READY");
  assert.equal(ready(latest(second)).value.operationId,second.operationId);
  assert.equal(ready(latest(second,{...expected,stateVersion:expected.stateVersion+1})).value.operationId,second.operationId);
  const inspect=async(run,extra={})=>{
    const {bind}=await installedModule("application/core");
    const {withWork}=await installedModule("application/core-read");
    const config={root:fixtureRoot,actor,localResult:{...localResult,runId:run.operationId},
      runners:{"CHECK-Base":runner(actor)},archiveFacts:{required:true},...extra};
    const options=ready(await bind(config,request,"read",()=>state)).value;
    return withWork(options,request,"verify",work=>readResultRun(options,work,"Base"));
  };
  const fixtureRoot=git("rev-parse","--show-toplevel");
  ready(await inspect(second));
  assert.notEqual((await inspect(second,{actor:{...actor,id:"eve"}})).status,"READY");
  const focused={...request,mode:"focused",focus:"Base"};
  const focus=ready(await api.preview(focused));
  const short=await api.apply({...focused,digest:focus.digest,operationId:focus.operationId});
  assert.equal(short.reasons[0].code,"FINAL_REQUIRED");
  ready(await inspect(second));
  const move=()=>git("-c","user.name=Test","-c","user.email=test@example.invalid","commit","-qm","Empty","--allow-empty");
  const preview=ready(await api.preview(request));
  move();
  assert.equal((await api.apply(command)).reasons[0].code,"STALE_PREVIEW");
  assert.notEqual((await inspect(second)).status,"READY");
  assert.notEqual((await api.apply({...request,digest:preview.digest,operationId:preview.operationId})).status,"READY");
  const runWith=async (run,extra={})=>{
    const client=open({localResult,runners:{"CHECK-Base":{...runner(actor),run,...extra}}});
    const {digest,operationId}=ready(await client.preview(request));
    return client.apply({...request,digest,operationId});
  };
  const changed=await runWith(()=>{move();return manualReport(actor.id);});
  assert.equal(changed.inputsChanged,true);
  assert.notEqual((await inspect(changed)).status,"READY");
  const valid=await call(api,request);
  let release,started;
  const waiting=new Promise(resolve=>{started=resolve;});
  const active=runWith(()=>new Promise(resolve=>{release=resolve;started();}));
  await waiting;
  const checking=await events();
  assert.notEqual(latestResultRun(checking,expected,"Base",valid.operationId).status,"READY");
  const pending=checking.at(-1);
  assert.notEqual((await inspect(pending)).status,"READY");
  release({...manualReport(actor.id),passed:false,failed:1});
  const failed=await active;
  assert.notEqual((await inspect(failed)).status,"READY");
  assert.notEqual((await inspect(valid)).status,"READY");
  const partial=await runWith(()=>manualReport(actor.id,["read"]));
  assert.notEqual((await inspect(partial)).status,"READY");
  assert.notEqual((await inspect(await runWith(()=>manualReport("eve")))).status,"READY");
  assert.notEqual((await inspect(await runWith(()=>({...manualReport(actor.id),selected:3,skipped:1})))).status,"READY");
  const alias=await runWith(()=>manualReport("eve"),{source:"test"});
  assert.notEqual((await inspect(alias,{runners:{"CHECK-Base":{...runner(actor),source:"test"}}})).status,"READY");
  assert.notEqual((await inspect(await runWith(()=>({...manualReport(actor.id),selected:0,executed:0})))).status,"READY");
  const recent=await call(api,request);
  await call(open(),request);
  assert.notEqual((await inspect(recent)).status,"READY");
  const {inspectRebindHistory}=await installedModule("kernel/revisions");
  const dir=join(original,".git"),ledger=readdirSync(dir).find(p=>/^planstage-core-[0-9a-f]{64}$/.test(p));
  const envelope=JSON.parse(readFileSync(join(dir,ledger,"project.json")));
  const {project,store,policyHash}=envelope.state;
  const coordination={registry:"local",exclusivity:"task"};
  const audit=()=>inspectRebindHistory(envelope,{project,store,policyHash,coordination},Date.now());
  ready(audit());
  const {digest}=await installedModule("kernel/hash");
  envelope.state.changes[id].events.find(e=>e.resultRun).resultRun.binding="0".repeat(64);
  envelope.checksum=digest(envelope.state);
  assert.notEqual(audit().status,"READY");
});

test("Пробелы Other допустимы, fresh требует текущую версию даже после begin",async t=>{
  const checks=[{id:"OTHER",type:"manual",unit:"Other",scenarios:["pass"]},
    {id:"EXTRA",type:"manual",unit:"Base",required:false,scenarios:["audit"]}];
  const {open,state,stamp:expected,actor,runner,id,root}=await localResultCase(t,{checks});
  const localResult={authors:()=>({authors:["alice"],authorsComplete:true}),review:()=>undefined};
  const runners={"CHECK-Base":{...runner(actor),fresh:true}};
  const api=open({localResult,runners});
  const request={id,action:"verify",expected};
  const {digest,operationId}=ready(await api.preview(request));
  const run=await api.apply({...request,digest,operationId});
  assert.equal(run.status,"UNKNOWN");
  assert.equal(run.coverage.checks["CHECK-Base"],true);
  localResult.runId=operationId;
  const {bind}=await installedModule("application/core");
  const {withWork}=await installedModule("application/core-read");
  const {readResultRun}=await installedModule("application/core-result-run");
  const options=ready(await bind({root,actor,runners,localResult,archiveFacts:{required:true}},request,"read",()=>state)).value;
  const inspect=expected=>withWork(options,{...request,expected},"verify",work=>readResultRun(options,work,"Base"));
  ready(await inspect(expected));
  await call(api,{action:"claim",id,unit:"Other",expected});
  const {stamp}=await call(api,{action:"begin",id,unit:"Other",expected});
  assert.notEqual((await inspect(stamp)).status,"READY");
});

async function inspectBase({root,actor,state,id},expected,runners,localResult,runId,evidence=[]) {
  const {bind}=await installedModule("application/core");
  const {withWork}=await installedModule("application/core-read");
  const {readResultRun}=await installedModule("application/core-result-run");
  const request={id,action:"verify",expected};
  const config={root,actor,runners,localResult:{...localResult,runId},evidence,archiveFacts:{required:true}};
  const options=ready(await bind(config,request,"read",()=>state)).value;
  return withWork(options,request,"verify",work=>readResultRun(options,work,"Base"));
}

test("Для повторной приёмки Base все платформы должны быть проверены в одном запуске",async t=>{
  const fixture=await localResultCase(t);
  const {open,actor,runner,id,stamp:expected}=fixture;
  const localResult={authors:()=>({authors:["alice"],authorsComplete:true}),review:()=>undefined};
  const targets=["A","B"].map(platform=>({environment:"local",platform}));
  const runnersFor=platform=>({"CHECK-Base":{...runner(actor),targets,run:()=>{
    const report=manualReport(actor.id);
    return {...report,cases:report.cases.map(row=>({...row,platform}))};
  }}});
  const request={id,action:"verify",expected};
  const first=open({localResult,runners:runnersFor("A")});
  const {digest,operationId}=ready(await first.preview(request));
  const partial=await first.apply({...request,digest,operationId});
  assert.equal(partial.status,"UNKNOWN");
  const runners=runnersFor("B");
  const second=await call(open({localResult,runners},partial.observations),request);
  assert.equal(second.coverage.checks["CHECK-Base"],true);
  const result=await inspectBase(fixture,expected,runners,localResult,second.operationId,partial.observations);
  assert.notEqual(result.status,"READY");
});

test("Отрицательный итоговый verify обычного клиента после begin Other отменяет допуск Base",async t=>{
  const fixture=await localResultCase(t);
  const {open,actor,runner,id,stamp:expected}=fixture;
  const localResult={authors:()=>({authors:["alice"],authorsComplete:true}),review:()=>undefined};
  const runners={"CHECK-Base":runner(actor)};
  const api=open({localResult,runners});
  const run=await call(api,{id,action:"verify",expected});
  await call(api,{id,action:"claim",unit:"Other",expected});
  const {stamp}=await call(api,{id,action:"begin",unit:"Other",expected});
  assert.equal(stamp.stateVersion,expected.stateVersion+1);
  const inspect=()=>inspectBase(fixture,stamp,runners,localResult,run.operationId);
  ready(await inspect());
  const ordinary=open({runners:{"CHECK-Base":{...runner(actor),run:()=>({...manualReport(actor.id),passed:false,failed:1})}}});
  const request={id,action:"verify",expected:stamp};
  const {digest,operationId}=ready(await ordinary.preview(request));
  const failed=await ordinary.apply({...request,digest,operationId});
  assert.equal(failed.status,"BLOCKED");
  assert.equal(failed.coverage.checks["CHECK-Base"],false);
  assert.notEqual((await inspect()).status,"READY");
});
