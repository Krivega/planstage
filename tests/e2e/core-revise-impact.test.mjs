import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {catalog,call,ready} from "../helpers/core-public.mjs";
import {installedModule} from "../helpers/openspec.mjs";

const {reviewRevision}=await installedModule("kernel/decision/review");
const {revisionHistory}=await installedModule("kernel/lifecycle");
const {digest}=await installedModule("kernel/hash");
const {materialBasis}=await installedModule("application/core-change-files");

const stage=(id,dependsOn=[])=>({id,kind:"stage",criterion:"Works",paths:["src/"+id],dependsOn});
const units=[stage("Base"),stage("Stock",["Base"]),stage("Order",["Stock"]),stage("Other")];
const tasks="## 1. Catalog\n"+units.map(({id},index)=>"- [ ] 1."+(index+1)+" "+id+" Implement API\n").join("");
const rule=name=>"### Requirement: "+name+"\nThe system SHALL display the count.\n\n"+
  "#### Scenario: list\n- **WHEN** requested\n- **THEN** display the count\n";
const spec="## Purpose\n\nExpose accurate inventory counts and search results in the store catalog.\n\n## ADDED Requirements\n\n"+rule("Count")+"\n"+rule("Search");
const verification="# Tests\n\n## CHECK-2 · Stock · Условия допуска\n\n### Steps\nCheck count.\n\n"+
  "## CHECK-20 · Other · Search\n\nCheck search.\n";
const report=target=>({...target,verified:true,revoked:false,authorsComplete:true,authors:["alice"],
  reviewer:{kind:"chat",id:"other"},remarks:[]});

async function active(t,graph) {
  const {root,path,put,request,open,id}=await catalog(t);
  const write=(file,text)=>put(path+file,text);
  const read=file=>readFileSync(join(root,path,file),"utf8");
  write("tasks.md",tasks);
  const finishFacts={criteria:Object.fromEntries(units.map(u=>[u.id,true]))};
  const client=(reviewSource=report)=>open({finishFacts,reviewSource});
  const api=client();
  if(graph) {
    write(".openspec.yaml","schema: spec-driven\n");
    write("proposal.md",read("proposal.md")+"\n## Capabilities\n\n### New Capabilities\n- `inventory`: List inventory\n");
    write("specs/inventory/spec.md",spec);
    write("verification.md",verification);
    request.graph=graph;
  } else request.graph.units=units;
  const draft=await call(api,request);
  const {stamp}=await call(api,{action:"activate",id,expected:draft.stamp});
  return {api,id,stamp,write,read,client};
}

test("Пересмотр критерия, путей, раздела CHECK и сценария сохраняет завершения соседей при полном ревью",async t=>{
  const graph={units,preparation:{areas:[{area:"inventory"}]},settings:{review:{plan:{required:true}}},
    checks:[{id:"CHECK-2",type:"contract",unit:"Stock"},{id:"CHECK-20",type:"contract",unit:"Other"}],
    requirements:[["Count","Stock","CHECK-2"],["Search","Other","CHECK-20"]].map(([name,unit,check])=>({
      id:name,area:"inventory",rule:name.toLowerCase(),name,operation:"ADDED",units:[unit],checks:[check]}))};
  const {api,id,stamp,write,read,client}=await active(t,graph);
  const {stamp:expected}=await call(api,{id,action:"finish",unit:"Base",expected:stamp});
  const before=read("tasks.md");
  const prior=ready(await api.read({id,action:"status"}));
  write("specs/inventory/spec.md",spec.replace("THEN** display","THEN** also display"));
  write("verification.md",verification.replace("Check count","Check exact count"));
  const updated=units.map(u=>u.id==="Stock"?{...u,criterion:"Exact count",paths:["src/stock/count"]}:u);
  const input={id,action:"revise",expected,graph:{units:updated}};
  const p=ready(await api.preview(input));
  assert.deepEqual(p.invalidated.units,["Stock","Order"]);
  assert.deepEqual(p.invalidated.checks,["CHECK-2"]);
  assert.equal(p.scope.mode,"full");
  assert.ok(p.invalidated.reviews.includes("stage:Base"));
  assert.ok(p.invalidated.reviews.includes("stage:Other"));
  assert.ok(!p.scope.reasons.includes("IMPACT_UNKNOWN"));
  const command={...input,operationId:p.operationId,digest:p.digest};
  write("verification.md",verification);
  assert.ok((await api.apply(command)).reasons.some(r=>r.code==="STALE_PROPOSAL"));
  write("verification.md",verification.replace("Check count","Check exact count"));
  const stale=await client(()=>report(prior.scope.planReview)).apply(command);
  assert.ok(stale.reasons.some(r=>r.code==="REVIEW_STALE"));
  ready(await api.apply(command));
  assert.equal(read("tasks.md"),before);
  const status=ready(await client().read({id,action:"status"}));
  assert.equal(status.progress.Base,"done");
  assert.deepEqual(ready(await client().read({id,action:"compare"})).invalidated,p.invalidated);
});

test("После пересмотра ручная отметка не заменяет событие finish и не стирается",async t=>{
  const {api,id,stamp,read,write,client}=await active(t);
  let expected=stamp;
  for(const unit of ["Base","Stock","Order","Other"])
    expected=(await call(api,{id,action:"finish",unit,expected})).stamp;
  const before=read("tasks.md");
  const graph={units:units.map(u=>u.id==="Stock"?{...u,criterion:"Updated"}:u)};
  const input={id,action:"revise",expected,graph};
  const p=ready(await api.preview(input));
  assert.deepEqual(p.invalidated.units,["Stock","Order"]);
  const {stamp:next}=ready(await api.apply({...input,operationId:p.operationId,digest:p.digest}));
  assert.equal(read("tasks.md"),before);
  assert.deepEqual({...ready(await client().read({id,action:"status"})).progress},{Base:"done",Other:"done"});
  const blocked=await client().preview({id,action:"begin",unit:"Stock",expected:next});
  assert.ok(blocked.reasons.some(r=>r.code==="PROGRESS_UNKNOWN"),JSON.stringify(blocked.reasons));
  write("tasks.md",tasks.replace("[ ] 1.1","[x] 1.1"));
  const unsynced=await client().preview({id,action:"finish",unit:"Stock",expected:next});
  assert.ok(unsynced.reasons.some(r=>r.code==="PROGRESS_CHANGED"),JSON.stringify(unsynced.reasons));
  write("tasks.md",tasks.replace("[ ] 1.1","[x] 1.1").replace("[ ] 1.4","[x] 1.4"));
  ready(await client().preview({id,action:"begin",unit:"Stock",expected:next}));
});

function model(patch={},documents={}) {
  const graph={units,...patch};
  const files=Object.fromEntries(Object.entries(documents).map(([k,v])=>[k,Buffer.from(v)]));
  const tasks=graph.units.filter(u=>!graph.units.some(v=>v.parent===u.id)).map(u=>({unitId:u.id}));
  const intent=digest([graph,documents]);
  const stamp={project:"store",store:"main",id:"catalog",generation:1,revision:1,intent};
  return {files,plan:{id:stamp.id,graph,effective:{graph,obligations:{checks:graph.checks??[]}},
    stamp,status:"active",intent,action:"revise",mapping:{},tasks,materials:materialBasis(files,[])}};
}

function impact(before,after,mapping={}) {
  const a=before.plan,b={...after.plan,mapping};
  const scope=ready(reviewRevision(a,b,a.stamp,undefined,{before:before.files,after:after.files})).value;
  const {invalidated}=ready(revisionHistory(a,b,scope)).value;
  return {...invalidated,reasons:scope.reasons};
}

const all=units.map(u=>u.id);
test("Общие правила, неизвестная область и неоднозначный CHECK требуют сброса всего плана",()=>{
  const graph={checks:[{id:"CHECK-2",unit:"Stock"},{id:"CHECK-20",unit:"Other"}]};
  const plan=text=>model(graph,{"verification.md":text});
  const a=plan(verification);
  for(const text of [
    verification.replace("# Tests","# Global"),
    verification.replace("Stock ·","Other ·"),
    verification.replace("CHECK-2 ·","CHECK-2-extra ·"),
    verification+"\n## CHECK-2 · Stock\nDuplicate\n",
    verification+"\n## Общие условия\nOther changes\n"
  ]) {
    const actual=impact(a,plan(text));
    assert.deepEqual(actual.units,all);
    assert.ok(actual.reasons.includes("IMPACT_UNKNOWN"));
  }
  const policy=impact(model(),model({settings:{checks:{policy:"strict"}}}));
  assert.deepEqual(policy.units,all);
  assert.ok(policy.reasons.includes("COMMON_TERMS"));
  const global=impact(model(),model({checks:[{id:"global",type:"lint"}]}));
  assert.deepEqual(global.units,all);
  assert.ok(global.reasons.includes("IMPACT_UNKNOWN"));
});

test("Разметка Markdown учитывает границы требования, точный ID и заголовки внутри примеров",()=>{
  const graph={checks:[{id:"CHECK-2",unit:"Stock"},{id:"CHECK-20",unit:"Other"}],
    requirements:[{id:"A",operation:"ADDED",area:"inventory",name:"Count",units:["Stock"],checks:["CHECK-2"]},
      {id:"B",operation:"ADDED",area:"inventory",name:"Search",units:["Other"],checks:["CHECK-20"]}]};
  const plan=(text=verification,content=spec)=>model(graph,{"verification.md":text,"specs/inventory/spec.md":content});
  const code=verification+"\n```md\n## CHECK-2 · Stock\nTest\n```\n";
  assert.deepEqual(impact(plan(code),plan(code.replace("Test\n","Demo\n"))).units,["Other"]);
  assert.deepEqual(impact(plan(),plan(verification.replace("Check count","Recheck"))).units,["Stock","Order"]);
  assert.deepEqual(impact(plan(),plan(verification,spec.replace("WHEN** requested","WHEN** changed"))).units,["Stock","Order"]);
  assert.deepEqual(impact(plan(),plan(verification,spec.replace("Expose","Observe"))).units,all);
  const duplicate=spec+rule("Search");
  assert.deepEqual(impact(plan(verification,duplicate),plan(verification,duplicate.replace("display","show"))).units,all);
});

test("Старые и новые привязки CHECK, требования и mapping влияют только на потребителей",()=>{
  const bound=unit=>model({checks:[{id:"C",unit}]});
  assert.deepEqual(impact(bound("Stock"),bound("Other")).units.sort(),["Order","Other","Stock"]);
  const requirement=id=>model({checks:[{id:"C"}],requirements:[{id:"R",units:[id],checks:["C"]}]});
  assert.deepEqual(impact(requirement("Stock"),requirement("Other")).units.sort(),["Order","Other","Stock"]);
  const current=model(),after=model({units:units.map(u=>u.id==="Stock"?{...u,id:"Items"}:
    u.id==="Order"?{...u,dependsOn:["Items"]}:u)});
  assert.deepEqual(impact(current,after,{Stock:["Items"]}).units.sort(),["Items","Order","Stock"]);
});

test("Изменение дочерней задачи затрагивает итог этапа и его потребителя, сохраняя соседнюю задачу",()=>{
  const tasks=["A","B"].map(id=>({id,kind:"task",parent:"Stock",criterion:"Works"}));
  const current=model({units:[...units,...tasks]});
  const after=model({units:[...units,{...tasks[0],criterion:"Updated"},tasks[1]]});
  assert.deepEqual(impact(current,after).units.sort(),["A","Order","Stock"]);
});

test("Снятое и новое влияние решения учитывается при выборе работ и частей поставки",()=>{
  const plan=id=>{
    const row=model({preparation:{decisions:[{id:"D",basis:[],affects:[{kind:"stage",id}]}]}});
    row.plan.parts=units.map(({id})=>({id,results:[id]}));
    return row;
  };
  const actual=impact(plan("Stock"),plan("Other"));
  assert.deepEqual(actual.units.sort(),["Order","Other","Stock"]);
  assert.deepEqual(actual.delivery,["Stock","Order","Other"]);
  assert.ok(actual.reviews.includes("stage:Base"));
});

test("Ожидание поставки учитывает всю группу и далее зависимых потребителей",async()=>{
  const {buildWaits}=await installedModule("kernel/decision/waits");
  const {deliveryParts}=await installedModule("kernel/decision/delivery");
  function grouped(criterion) {
    const settings={execution:{dependency:"done"},delivery:{strategy:"group",provider:"git",target:"main",
      groups:[["A","B"],["C"],["D"],["E"]]}};
    const row=model({units:[stage("A"),{...stage("B"),criterion},stage("C",[{id:"A",condition:"delivered"}]),
      stage("D",["C"]),stage("E")],settings});
    const snapshot={...row.plan.stamp,...row.plan.graph};
    row.plan.parts=ready(deliveryParts(snapshot)).value;
    row.plan.waits=ready(buildWaits(snapshot)).value;
    return row;
  }
  const actual=impact(grouped("One"),grouped("Two"));
  assert.deepEqual(actual.units,["B","C","D"]);
  assert.deepEqual(actual.delivery,["A+B","C","D"]);
});

test("Необязательная ветвь влияет на прямого потребителя, а итог этапа меняется только при обязательности",()=>{
  function optional(criterion,required=false) {
    const a={kind:"task",parent:"Stock",id:"A",criterion:"Always"};
    return model({units:[...units,a,{...a,id:"B",criterion,required},stage("Direct",["B"])]});
  }
  assert.deepEqual(impact(optional("One"),optional("Two")).units,["B","Direct"]);
  const before=optional("One",true),after=optional("Two");
  for(const actual of [impact(before,after),impact(after,before)])
    assert.deepEqual(actual.units.sort(),["B","Direct","Order","Stock"]);
});

test("Область влияния использует буквальное имя требования OpenSpec с разметкой Markdown",()=>{
  const text=spec.replace("Requirement: Count","Requirement: Count `SKU`");
  const graph={checks:[{id:"A",unit:"Stock"},{id:"B",unit:"Other"}],
    requirements:[{id:"A",operation:"ADDED",area:"inventory",name:"Count `SKU`",units:["Stock"],checks:["A"]},
      {id:"B",operation:"ADDED",area:"inventory",name:"Search",units:["Other"],checks:["B"]}]};
  const plan=body=>model(graph,{"specs/inventory/spec.md":body});
  assert.deepEqual(impact(plan(text),plan(text.replace("WHEN** requested","WHEN** changed"))).units,["Stock","Order"]);
  assert.deepEqual(impact(plan(text),plan(text.replace("Search\nThe system","Search\nThis system"))).units,["Other"]);
});

test("Одноимённый план другого проекта не добавляет зависимостей местным этапам",()=>{
  function foreign(criterion) {
    const row=model({units:[{...stage("A"),criterion},stage("C")]});
    const key={...row.plan.stamp,project:"other"};
    row.plan.waits={edges:[{from:{kind:"stage",key,id:"C"},to:{kind:"stage",key,id:"A"},condition:"done"}]};
    return row;
  }
  assert.deepEqual(impact(foreign("One"),foreign("Two")).units,["A"]);
  function changed(rule) {
    const row=foreign("Unchanged");
    row.plan.graph.requirements=[{id:"R",units:["A"],rule}];
    const {to}=row.plan.waits.edges[0];
    Object.assign(to,{kind:"requirement",id:"R"});
    return row;
  }
  assert.deepEqual(impact(changed("first"),changed("second")).units,["A"]);
});

test("Связи через требования раскрываются на обеих сторонах в пределах текущего плана",async()=>{
  const {buildWaits}=await installedModule("kernel/decision/waits");
  function linked(criterion,kind="requirement") {
    const row=model({units:[{...stage("A"),criterion},stage("C"),stage("Other")],
      requirements:[{id:"R",units:["A"]},{id:"Consumer",units:["C"]}]});
    const {plan}=row;
    const {stamp:key}=plan;
    // В ссылке только ключ плана. Замысел редакции в неё не входит.
    const {intent,revision,...binding}=key;
    const ref=id=>({key:binding,kind,id,revision});
    plan.links=[{type:"depends-on",condition:"done",source:"registry",from:ref("Consumer"),to:ref("R")}];
    const snapshot={...key,...plan.graph,contracts:plan.graph.requirements};
    plan.waits=ready(buildWaits(snapshot,plan.links)).value;
    return row;
  }
  assert.deepEqual(impact(linked("One"),linked("Two")).units,["A","C"]);
  const unknown=impact(linked("One","contract"),linked("Two","contract"));
  assert.ok(unknown.reasons.includes("IMPACT_UNKNOWN"));
  assert.deepEqual(unknown.units,["A","C","Other"]);
});
