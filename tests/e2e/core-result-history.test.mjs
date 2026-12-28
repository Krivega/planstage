import test from "node:test";
import assert from "node:assert/strict";
import fs,{readFileSync} from "node:fs";
import {syncBuiltinESMExports} from "node:module";
import {join} from "node:path";
import {localResultCase} from "../helpers/core-local-result.mjs";
import {installedModule} from "../helpers/openspec.mjs";
import {ready} from "../helpers/core-public.mjs";

test("Подтверждения и снимки одного результата читаются из одной версии журнала",async t=>{
  const {root,events,state,plan,finish}=await localResultCase(t,{revisions:2});
  const {readResultHistory}=await installedModule("kernel/decision/result-history");
  const {localRevisionSource}=await installedModule("kernel/store");
  const {digest}=await installedModule("kernel/hash");
  const {file}=localRevisionSource(root,plan.stamp);
  const read=()=>readResultHistory(state,{events,plan},"Base");
  const original=fs.readFileSync;
  let reads=0;
  const spy=t.mock.method(fs,"readFileSync",(path,...args)=>{
    if(path===file) reads++;
    return original(path,...args);
  });
  syncBuiltinESMExports();
  try {
    const proof=ready(await read()).value;
    assert.equal(proof.finish.digest,finish.digest);
    assert.equal(proof.revisions.length,2);
    assert.equal(reads,1);
  } finally {spy.mock.restore();syncBuiltinESMExports();}

  // На следующем запросе проверяем саму операцию даже при верной сумме журнала.
  const journal=JSON.parse(readFileSync(file,"utf8")).state;
  const row=Object.values(journal.plan).find(r=>r.request.operationId===finish.operationId);
  row.fingerprint=digest("invalid");
  fs.writeFileSync(file,JSON.stringify({state:journal,checksum:digest(journal)}));
  const result=await read();
  assert.equal(result.status,"UNKNOWN");
  assert.equal(result.reasons[0].code,"RESULT_HISTORY_UNKNOWN");
});

test("Цепочка пересмотров сохраняет один результат",async t=>{
  const {root,id,path,api,events,state,plan,finish}=await localResultCase(t,{revisions:2});
  assert.match(readFileSync(join(root,path,"tasks.md"),"utf8"),/\[x\] 1\.1 Base/);
  const next=await api.read({id,action:"next",unit:"Consumer"});
  assert.equal(next.reasons[0].code,"PROGRESS_UNKNOWN");
  const {readResultHistory,resultHistory}=await installedModule("kernel/decision/result-history");
  const {digest}=await installedModule("kernel/hash");
  const proof=ready(await readResultHistory(state,{events,plan},"Base"));
  assert.equal(proof.value.finish.digest,finish.digest);
  assert.equal(proof.value.revisions.length,2);

  const snapshots=new Map();
  for(const event of events.filter(e=>["activate","revise"].includes(e.type)))
    snapshots.set(event.snapshot.sha256,ready(await state.snapshot(event.snapshot)).value);
  const read=({events,plan,snapshots})=>resultHistory(events,plan.stamp,"Base",plan.tasks,snapshots);
  const source={events,plan,snapshots};
  ready(read(source));
  const cases={
    "исчезло завершение":row=>row.events.splice(row.events.findIndex(e=>e.type==="finish"),1),
    "исчезло начало":row=>row.events.splice(row.events.findIndex(e=>e.type==="begin"),1),
    "попытка не подтверждена":row=>row.events.find(e=>e.type==="finish").resolvedAttempts=[],
    "последнее завершение непроверяемо":row=>row.events.push({...finish,begin:"other"}),
    "разрыв цепочки":row=>row.events.splice(row.events.findIndex(e=>e.type==="revise"),1),
    "смена поколения":row=>row.plan.stamp.generation++,
    "смена политики":row=>row.plan.stamp.policyRevision++,
    "смена замысла":row=>row.plan.stamp.intent=finish.expected.intent,
    "снята отметка":row=>row.plan.tasks[0].done=false,
    "другая строка":row=>row.plan.tasks[0].line++,
    "нет исходного снимка":row=>row.snapshots.delete(row.events.find(e=>e.type==="activate").snapshot.sha256),
    "искажён снимок":row=>row.snapshots.get(row.events.at(-1).snapshot.sha256).choice.policy="other"
  };
  for(const [name,mutate] of Object.entries(cases)) {
    const row=structuredClone(source);
    mutate(row);
    for(const event of row.events) {
      const {digest:old,...body}=event;
      event.digest=digest(body);
    }
    const result=read(row);
    assert.equal(result.status,"UNKNOWN",name);
    assert.equal(result.reasons[0].code,"RESULT_HISTORY_UNKNOWN",name);
  }

  // Даже согласованное изменение события и снимка не сохраняет результат при сбросе.
  for(const mutate of [
    c=>c.invalidated.units.push("Base"),
    c=>c.invalidated.checks.push("CHECK-Base"),
    c=>c.invalidated.delivery.push("Base"),
    c=>c.history.push({from:"Base",to:"Other"}),
    c=>c.history.push({from:"Other",to:"Base"}),
    c=>c.effective.graph.units[0].criterion="Changed",
    c=>c.effective.obligations.checks[0].scenarios=["different"],
    c=>c.tasks[0].done=false,
    c=>c.proof.schemaHash=digest("different"),
    c=>c.policy=digest("different")
  ]) {
    const row=structuredClone(source),event=row.events.at(-1);
    const saved=row.snapshots.get(event.snapshot.sha256);
    mutate(saved.choice);
    const sha256=digest(saved);
    row.snapshots.set(sha256,saved);
    const {digest:old,...body}=event;
    Object.assign(body,{snapshot:{ref:"sha256:"+sha256,sha256},history:saved.choice.history,invalidated:saved.choice.invalidated});
    row.events[row.events.length-1]={...body,digest:digest(body)};
    assert.equal(read(row).status,"UNKNOWN",String(mutate));
  }
  const altered=structuredClone(events);
  const last=altered.at(-1);
  last.operationId="unrecorded";
  const {digest:old,...body}=last;
  last.digest=digest(body);
  assert.equal((await readResultHistory(state,{events:altered,plan},"Base")).status,"UNKNOWN");
});

test("Одновременные просмотры finish сохраняют историю после соседней записи и сверки",async t=>{
  const {activeFinish,start}=await import("../helpers/core-finish.mjs");
  const {prepareFinish,applyFinish}=await installedModule("application/core-actions");
  const {readResultHistory}=await installedModule("kernel/decision/result-history");
  const {readTracking}=await installedModule("application/core-root");
  const {bindTasks}=await installedModule("kernel/document");
  const units=["Base","Other"].map(id=>({id,kind:"stage",criterion:"Works",paths:["src/"+id]}));
  const {state,stamp,client,root}=await activeFinish(t,{units,rows:units,
    settings:{delivery:{strategy:"stage",provider:"gitlab",server:"git.example.invalid",target:"main"}}});
  const a=client("a"),b=client("b");
  const expected=await start(b,await start(a,stamp,"Base"),"Other");
  const [base,other]=await Promise.all([prepareFinish(a,{expected,unit:"Base"}),prepareFinish(b,{expected,unit:"Other"})]);

  // Журнал прежних клиентов сохраняет сведения о сверке отдельно от намерения.
  b.state={...state,commit:(request,events,proof,verify)=>state.commit(request,events,
    {...proof,reconciledBy:{actor:"bob",session:"c",workspace:"c"},reconciledReviews:[]},verify)};
  ready(await applyFinish(b,ready(other).value));
  const done=ready(await applyFinish(a,ready(base).value)).value;
  const {events,status}=ready(await state.inspect(done.stamp)).value;
  const [first,second]=events.filter(e=>e.type==="finish");
  assert.equal(first.reconciledBy.actor,"bob");
  assert.equal(second.expected.stateVersion,expected.stateVersion+1);
  const latest=events.find(e=>e.type==="activate");
  const tracked=ready(await readTracking({root},{id:stamp.id,action:"status"},{graphSha256:latest.graphHash})).value;
  const tasks=ready(bindTasks(tracked.tasks,{units})).value;
  const plan={stamp:done.stamp,status,tasks};
  for(const event of [second,first]) await t.test(event.unit,async()=>{
    const result=ready(await readResultHistory(state,{events,plan},event.unit));
    assert.equal(result.value.finish.digest,event.digest);
  });
  const missing=events.filter(e=>e!==first);
  assert.equal((await readResultHistory(state,{events:missing,plan},"Base")).status,"UNKNOWN");
  const altered=structuredClone(events);
  const {digest}=await installedModule("kernel/hash");
  const wrong=altered.find(e=>e.operationId===first.operationId);
  wrong.reconciledBy.actor="different";
  const {digest:previous,...contents}=wrong;
  wrong.digest=digest(contents);
  assert.equal((await readResultHistory(state,{events:altered,plan},"Other")).status,"UNKNOWN");
});
