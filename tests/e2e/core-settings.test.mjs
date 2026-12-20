import {clientRule} from "../helpers/core-clones.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {join} from "node:path";
import {mkdirSync,writeFileSync,readFileSync} from "node:fs";
import {installedModule,temporaryProject} from "../helpers/openspec.mjs";

const {resolveSettings,measureSize,closureSettings}=await installedModule("kernel/settings");
const {readProjectConfig,readStageGraph}=await installedModule("kernel/project");
const {initializeProjectConfig}=await installedModule("application/core-setup");
const {sha256}=await installedModule("kernel/hash");
const project={version:4,project:"shop"};
const ready=result=>{assert.equal(result.status,"READY",JSON.stringify(result.reasons)); return result.value};
const blocked=(result,code)=>{
  assert.equal(result.status,"BLOCKED");
  if(code) assert.equal(result.reasons[0].code,code);
};
const resolve=(defaults,settings)=>resolveSettings({...project,defaults},undefined,{settings});
const stage={strategy:"stage",target:"main",provider:"git"};
const hard=limit=>({mode:"hard",limit});
const rule={sources:["user"],required:true};
const check={id:"test",type:"unit"};

test("N06 N09 defaults are frozen in drafts, changes replace atomic rules and lists",()=>{
  const base=ready(resolve({},{}));
  const {execution,checks,delivery,acceptance}=base.settings;
  assert.deepEqual([base.type,execution.dependency,checks.policy,delivery.strategy,acceptance],
    ["feature","done","explicit","none",undefined]);
  const defaults={type:"bugfix",execution:{size:{task:hard(500)}},checks:{exactBuild:true},
    delivery:stage,
    complete:{enabled:true,require:["checks"]}};
  const draft=ready(resolve(defaults,{execution:{dependency:"delivered"},checks:{exactBuild:false},
    complete:{enabled:false,require:[]}}));
  assert.equal(draft.sources["settings.execution.size.task.limit"],"defaults");
  assert.equal(draft.sources["settings.execution.dependency"],"author");
  blocked(resolve({review:{plan:rule}},{}),"CORE_POLICY_MIGRATION_REQUIRED");
  assert.equal(draft.settings.execution.size.task.limit,500);
  assert.equal(draft.settings.checks.exactBuild,false);
  assert.deepEqual(draft.settings.complete.require,[]);
  assert.equal(draft.settings.complete.enabled,false);
  defaults.checks.policy="strict";
  const effective=ready(resolveSettings({...project,defaults},draft.graph,{}));
  assert.equal(effective.settings.checks.policy,"explicit");
  assert.equal(effective.type,"bugfix");
  assert.equal(ready(resolve(defaults,{})).settings.checks.policy,"strict");
  const reset=ready(resolve(defaults,{delivery:{strategy:"none"},execution:{size:{task:hard(0)}}}));
  assert.deepEqual(reset.settings.delivery,{strategy:"none"});
  assert.equal(reset.settings.acceptance,undefined);
  assert.equal(reset.settings.execution.size.task.limit,0);
});

test("N02 N08 project and client obligations are cumulative even with false, off or []",()=>{
  const constraints={allowedTypes:["feature"],execution:{size:{task:hard(500)}},
    checks:{rules:[{...check,ttl:10,resources:["cpu"]}]},complete:{require:["release","delivery"]}};
  const client={allowedTypes:["feature","bugfix"],execution:{size:{task:hard(600)}},
    complete:{require:["deployment"]}};
  const config={...project,constraints};
  const patch={settings:{execution:{size:{task:{mode:"off"}}},delivery:stage,
    complete:{enabled:false,require:[]}},
    checks:[{...check,ttl:0,required:false,resources:["net"]}]};
  const result=ready(resolveSettings(config,undefined,patch,client));
  assert.deepEqual(result.obligations.review,[]);
  assert.deepEqual(result.obligations.complete,["release","delivery","deployment"]);
  assert.deepEqual(result.obligations.acceptance,[]);
  const [merged]=result.obligations.checks;
  assert.equal(merged.required,true);
  assert.equal(merged.ttl,0);
  assert.deepEqual(merged.resources.sort(),["cpu","net"]);
  ready(measureSize(result,"task",500));
  blocked(measureSize(result,"task",501),"SIZE_LIMIT");
  assert.equal(measureSize(result,"task").status,"UNKNOWN");
  const strict=ready(resolveSettings(config,result.graph,{settings:{execution:{size:{task:hard(300)}}}}));
  blocked(measureSize(strict,"task",301));
  blocked(resolveSettings(project,result.graph,{}, {allowedTypes:["research"]}));
  blocked(resolveSettings(config,result.graph,{type:"bugfix"}));
  blocked(resolveSettings(config,result.graph,{checks:[{...check,type:"manual"}]}),"CHECK_CONFLICT");
  const conflict=resolveSettings(config,result.graph,{settings:{delivery:{strategy:"none"}}});
  blocked(conflict);
  assert.match(conflict.reasons[0].message,/constraints.complete.require.*settings.delivery.strategy/);
});

test("N21 N23 N24 route reset only in requests, direct and intermediate routes",()=>{
  const epic={epic:"feature/x",stageTarget:"feature/x",epicMerge:"mr",integrationRequired:true};
  const direct={...stage,targets:[{id:"stable",required:true}]};
  const delivery={...direct,...epic};
  const saved=ready(resolve({delivery},{delivery:{target:"main"}})).graph;
  assert.deepEqual(saved.settings.delivery,delivery);
  const reset={delivery:{epic:null}};
  assert.deepEqual(ready(resolve({delivery},reset)).settings.delivery,direct);
  const graph=ready(resolveSettings(project,saved,{settings:reset})).graph;
  assert.deepEqual(graph.settings.delivery,direct);
  assert.deepEqual(ready(resolveSettings(project,graph,{settings:{delivery:epic}})).settings.delivery,delivery);
  blocked(resolve(reset,{}));
  blocked(resolveSettings(project,{...saved,settings:reset},{}));
  for(const key of ["stageTarget","epicMerge","integrationRequired"])
    blocked(resolve({delivery},{delivery:{epic:null,[key]:epic[key]}}));
  blocked(resolve({delivery},{delivery:{targets:[{id:"refs/heads/main",required:true}]}}));
  blocked(resolve({delivery},{delivery:{integrationRequired:false}}));
  blocked(resolve({delivery},{delivery:{epicMerge:"none",integrationRequired:true}}));
  const {epicMerge,...missing}=delivery;
  blocked(resolve({delivery:{...missing,integrationRequired:false}},{}));
});

test("N02 N17 N26 closed project and graph fields, dependencies and duplicate IDs",()=>{
  const delta={id:"D",area:"catalog",operation:"ADDED",rule:"R",name:"Query",sync:"done"};
  for(const [result,path] of [
    [resolveSettings({...project,constraints:{allowedSchemas:[]}}),"project.constraints — неизвестное поле"],
    [resolveSettings({...project,sync:"done"}),"project — неизвестное поле"],
    [resolve({},{sync:"done"}),"request.settings — неизвестное поле"],
    [resolveSettings(project,undefined,{requirements:[delta]}),"request.requirements[0] — неизвестное поле"]]) {
    blocked(result,"INVALID_SETTINGS");
    assert.equal(result.reasons[0].message,path);
  }
  for(const extra of [{permissions:{}},{workflow:"x"},{sync:"done"},{allowedSchemas:[]},{constraints:{allowedSchemas:[]}},
    {defaults:{preset:"x"}},{defaults:{schema:"x"}},{defaults:{execution:{dependency:"merged"}}},
    {coordination:{mode:"off"}},{coordination:{registry:"local",limit:0}},{constraints:{execution:{size:{task:{mode:"off"}}}}}])
    blocked(resolveSettings({...project,...extra},undefined,{}));
  for(const settings of [{coordination:{}},{checks:{rules:[]}},{sync:"done"},{acceptance:{mode:"combined"}},
    {execution:{dependency:"merged"}},{delivery:{strategy:"plan"}},{complete:{require:["sync"]}}])
    blocked(resolve({},settings));
  const unit={id:"T",kind:"task",criterion:"test"};
  for(const patch of [{checks:[check,check]},{units:[unit,unit]},{units:[{...unit,dependsOn:[{id:"T",condition:"merged"}]}]},
    {requirements:[{id:"q",sync:true}]},{settings:null},{permissions:{}}]) blocked(resolveSettings(project,undefined,patch));
});

test("N33 explicit setup and strict YAML reads require trusted binding and confirmed bytes",async t=>{
  const {root,put,id}=temporaryProject(t);
  const path=join(root,".planstage/core.yaml");
  ready(await initializeProjectConfig(root,project));
  const raw=readFileSync(path,"utf8");
  const expected={project:"shop",root,store:root,id,fingerprint:"a".repeat(64),projectHash:sha256(raw)};
  ready(readProjectConfig(root,expected));
  blocked(readProjectConfig(root,{...expected,project:"other"}));
  blocked(readProjectConfig(root,{...expected,projectHash:"b".repeat(64)}));
  for(const content of ["version: 3\nproject: shop\n",raw+"project: shop\n",raw+"defaults: {workflow: old}\n"]){
    writeFileSync(path,content);
    blocked(readProjectConfig(root,{...expected,projectHash:sha256(content)}));
    const conflict=await initializeProjectConfig(root,project);
    blocked(conflict);
    assert.ok(conflict.reasons[0].message.includes(".planstage/core.yaml"));
    assert.equal(readFileSync(path,"utf8"),content);
  }
  writeFileSync(path,raw);
  const graph=ready(resolve({},{})).graph;
  for(const data of [{...graph,version:5},{...graph,workflow:"old"},graph]){
    const text=JSON.stringify(data);
    put("stages.yaml",text);
    const binding={...expected,changeDir:join(root,"openspec/changes",id)};
    const proof={...expected,graphHash:sha256(text)};
    const loaded=readStageGraph(binding,proof);
    if(data===graph) ready(loaded); else blocked(loaded);
    blocked(readStageGraph(binding,{...proof,project:"other"}));
    blocked(readStageGraph(binding,{...proof,id:"other"}));
    blocked(readStageGraph(binding,{...proof,fingerprint:"f".repeat(64)}));
  }
});

test("declarations load from guarded YAML, require checks, reject cycles, missing and duplicate definitions",t=>{
  const {root}=temporaryProject(t);
  const raw="version: 4\nproject: shop\ndeclarations: {checks: [checks/test.yaml], rules: [rules/all.yaml]}\n";
  for(const dir of ["checks","rules"]) mkdirSync(join(root,".planstage",dir),{recursive:true});
  writeFileSync(join(root,".planstage/core.yaml"),raw);
  writeFileSync(join(root,".planstage/checks/test.yaml"),"version: 1\nid: test\ntype: unit\n");
  const files=()=>Object.fromEntries([".planstage/checks/test.yaml",".planstage/rules/all.yaml"].map(file=>[file,sha256(readFileSync(join(root,file)))]));
  const load=()=>readProjectConfig(root,{root,store:root,project:"shop",projectHash:sha256(raw),files:files()});
  for(const name of ["all","missing","test"]){
    writeFileSync(join(root,".planstage/rules/all.yaml"),"version: 1\nid: all\nchecks: ["+name+"]\n");
    if(name==="test"){
      const config=ready(load());
      const proof={root,store:root,project:"shop",projectHash:sha256(raw),files:files()};
      writeFileSync(join(root,".planstage/checks/test.yaml"),"version: 1\nid: test\ntype: manual\n");
      blocked(readProjectConfig(root,proof),"DECLARATION_CHANGED");
      assert.equal(ready(resolveSettings(config,undefined,{checks:[{...check,required:false}]})).obligations.checks[0].required,true);
    }else blocked(load(),name==="all"?"DECLARATION_CYCLE":"DECLARATION_DEPENDENCY");
  }
  writeFileSync(join(root,".planstage/checks/test.yaml"),"version: 1\nid: test\ntype: unit\ntype: manual\n");
  blocked(load());
});

test("strict and explicit check policies, review groups, warning and custom limits",()=>{
  const settings={execution:{size:{task:{mode:"warn",limit:0},stage:{mode:"custom"}}}};
  const patch={checks:[{...check,scenarios:[{delta:"D",scenario:"reset"}],required:false}],settings};
  const initial=ready(resolveSettings({...project,coordination:{registry:"shared"}},undefined,patch));
  assert.deepEqual(initial.coordination,{registry:"shared",exclusivity:"task",leaseSeconds:1800});
  assert.equal(initial.obligations.checks[0].required,false);
  assert.deepEqual(ready(measureSize(initial,"task",1)).warnings,["SIZE_LIMIT"]);
  assert.deepEqual(ready(measureSize(initial,"task")).warnings,["SIZE_UNKNOWN"]);
  assert.equal(measureSize(initial,"stage").status,"UNKNOWN");
  blocked(measureSize(initial,"stage",0,false));
  const next=ready(resolveSettings(project,initial.graph,{settings:{checks:{policy:"strict"}}}));
  blocked(resolve({},{review:{groups:[]}}),"CORE_POLICY_MIGRATION_REQUIRED");
  assert.equal(next.obligations.checks[0].required,true);
  assert.deepEqual(next.obligations.checks[0].scenarios,patch.checks[0].scenarios);
});

test("setup preview is read-only and stale confirmations fail before creating files",async t=>{
  const {root}=temporaryProject(t);
  const {revision}=ready(await initializeProjectConfig(root,project,{dryRun:true}));
  blocked(await initializeProjectConfig(root,{...project,language:"ru"},{revision}));
  ready(await initializeProjectConfig(root,project,{revision}));
  const expected={root,store:root,project:"shop",projectHash:sha256(readFileSync(join(root,".planstage/core.yaml")))};
  blocked(readProjectConfig(root,{...expected,store:join(root,"openspec")}));
  assert.equal(readProjectConfig(root,{}).status,"UNKNOWN");
});

test("Прежние требования нельзя скрыть переопределением плана",()=>{
  for(const settings of [{acceptance:{mode:"none"}},{acceptance:{scope:"task"}},
    {review:{plan:{required:true,source:"user"}}},{delivery:{exactHead:true}}]){
    blocked(resolve(settings,{}),"CORE_POLICY_MIGRATION_REQUIRED");
    blocked(resolve({},settings),"CORE_POLICY_MIGRATION_REQUIRED");
  }
});

test("missing absence check preserves UNKNOWN and its reason",()=>{
  const requirement={id:"D-01",operation:"REMOVED",area:"api",name:"API",rule:"api",absenceCheck:"missing"};
  const result=resolveSettings(project,undefined,{requirements:[requirement]});
  assert.deepEqual(result,{status:"UNKNOWN",reasons:[{code:"COVERAGE_UNKNOWN",message:"COVERAGE_UNKNOWN"}]});
});

test("incompatible check definitions preserve BLOCKED and CHECK_CONFLICT",()=>{
  const config={...project,constraints:{checks:{rules:[check]}}};
  const result=resolveSettings(config,undefined,{checks:[{...check,type:"manual"}]});
  assert.deepEqual(result,{status:"BLOCKED",reasons:[{code:"CHECK_CONFLICT",message:"graph.checks[0] / project.constraints.checks.rules[0]"}]});
});

test("N06 N10 общий отпечаток включает обязательные правила и привязку, исключает язык и defaults",async()=>{
  const {policyProof}=await installedModule("application/core-change-files");
  const options={projectBinding:{project:"shop",files:{".planstage/checks/a.yaml":"a".repeat(64)}}};
  const proof=policyProof(options,project);
  assert.equal(policyProof(options,{...project,language:"ru",defaults:{type:"research"}}),proof);
  for(const patch of [{coordination:{registry:"shared"}},{constraints:{allowedTypes:["migration"]}},
    {extensions:{required:["review"]}},{trustedPolicy:"v1"}]) assert.notEqual(policyProof(options,{...project,...patch}),proof);
  for(const opt of [{openSpec:{store:{id:"team"}}},{projectBinding:{project:"shop",files:{}}},
    {policy:{constraints:{allowedTypes:["research"]}}}]) assert.notEqual(policyProof({...options,...opt},project),proof);
});

test("R06 R08 R10 новый YAML исключает permissions, настройки плана и прежние режимы резервов",t=>{
  const {root,put,id,changeDir}=temporaryProject(t);
  const path=join(root,".planstage/core.yaml");
  mkdirSync(join(root,".planstage"));
  const expected={project:"shop",root,store:root,id,fingerprint:"a".repeat(64)};
  const read=(extra,registry="local")=>{
    const text="version: 4\nproject: shop\ncoordination:\n  registry: "+registry+"\n"+extra;
    writeFileSync(path,text);
    return readProjectConfig(root,{...expected,projectHash:sha256(text)});
  };
  for(const registry of ["none","external","other"]) blocked(read("",registry));
  for(const registry of ["local","shared"])
    for(const mode of ["task","stage","files"]) ready(read("  exclusivity: "+mode+"\n",registry));
  for(const field of ["permissions: {}","  mode: single-owner","  identity: local","  delegation: {}",
    "  exclusivity: none","  exclusivity: advisory","  exclusivity: other"]) blocked(read(field+"\n"));
  ready(read(""));
  expected.projectHash=sha256(readFileSync(path));
  const unit={id:"T",kind:"task",criterion:"test"};
  const graph=ready(resolveSettings(project,undefined,{units:[unit]})).graph;
  const load=changes=>{
    const text=JSON.stringify({...graph,...changes});
    put("stages.yaml",text);
    return readStageGraph({...expected,changeDir},{...expected,graphHash:sha256(text)});
  };
  ready(load({}));
  for(const patch of [{permissions:{}},{units:[{...unit,permissions:{}}]},{coordination:null},
    {settings:{...graph.settings,coordination:{registry:"none"}}}]) blocked(load(patch));
});

test("F2 область соответствует графу",async()=>{
  const {acceptanceScope}=await installedModule("kernel/decision/common");
  const task={kind:"task",id:"T-01"};
  const graph={units:[{kind:"stage",id:"S-1",criterion:"OK"},{...task,criterion:"OK"}],
    requirements:[{id:"D1",area:"api",name:"Query",rule:"query",operation:"ADDED"}]};
  const checkScope=scope=>resolveSettings(project,undefined,{...graph,settings:{acceptance:{mode:"manual",scope}}});
  for(const scope of [task,{kind:"requirement",id:"D1"},{kind:"plan",id:"plan"},
    "task","stage","group","requirement","plan",{kind:"task",id:"missing"}])
    blocked(checkScope(scope),"CORE_POLICY_MIGRATION_REQUIRED");
  // retired существует в истории решений, в stages.yaml задача выводится удалением.
  assert.equal(acceptanceScope({units:[{...task,retired:true}]},task),undefined);
  assert.equal(acceptanceScope(graph,{kind:"task",id:"S-1"}),undefined);
});

test("02. Каждое правило ревью заменяется целиком, одно true включает оба флага",()=>{
  assert.equal(ready(resolve({},{})).settings.review,undefined);
  const on={required:true,independent:true},off={required:false,independent:false};
  for(const key of ["required","independent"]){
    const review={plan:{[key]:true},implementation:{[key]:true,scope:"plan"}};
    const draft=ready(resolve({review},{}));
    assert.deepEqual(draft.graph.settings.review,review);
    assert.deepEqual(draft.settings.review,{plan:on,implementation:{...on,scope:"plan"}});
    for(const kind of ["plan","implementation"]){
      const patch={settings:{review:{[kind]:{required:false}}}};
      const next=ready(resolveSettings(project,draft.graph,patch));
      assert.deepEqual(next.settings.review,{...draft.settings.review,[kind]:off});
      assert.equal(next.sources["settings.review."+kind+".required"],"author");
      assert.equal(next.sources["settings.review."+kind+".independent"],undefined);
    }
    const reset=ready(resolveSettings(project,draft.graph,{settings:{review:{implementation:{required:true}}}}));
    assert.equal(reset.settings.review.implementation.scope,"unit");
  }
});

test("02. Противоречивые флаги, неизвестный и выключенный охват отклоняются во всех слоях",()=>{
  for(const review of [
    {plan:{required:true,independent:false}},{implementation:{required:false,independent:true}},
    {plan:{required:true,scope:"unit"}},{implementation:{scope:"unit"}},
    {implementation:{required:false,scope:"stage"}},{implementation:{required:true,scope:"task"}},
    {implementation:{required:"true"}}
  ]){
    blocked(resolve({review},{}),"INVALID_SETTINGS");
    blocked(resolve({},{review}),"INVALID_SETTINGS");
    blocked(resolveSettings({...project,constraints:{review}}),"INVALID_SETTINGS");
    blocked(resolveSettings(project,undefined,{},{review}),"INVALID_SETTINGS");
  }
});

test("02. Обязательный охват наследуется без изменения графа, конфликт указывает оба пути",()=>{
  const constraint=scope=>({review:{implementation:{independent:true,...(scope&&{scope})}}});
  const config={...project,constraints:constraint("stage")};
  const patch={settings:{review:{implementation:{required:true}}}};
  const client={review:{plan:{independent:true}}};
  const current=ready(resolveSettings(config,undefined,patch,client));
  assert.deepEqual(current.graph.settings.review,patch.settings.review);
  assert.deepEqual(current.settings.review,{plan:{required:true,independent:true},
    implementation:{required:true,independent:true,scope:"stage"}});
  assert.deepEqual(current.obligations.sources["review.implementation"],["project","plan"]);
  assert.deepEqual(ready(resolveSettings(project,current.graph)).settings.review,
    {implementation:{required:true,independent:true,scope:"unit"}});
  for(const [kind,source] of [["plan","client"],["implementation","project"]]) {
    for(const flag of ["required","independent"]) {
      const bad=resolveSettings(config,undefined,{settings:{review:{[kind]:{[flag]:false}}}},client);
      blocked(bad,"INVALID_SETTINGS");
      assert.ok(bad.reasons[0].message.includes(source+".constraints.review."+kind));
      assert.ok(bad.reasons[0].message.includes("graph.settings.review."+kind+"."+flag));
    }
  }
  for(const [request,policy,other] of [[{},constraint(),"client.constraints"],
    [{settings:constraint("plan")},{},"graph.settings"]]){
    const failure=resolveSettings(config,undefined,request,policy);
    blocked(failure,"INVALID_SETTINGS");
    for(const path of ["project.constraints",other])
      assert.ok(failure.reasons[0].message.includes(path+".review.implementation.scope"));
  }
});

test("02. Только сохранённый нейтральный mode совместим с новым правилом",()=>{
  const graph=ready(resolve({},{})).graph;
  graph.settings.review={mode:"full"};
  ready(resolveSettings(project,graph));
  const review={plan:{required:true}};
  assert.deepEqual(ready(resolveSettings(project,graph,{settings:{review}})).graph.settings.review,review);
  blocked(resolve({},graph.settings),"CORE_POLICY_MIGRATION_REQUIRED");
  for(const old of [{actions:[]},{quorum:0},{sources:[]},{source:"user"}]){
    graph.settings.review={plan:{...old,required:true}};
    blocked(resolveSettings(project,graph,{settings:{review}}),"CORE_POLICY_MIGRATION_REQUIRED");
  }
});

test("02. Ограничения YAML и клиента с пропущенным охватом требуют unit",async()=>{
  const {parseProjectConfig}=await installedModule("kernel/project");
  const {savedMigration}=await installedModule("kernel/migration");
  const config=parseProjectConfig(".",[
    "version: 4","project: shop","constraints:",
    "  review:","    implementation: {independent: true}"
  ].join("\n"));
  const effective=ready(resolveSettings(config,undefined,{},config.constraints));
  assert.equal(effective.settings.review.implementation.scope,"unit");
  assert.equal(effective.graph.settings.review,undefined);
  assert.equal(savedMigration({effective}),undefined);
  effective.obligations.review[0].review.implementation.actions=[];
  blocked(savedMigration({effective}),"CORE_POLICY_MIGRATION_REQUIRED");
});

const {parseProjectConfig}=await installedModule("kernel/project");
const yamlPolicy=constraints=>parseProjectConfig(".",`version: 4\nproject: shop\nconstraints: ${JSON.stringify(constraints)}\n`);
const sourcesFor=constraints=>[[yamlPolicy(constraints),{}],[project,constraints],[yamlPolicy(constraints),constraints]];
const stages=dep=>[{id:"A",kind:"stage",criterion:"A"},{id:"B",kind:"stage",criterion:"B",
  dependsOn:dep===undefined?[]:[dep]}];

test("03. Одинаковые ограничения YAML и API не изменяют граф при принятии и отказе",()=>{
  const delivery={...stage,provider:"gitlab",server:"git.lab",target:"next"};
  const graph=ready(resolveSettings(project,undefined,{units:stages("A"),settings:{
    delivery,execution:{dependency:"delivered"},checks:{policy:"strict"}}})).graph;
  const before=structuredClone(graph);
  const mismatch={
    target:"alternate",strategy:"plan",provider:"github",server:"other"
  };
  for(const [key,value] of Object.entries(mismatch)){
    for(const [config,client] of sourcesFor({delivery:{[key]:delivery[key]}})){
      ready(resolveSettings(config,graph,{},client));
      const failure=resolveSettings(config,graph,{settings:{delivery:{...delivery,[key]:value}}},client);
      blocked(failure,"INVALID_SETTINGS");
      assert.ok(failure.reasons[0].message.includes("constraints.delivery."+key));
    }
  }
  const combined={allowedTypes:["feature"],execution:{size:{stage:hard(2)}},
    checks:{policy:"strict",rules:[check]},complete:{require:["release"]},
    review:{plan:{required:true},implementation:{independent:true,scope:"stage"}}};
  for(const [config,client] of sourcesFor(combined)){
    const {obligations,settings}=ready(resolveSettings(config,graph,{},client));
    assert.deepEqual(obligations.complete,["release"]);
    assert.equal(obligations.limits.stage,2);
    assert.deepEqual(obligations.checks.map(row=>[row.id,row.required]),[["test",true]]);
    assert.equal(settings.review.implementation.scope,"stage");
    for(const patch of [{type:"research"},{settings:{checks:{policy:"adaptive"}}},
      {settings:{review:{plan:{independent:false}}}},{settings:{review:{implementation:{required:false}}}}])
      blocked(resolveSettings(config,graph,patch,client));
  }
  assert.deepEqual(graph,before);
});

test("03. Конфликты обязательных значений указывают оба источника",()=>{
  for(const [left,right,key] of [
    [{allowedTypes:["feature"]},{allowedTypes:["migration"]},"allowedTypes"],
    [{delivery:{target:"main"}},{delivery:{target:"next"}},"delivery.target"],
    [{checks:{policy:"strict"}},{checks:{policy:"adaptive"}},"checks.policy"],
    [{checks:{rules:[check]}},{checks:{rules:[{...check,type:"manual"}]}},"checks.rules[0]"]
  ]){
    const failure=resolveSettings(yamlPolicy(left),undefined,{},right);
    blocked(failure);
    for(const source of ["project","client"])
      assert.ok(failure.reasons[0].message.includes(source+".constraints."+key));
  }
  for(const invalid of [{delivery:{epic:"x"}},{delivery:{directOnly:false}},
    {delivery:{workflow:{extra:true}}},{delivery:{jobs:["ci","ci"]}},
    {checks:{policy:"optional"}},{execution:{stageDependency:"done"}},{execution:{dependency:"done"}}]){
    assert.throws(()=>yamlPolicy(invalid));
    blocked(resolveSettings(project,undefined,{},invalid));
  }
});

test("03. Цель по умолчанию заменяется, обязательная требует конечной интеграции",()=>{
  const defaults={delivery:{...stage,target:"next",targets:[{id:"stable",required:true}]}};
  const alternate={settings:{delivery:{target:"alternate"}}};
  assert.equal(ready(resolveSettings({...project,defaults},undefined,alternate)).settings.delivery.target,"alternate");
  for(const directOnly of [false,true]){
    const constraint={delivery:{target:"next",...(directOnly&&{directOnly})}};
    for(const [source,client] of sourcesFor(constraint)){
      const config={...source,defaults};
      blocked(resolveSettings(config,undefined,alternate,client));
      const graph=ready(resolveSettings(config,undefined,{},client)).graph;
      assert.deepEqual(graph.settings.delivery,defaults.delivery);
      for(const epicMerge of ["mr","git","none"]){
        const delivery={epic:"feature",stageTarget:"feature",epicMerge};
        const result=resolveSettings(config,graph,{settings:{delivery}},client);
        if(directOnly||epicMerge==="none") blocked(result);
        else assert.equal(ready(result).settings.delivery.epicMerge,epicMerge);
      }
    }
  }
});

test("03. Условие плана и прямые связи этапов проверяются независимо",()=>{
  for(const key of ["dependency","stageDependency"]){
    for(const [config,client] of sourcesFor({execution:{[key]:"delivered"}})){
      for(const dependency of ["done","delivered"]){
        for(const dep of [undefined,"A",{id:"A"},{id:"A",condition:"done"},{id:"A",condition:"delivered"}]){
          const patch={settings:{delivery:stage,execution:{dependency}},units:stages(dep)};
          const result=resolveSettings(config,undefined,patch,client);
          const valid=key==="dependency"?dependency==="delivered":!dep||(dep.condition??dependency)==="delivered";
          if(valid) ready(result);
          else {
            blocked(result);
            assert.ok(result.reasons[0].message.includes("constraints.execution."+key));
            if(key==="stageDependency") assert.match(result.reasons[0].message,/B → A/);
          }
        }
      }
      if(key==="stageDependency"){
        for(const index of [0,1]){
          const units=stages("A");
          units[index].kind="task";
          ready(resolveSettings(config,undefined,{units},client));
        }
      }
    }
  }
});

test("03. Обязательные задания объединяются, успех конвейера требуется отдельно",()=>{
  const workflow={requireSuccessfulCI:true};
  const delivery={...stage,provider:"gitlab",workflow,jobs:["build","feature:check","report"]};
  const required={delivery:{jobs:["build","feature:check"],workflow}};
  for(const [config,client] of [...sourcesFor(required),
    [yamlPolicy({delivery:{jobs:["build"]}}),{delivery:{jobs:["feature:check"],workflow}}]]){
    const run=(change={},confirmation)=>resolveSettings(config,undefined,{settings:{delivery:{...delivery,...change}}},
      client,undefined,{proposalId:"example",confirmation});
    const preview=run();
    blocked(preview);
    const digest=preview.ci.digest;
    assert.deepEqual(ready(run({},digest)).settings.delivery,delivery);
    for(const change of [{jobs:["build"]},{jobs:["feature:check"]},{workflow:{requireSuccessfulCI:false}}]){
      const failure=run(change);
      blocked(failure,"INVALID_SETTINGS");
      assert.ok(failure.reasons[0].message.includes("constraints.delivery."));
    }
    blocked(run({jobs:["build","feature:check"]},digest));
  }
});

test("03. Публичный расчёт применяет определения API и проверяет обязательные модули",()=>{
  const declarations={checks:[{id:"lint",type:"unit",files:["src/a"]}],rules:[{id:"gate",checks:["lint"]}]};
  const resolved=resolveSettings(project,undefined,{},undefined,"plan",{declarations});
  assert.equal(ready(resolved).obligations.checks.find(row=>row.id==="lint").required,true);
  const pinned={...project,trustedPolicy:"v1"};
  for(const trustedPolicy of [undefined,"v2"])
    assert.equal(resolveSettings(pinned,undefined,{},undefined,"plan",{trustedPolicy}).status,"UNKNOWN");
  ready(resolveSettings(pinned,undefined,{},undefined,"plan",{trustedPolicy:"v1"}));
  const external={...project,extensions:{required:["lint"]}};
  assert.equal(resolveSettings(external,undefined,{}).status,"UNKNOWN");
  const extensions={inspect:()=>({enabled:true}),authority:()=>({modules:[{id:"lint",version:"1"}]})};
  const context={extensions,declarations};
  const proof=resolveSettings(external,undefined,{},undefined,"plan",context);
  ready(proof);
  const authority={checkerVerified:true,dependenciesVerified:true,policyHash:proof.policyHash};
  ready(resolveSettings(external,undefined,{},undefined,"plan",{...context,authority}));
  extensions.authority=()=>({modules:[{id:"lint",version:"2"}]});
  blocked(resolveSettings(external,undefined,{},undefined,"plan",{...context,authority}),"POLICY_CHANGED");
});

test("03. Согласие на восстановление прежней операции CI не переносится на другие действия",async()=>{
  const {checkSavedCI}=await installedModule("application/core-ci");
  const delivery={...stage,jobs:["build"]};
  const {resolveCandidate}=await installedModule("kernel/settings");
  const effective=ready(resolveCandidate(project,undefined,{settings:{delivery}}));
  const stamp={project:"shop",id:"plan",generation:1,revision:1,store:"main",stateVersion:2};
  const request={operationId:"old",digest:"a".repeat(64),expected:stamp};
  const record={stamp,events:[{type:"prepare",snapshot:"saved"}],pending:[{request,events:[{type:"finish"}]}]};
  const state={inspect:async()=>({status:"READY",value:record}),snapshot:async()=>({status:"READY",value:{choice:{effective}}})};
  const options={config:project,state,policyHash:"b".repeat(64)};
  const input={action:"recover",...request};
  const challenge=await checkSavedCI(options,input);
  blocked(challenge,"CORE_POLICY_MIGRATION_REQUIRED");
  const consent={...input,ciConfirmation:challenge.ci.digest};
  assert.equal(await checkSavedCI(options,{...consent}),undefined);
  blocked(await checkSavedCI(options,{...consent,operationId:"another"}));
  record.pending=[];
  blocked(await checkSavedCI(options,consent));
});

test("Core 05. Публикация плана не наследует цель другого режима или поставки кода",()=>{
  const planning={publication:"mr",target:"next"};
  const delivery={...stage,epic:"epic/catalog",stageTarget:"epic/catalog",epicMerge:"mr"};
  const base=ready(resolve({planning,delivery},{}));
  assert.deepEqual(base.settings.planning,planning);
  const revise=settings=>resolveSettings(project,base.graph,{settings});
  assert.deepEqual(ready(revise({planning:{target:delivery.epic}})).settings.planning,
    {publication:"mr",target:delivery.epic});
  const local=ready(revise({planning:{publication:"local"}}));
  assert.deepEqual(local.settings.planning,{publication:"local"});
  assert.equal(local.sources["settings.planning.target"],undefined);
  assert.deepEqual(local.settings.delivery,delivery);
  assert.deepEqual(ready(revise({delivery:{epic:null}})).settings.planning,planning);
  assert.deepEqual(ready(resolve({planning},{})).settings.delivery,{strategy:"none"});
  for(const publication of ["git","mr"]) {
    blocked(resolve({delivery},{planning:{publication}}));
    for(const target of ["","-x","..","a b","a//b"]) blocked(resolve({},{planning:{publication,target}}));
    ready(resolve({},{planning:{publication,target:"next"}}));
  }
  blocked(revise({planning:{publication:"git"}}));
  blocked(resolve({planning},{planning:{publication:"git"}}));
  for(const publication of ["local","included","external"]) blocked(resolve({},{planning:{publication,target:"next"}}));
  const manual={strategy:"manual",provider:"manual"};
  ready(resolve({},{delivery:manual}));
  for(const patch of [{jobs:["ci"]},{workflow:{requireSuccessfulCI:true}}])
    blocked(resolve({},{delivery:{...manual,...patch}}),"INVALID_SETTINGS");
});

test("Core 05. План в составе поставки требует единственного первого носителя",()=>{
  const planning={publication:"included"};
  const a={id:"A",kind:"stage",criterion:"A"},b={...a,id:"B"};
  const dependent={...b,dependsOn:[{id:"A",condition:"delivered"}]};
  const run=(delivery,units)=>resolveSettings(project,undefined,{settings:{planning,delivery},units});
  for(const strategy of ["plan","incremental","group"]) {
    const delivery={...stage,strategy,...(strategy==="incremental"&&{parts:["first","last"]}),
      ...(strategy==="group"&&{groups:[["A","B"]]})};
    ready(run(delivery,[a,b]));
    blocked(run(delivery,[a,dependent]));
  }
  const draft=ready(run(stage,[])).graph;
  ready(resolveSettings(project,draft,{units:[dependent,a]}));
  blocked(resolveSettings(project,draft,{units:[a,b]}),"PLAN_CARRIER_REQUIRED");
  ready(run(stage,[dependent,a]));
  for(const delivery of [{strategy:"none"},{strategy:"manual",provider:"manual"},stage])
    blocked(run(delivery,[a,b]),"PLAN_CARRIER_REQUIRED");
  blocked(run(stage,[a,{...b,dependsOn:["A"]}]),"PLAN_CARRIER_REQUIRED");
});

test("Core 05. Ветки поставки проверяются до активации",()=>{
  for(const patch of [{target:"a b"},{targets:[{id:"..",required:true}]},
    {epic:"-bad",stageTarget:"-bad",epicMerge:"mr"}])
    blocked(resolve({},{delivery:{...stage,provider:"gitlab",...patch}}),"INVALID_SETTINGS");
});

test("Core 06. Публикация архива наследует конечную цель и сбрасывает чужую ветку",()=>{
  const legacy=ready(resolve({},{}));
  assert.deepEqual(closureSettings(legacy.settings),{publication:"local"});
  assert.equal(Object.hasOwn(legacy.graph.settings,"closure"),false);
  const planning={publication:"mr",target:"documents"};
  const delivery={...stage,epic:"epic",stageTarget:"epic",epicMerge:"none"};
  const defaults={planning,delivery,closure:{publication:"mr",target:"archive"}};
  const base=ready(resolve(defaults,{}));
  const revise=settings=>resolveSettings(project,base.graph,{settings});
  assert.deepEqual(closureSettings(base.settings),defaults.closure);
  assert.deepEqual(closureSettings(ready(revise({delivery:{epic:null}})).settings),defaults.closure);
  const inherited=ready(revise({closure:{publication:"git"}}));
  assert.deepEqual(closureSettings(inherited.settings),{publication:"git",target:"epic"});
  assert.equal(inherited.sources["settings.closure.target"],undefined);
  assert.deepEqual(inherited.settings.planning,planning);
  for(const patch of [{epic:null},{epicMerge:"mr"},{epicMerge:"git"}]) {
    const next=ready(resolveSettings(project,inherited.graph,{settings:{delivery:patch}}));
    assert.deepEqual(closureSettings(next.settings),{publication:"git",target:"main"});
  }
  for(const publication of ["git","mr"]) {
    blocked(resolve({planning},{closure:{publication}}));
    const closure={publication,target:"next"};
    assert.deepEqual(closureSettings(ready(resolve({planning},{closure})).settings),closure);
    for(const target of ["","-x","..","a b"]) blocked(resolve({},{closure:{publication,target}}));
  }
  for(const publication of ["local","external"]) {
    const current=ready(revise({closure:{publication}}));
    assert.deepEqual(current.settings.closure,{publication});
    assert.deepEqual(closureSettings(current.settings),{publication});
    blocked(revise({closure:{publication,target:"extra"}}));
  }
});

test("Core 06. Совместное закрытие требует единственной итоговой поставки",()=>{
  const closure={publication:"included"};
  const plan={...stage,strategy:"plan"};
  const epic={...stage,epic:"epic",stageTarget:"epic",epicMerge:"mr"};
  const run=delivery=>resolve({},{closure,delivery});
  for(const delivery of [stage,{...epic,epicMerge:"none"},{strategy:"none"},
    {strategy:"manual",provider:"manual"},{...stage,strategy:"incremental",parts:["a","b"]},
    {...stage,strategy:"group",groups:[["A","B"]]}])
    blocked(run(delivery),"CLOSURE_CARRIER_REQUIRED");
  for(const delivery of [plan,epic,{...epic,epicMerge:"git"},{...epic,strategy:"plan"}]) {
    const current=ready(run({...delivery,targets:[{id:"stable",required:true}]}));
    assert.deepEqual(closureSettings(current.settings),{publication:"included",target:"main"});
  }
  const targets=[{id:"stable",required:true,afterIntegration:true}];
  ready(run({...plan,targets}));
  blocked(run({...epic,targets}));
  blocked(resolve({},{delivery:{...plan,targets}}));
  const single={...epic,strategy:"plan",epicMerge:"none"};
  assert.equal(closureSettings(ready(run(single)).settings).target,"epic");
  blocked(run({...epic,targets:[{id:"refs/heads/main",required:true}]}));
  blocked(resolve({delivery:plan},{closure:{...closure,target:"main"}}));
  const units=[{id:"A",kind:"stage",criterion:"A"},{id:"B",kind:"stage",criterion:"B",
    dependsOn:[{id:"A",condition:"delivered"}]}];
  const two=delivery=>resolveSettings(project,undefined,{settings:{closure,delivery},units});
  blocked(two(plan),"DEPENDENCY_CYCLE");
  ready(two(epic));
  const joint=ready(resolveSettings(project,undefined,{settings:{planning:{publication:"included"},
    closure,delivery:plan},units:[units[0]]}));
  assert.equal(closureSettings(joint.settings).target,"main");
});

test("12. Полная проверка привязки разрешает правило только с определениями клиента",t=>{
  const {root}=temporaryProject(t);
  const {host}=clientRule(root);
  blocked(readProjectConfig(root,host.projectBinding),"DECLARATION_DEPENDENCY");
  ready(readProjectConfig(root,host.projectBinding,undefined,host.policy.declarations));
});

const delivered={dependency:"delivered",stageDependency:"delivered"};
const conditional=(stage=delivered)=>({execution:{byDeliveryStrategy:{stage}}});

test("16. Условные ограничения выбираются по итоговой стратегии, включая эпик",()=>{
  for(const [config,client] of sourcesFor(conditional())){
    const graph=(strategy,dependency,dep)=>({settings:{execution:{dependency},delivery:{...stage,strategy}},units:stages(dep)});
    const direct=resolveSettings(config,undefined,graph("stage","delivered","A"),client);
    const saved=ready(direct).graph;
    const epic={...stage,epic:"feature",stageTarget:"feature",epicMerge:"mr"};
    ready(resolveSettings(config,saved,{settings:{delivery:epic}},client));
    for(const delivery of [stage,epic]){
      for(const patch of [{units:stages({id:"A",condition:"done"})},{units:stages(),settings:{execution:{dependency:"done"}}}]){
        const result=resolveSettings(config,saved,{...patch,settings:{...patch.settings,delivery}},client);
        blocked(result,"INVALID_SETTINGS");
        assert.match(result.reasons[0].message,/execution.byDeliveryStrategy.stage/);
      }
    }
    const plan=graph("plan","done","A");
    plan.settings.closure={publication:"included"};
    const single=resolveSettings(config,saved,plan,client);
    ready(single);
    assert.equal(single.policyHash,direct.policyHash);
    blocked(resolveSettings(config,single.value.graph,{settings:{delivery:stage,closure:{publication:"local"}}},client));
    const tasks=stages({id:"A",condition:"done"}).map(u=>({...u,kind:"task"}));
    ready(resolveSettings(config,saved,{units:tasks},client));
  }
});

test("16. YAML и API объединяют разные части правила, сохраняя происхождение",()=>{
  const dep=conditional({dependency:"delivered"}),edge=conditional({stageDependency:"delivered"});
  const run=(a,b,dependency,condition,delivery=stage)=>resolveSettings(yamlPolicy(a),undefined,
    {settings:{delivery,execution:{dependency}},units:stages({id:"A",condition})},b);
  for(const [a,b,source,other] of [[dep,edge,"project","client"],[edge,dep,"client","project"]]){
    const valid=ready(run(a,b,"delivered","delivered"));
    assert.deepEqual(valid.obligations.sources["execution.dependency"],[source]);
    assert.deepEqual(valid.obligations.sources["execution.stageDependency"],[other]);
    const general=run(a,b,"done","delivered"),explicit=run(a,b,"delivered","done");
    for(const [r,origin,key] of [[general,source,"dependency"],[explicit,other,"stageDependency"]]){
      blocked(r,"INVALID_SETTINGS");
      assert.ok(r.reasons[0].message.includes(origin+".constraints.execution.byDeliveryStrategy.stage."+key));
    }
    assert.match(explicit.reasons[0].message,/B → A/);
    const plain={execution:{dependency:"delivered"}};
    const [left,right]=a===dep?[plain,b]:[a,plain];
    const plan={...stage,strategy:"plan"};
    ready(run(left,right,"delivered","done",plan));
    blocked(run(left,right,"done","done",plan));
    blocked(run(left,right,"delivered","done"));
    ready(run(a,b,"done","done",plan));
  }
  ready(run(dep,{},"delivered","done"));
  ready(run({},edge,"done","delivered"));
  ready(resolveSettings(yamlPolicy(edge),undefined,{settings:{delivery:stage,execution:{dependency:"done"}},units:stages()}));
  blocked(resolveSettings(yamlPolicy(edge),undefined,{settings:{delivery:stage,execution:{dependency:"done"}},units:stages("A")}));  ready(run({},{},"delivered","done"));
  blocked(run({execution:delivered},{},"delivered","done",{...stage,strategy:"plan"}));
  assert.notEqual(run(dep,{},"done","done",{...stage,strategy:"plan"}).policyHash,
    run(edge,{},"done","done",{...stage,strategy:"plan"}).policyHash);
});

test("16. Закрытая форма проверяется даже для неактивной ветви",()=>{
  const patch={settings:{delivery:{...stage,strategy:"plan"}}};
  for(const byDeliveryStrategy of [null,[],{},false,{plan:delivered},{stage:delivered,extra:{}},
    ...[{},null,[],false,{dependency:"done"},{stageDependency:"done"},{...delivered,size:{}}].map(stage=>({stage}))]){
    const invalid={execution:{byDeliveryStrategy}};
    assert.throws(()=>yamlPolicy(invalid));
    blocked(resolveSettings(project,undefined,patch,invalid),"INVALID_SETTINGS");
  }
  blocked(resolveSettings({...project,defaults:conditional()},undefined,patch));
  blocked(resolveSettings(project,undefined,{settings:conditional()}));
});

test("16. Проект без условных правил сохраняет отпечаток beta.3",()=>{
  assert.equal(resolveSettings({version:4,project:"store"},undefined,{}).policyHash,
    "faa0de2a43abdb1cf405cc910d09a5f01430ad47855f7a27e1d17be19e514546");
});
