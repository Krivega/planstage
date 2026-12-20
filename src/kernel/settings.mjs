import {branch as validBranch} from "../core/strategy.js";
import {includedCarrier} from "./decision/waits.mjs";
export {includedCarrier};
import {migration,policyMigration,checkMigration} from "./migration.mjs";
import {pathParts} from "../config/roots.mjs";
import {validId} from "./document.mjs";
import {cycles} from "./planning/common.mjs";
import {checkTypes,planChecks} from "./checks.mjs";
import {digest} from "./hash.mjs";


function need(ok,path,code="INVALID_SETTINGS") {
  if(!ok) throw Object.assign(Error(path),{code});
}
const record=v=>v!==null && typeof v==="object" && Object.getPrototypeOf(v)===Object.prototype;
const text=v=>typeof v==="string" && !!v.trim() && !v.includes("\0");
const flag=v=>typeof v==="boolean";
const count=v=>Number.isSafeInteger(v) && v>=0;
const positive=v=>count(v)&&v>0;
const path=v=>text(v)&&pathParts(v).length>0;
const one=(...values)=>v=>values.includes(v);
const list=(test,min=0,key=digest)=>(rows,p)=>{
  if(!Array.isArray(rows)||rows.length<min) return false;
  rows.forEach((v,i)=>need(test(v,p+"["+i+"]"),p+"["+i+"]"));
  const seen=new Map();
  for(const [index,row] of rows.entries()) {
    const id=key(row);
    if(seen.has(id)) {
      if(p.endsWith(".units") && record(row))
        need(false,`${p}[${index}].id повторяет ${p}[${seen.get(id)}].id`);
      return false;
    }
    seen.set(id,index);
  }
  return true;
};
const fields=(shape,required=[])=>(value,p)=>{
  if(!record(value)) return false;
  for(const name of required) need(Object.hasOwn(value,name),p+"."+name);
  for(const [name,v] of Object.entries(value)){
    need(Object.hasOwn(shape,name),name==="coordination"
      ? p+" — coordination настраивается только в проекте"
      : p+" — неизвестное поле");
    const key=p+"."+name;
    need(shape[name](v,key),key);
  }
  return true;
};
const rows=(shape,required=[])=>list(fields(shape,["id",...required]),0,v=>v.id);
const ids=list(validId);
const dependency=one("done","delivered");
const kinds=one("task","stage","group");
const workType=one("feature","bugfix","research","refactoring","migration");
const limits=test=>fields({task:test,stage:test,group:test});
const hard=fields({mode:one("hard"),limit:count},["mode","limit"]);
const size=(v,p)=>fields({mode:one("off","warn","hard","custom"),limit:count},
  ["warn","hard"].includes(v?.mode)?["mode","limit"]:["mode"])(v,p);
const subject=fields({kind:validId,id:validId},["kind","id"]);
const scenario=fields({delta:validId,scenario:validId},["delta","scenario"]);
const checkShape={id:validId,type:one(...checkTypes),required:flag,unit:validId,files:list(path),resources:ids,
  scenarios:list((v,p)=>text(v)||scenario(v,p)),fresh:flag,ttl:count};
const checks=rows(checkShape,["type"]);
const requireList=list(one("implementation","checks","verification","planning","delivery","release","deployment"));
const requirements=fields({require:requireList});
const reviewEnabled=rule=>rule.required===true||rule.independent===true;
const reviewRule=implementation=>(rule,p)=>{
  const shape={required:flag,independent:flag};
  if(implementation) shape.scope=one("unit","stage","plan");
  if(!fields(shape)(rule,p)) return false;
  need(rule.required===undefined||rule.independent===undefined||rule.required===rule.independent,
    p+".required / "+p+".independent");
  need(rule.scope===undefined||reviewEnabled(rule),p+".scope");
  return true;
};
const review=fields({plan:reviewRule(false),implementation:reviewRule(true)});
const checkPolicy=one("explicit","adaptive","strict");
const deliveryFields={strategy:one("none","plan","stage","group","incremental","manual"),
  provider:one("git","gitlab","github","manual","external"),server:text,target:text,
  jobs:list(text),workflow:fields({requireSuccessfulCI:flag},["requireSuccessfulCI"])};
const requiredDependencies={dependency:one("delivered"),stageDependency:one("delivered")};
const stageRequirements=fields(requiredDependencies);
const byDeliveryStrategy=fields({
  stage:(value,path)=>stageRequirements(value,path) && Object.keys(value).length>0
},["stage"]);
const constraints=fields({review,allowedTypes:list(workType),
  execution:fields({size:limits(hard),...requiredDependencies,byDeliveryStrategy}),
  delivery:fields({...deliveryFields,directOnly:one(true)}),
  checks:fields({rules:checks,policy:checkPolicy}),complete:requirements});
const route=["epic","stageTarget","epicMerge","integrationRequired"];
const delivery={...deliveryFields,epic:text,stageTarget:text,
  epicMerge:one("mr","git","none"),integrationRequired:flag,targets:rows({id:text,required:flag,afterIntegration:flag}),
  groups:list(list(validId,1),1),parts:list(validId,1)};
const publicationTarget=v=>text(v)&&validBranch(v.replace(/^refs\/heads\//,""));
const settings={
  execution:fields({dependency,size:limits(size)}),
  checks:fields({policy:checkPolicy,verifyImplementation:flag,exactBuild:flag}),
  review:(v,p)=>v?.mode==="full"?fields({mode:one("full")})(v,p):review(v,p),
  planning:fields({publication:one("local","git","mr","included"),target:publicationTarget}),
  closure:fields({publication:one("local","git","mr","included","external"),target:publicationTarget}),
  delivery:fields(delivery),
  acceptance:fields({mode:one("none")}),
  complete:fields({enabled:flag,require:requireList,verifyBeforeReceipt:flag})
};
const projectShape=fields({version:one(4),project:validId,language:one("ru","en"),trustedPolicy:text,
  extensions:fields({required:ids}),defaults:fields({type:workType,...settings}),constraints,
  coordination:fields({registry:one("local","shared"),exclusivity:one("task","stage","files"),
    limit:positive,leaseSeconds:positive},["registry"]),
  declarations:fields({checks:list(path),rules:list(path)})},["version","project"]);
const edge=fields({id:validId,condition:dependency},["id"]);
const preparation=fields({
  areas:list(fields({area:path},["area"]),0,v=>v.area),
  questions:rows({id:validId,section:text,method:text,criterion:text,before:ids,units:ids,checks:ids},["section","method","criterion"]),
  decisions:rows({id:validId,answers:ids,choice:text,reason:text,affects:list(subject),replaces:validId,
    basis:list((v,p)=>v?.section!==undefined?fields({section:text},["section"])(v,p):fields({project:validId,plan:validId,generation:positive,kind:validId,id:validId,revision:positive},
      ["project","plan","generation","kind","id","revision"])(v,p),1)},["choice","reason","basis"])
});
const graphShape={version:one(6),type:workType,settings:fields(settings),checks,preparation,noDeltaReason:text,
  units:rows({id:validId,kind:kinds,parent:validId,title:text,criterion:text,required:flag,paths:list(path),sourcePath:path,
    assignee:validId,priority:Number.isSafeInteger,dependsOn:list((v,p)=>validId(v)||edge(v,p),0,v=>v.id??v)},["kind","criterion"]),
  requirements:rows({id:validId,area:path,name:text,rule:validId,operation:one("ADDED","MODIFIED","REMOVED","RENAMED"),
    units:ids,checks:ids,absenceCheck:validId,toName:text},["area","operation","rule","name"])};

export function validateClientConstraints(client={}) {
  need(constraints(client,"client.constraints"),"client.constraints");
}

export function validateProjectConfig(project) {
  checkMigration(migration(project)??policyMigration(project?.defaults,"project.defaults")??
    policyMigration(project?.constraints,"project.constraints"));
  need(projectShape(project,"project"),"project");
}
export function validateStageGraph(graph,planId) {
  validateSavedGraph(graph);
}

export function validateSavedGraph(graph) {
  checkMigration(policyMigration(graph?.settings,"graph.settings",true));
  need(fields(graphShape,["version","type","settings","units"])(graph,"graph"),"graph");
  need(graph.settings.execution?.dependency && graph.settings.checks?.policy && graph.settings.delivery?.strategy,"graph.settings");
  validateDeliverySettings(graph.settings.delivery);
  for(const u of graph.units) need(u.kind!=="task"||!u.title,"units.title");
  const edges=new Map(graph.units.map(u=>[u.id,[...(u.parent?[u.parent]:[]),...(u.dependsOn??[]).map(d=>d.id??d)]]));
  for(const [index,unit] of graph.units.entries()) {
    const path=`graph.units[${index}]`;
    need(!unit.parent||edges.has(unit.parent),path+".parent — родитель не найден");
    for(const [i,dep] of (unit.dependsOn??[]).entries())
      need(edges.has(dep.id??dep),`${path}.dependsOn[${i}]${record(dep)?".id":""} — цель зависимости не найдена`);
  }
  need(!cycles(edges).length,"units.dependsOn","DEPENDENCY_CYCLE");
  for(const row of graph.checks??[]) need(!row.unit||edges.has(row.unit),"checks.unit");
  const planning=graph.settings.planning;
  if(planning) {
    need(planning.publication,"settings.planning.publication");
    need(["git","mr"].includes(planning.publication)===!!planning.target,"settings.planning.target");
    if(planning.publication==="included") {
      // При create ещё нет графа. Состав частей появится в prepare-graph.
      const supported=!["none","manual"].includes(graph.settings.delivery.strategy);
      need(supported && (!graph.units.length || includedCarrier(graph)),
        "settings.planning.publication — требуется однозначная первая поставка","PLAN_CARRIER_REQUIRED");
    }
  }
  if(graph.settings.delivery.targets?.some(t=>t.afterIntegration))
    need(graph.settings.closure?.publication==="included" && graph.settings.delivery.strategy==="plan" &&
      !["mr","git"].includes(graph.settings.delivery.epicMerge),"settings.delivery.targets.afterIntegration");
  if(graph.settings.closure) {
    const {publication,target}=graph.settings.closure;
    const d=graph.settings.delivery;
    need(publication,"settings.closure.publication");
    if(["git","mr"].includes(publication))
      need(publicationTarget(closureSettings(graph.settings).target),"settings.closure.target");
    else need(target===undefined,"settings.closure.target");
    if(publication==="included") {
      need(["git","mr"].includes(d.epicMerge) || d.strategy==="plan",
        "settings.closure.publication — требуется итоговая интеграция или единая поставка","CLOSURE_CARRIER_REQUIRED");
      if(d.strategy==="plan") for(const unit of graph.units) for(const dep of unit.dependsOn??[])
        need((dep.condition??graph.settings.execution.dependency)!=="delivered",
          "units.dependsOn / settings.closure.publication","DEPENDENCY_CYCLE");
    }
  }
  if(graph.settings.delivery.strategy==="none")
    for(const unit of graph.units) for(const dep of unit.dependsOn??[])
      need((dep.condition??graph.settings.execution.dependency)!=="delivered","units.dependsOn / settings.delivery.strategy");
}

// Вычисляем наследуемую цель при чтении, чтобы явный выбор ветки отличался
// от значения по умолчанию после смены маршрута или сброса эпика.
export function closureSettings({closure,delivery={}}) {
  const publication=closure?.publication??"local";
  if(publication==="local" || publication==="external") return {publication};
  const target=delivery.epicMerge==="none"?delivery.stageTarget:delivery.target;
  return {publication,target:closure?.target??target};
}

export function validateDeliverySettings(d) {
  need(fields(delivery,["strategy"])(d,"settings.delivery"),"settings.delivery");
  if(d.strategy==="none") return need(Object.keys(d).length===1,"settings.delivery.strategy");
  need(!!d.provider && (d.strategy==="manual")===(d.provider==="manual"),"settings.delivery.provider");
  if(d.strategy!=="manual") need(d.target,"settings.delivery.target");
  else need(!d.jobs?.length && !d.workflow?.requireSuccessfulCI,"settings.delivery — ручная отметка не подтверждает CI");
  need((d.strategy==="group")===!!d.groups && (d.strategy==="incremental")===!!d.parts,"settings.delivery.groups/parts");
  const branch=s=>s?.replace(/^refs\/heads\//,"");
  if(["git","gitlab","github"].includes(d.provider) || d.epicMerge==="mr" || d.epicMerge==="git")
    for(const name of [d.target,d.stageTarget,...(d.targets??[]).map(t=>t.id)])
      if(name!==undefined) need(validBranch(branch(name)),"settings.delivery.target");
  if(route.some(k=>k in d)){
    need(["stage","plan"].includes(d.strategy)&&d.epic&&d.epic===d.stageTarget&&branch(d.target)!==branch(d.epic)
      &&d.epicMerge,"settings.delivery.epicMerge");
    need(d.integrationRequired===undefined||d.integrationRequired===(d.epicMerge!=="none"),"settings.delivery.integrationRequired");
  }
  const seen=new Set([branch(d.epic??d.target)]);
  for(const {id,required} of d.targets??[]){
    need(!seen.has(branch(id))&&!(required&&d.epic&&branch(id)===branch(d.target)),"settings.delivery.targets");
    seen.add(branch(id));
  }
}

const builtin={version:6,type:"feature",units:[],checks:[],requirements:[],settings:{
  execution:{dependency:"done"},checks:{policy:"explicit"},
  delivery:{strategy:"none"},complete:{}}};

// Метки относятся к конечным полям. Вместе с заменяемым разделом снимаем все его прежние метки.
function overlay(target,patch,sources,source,prefix="") {
  function remove(key) {
    for(const p of Object.keys(sources)) if(p===key||p.startsWith(key+".")) delete sources[p];
  }
  for(const [name,value] of Object.entries(patch)){
    const key=prefix?prefix+"."+name:name;
    if(!record(value)){
      remove(key);
      target[name]=structuredClone(value);
      sources[key]=source;
      continue;
    }
    const mode=key==="settings.delivery"?"strategy":["settings.planning","settings.closure"].includes(key)?"publication":undefined;
    if(!record(target[name])||prefix==="settings.execution.size"||prefix==="settings.review"||
      (key==="settings.review" && target[name]?.mode==="full")||
      (mode && mode in value && value[mode]!==target[name][mode])){
      remove(key);
      target[name]={};
    }
    overlay(target[name],value,sources,source,key);
  }
}
function compose(saved,defaults,patch){
  const graph={},sources={};
  if(saved) overlay(graph,saved,sources,"saved");
  else {
    overlay(graph,builtin,sources,"builtin");
    const {type,...settings}=defaults;
    overlay(graph,type?{type,settings}:{settings},sources,"defaults");
  }
  const clear=patch.settings?.delivery?.epic===null;
  if(clear){
    patch=structuredClone(patch);
    const d=patch.settings.delivery;
    need(!route.slice(1).some(k=>k in d),"settings.delivery.epic");
    delete d.epic;
    for(const k of route){
      delete graph.settings.delivery[k];
      delete sources["settings.delivery."+k];
    }
  }
  need(fields(graphShape)(patch,"request"),"request");
  overlay(graph,patch,sources,"author");
  return {graph,sources};
}

// В графе остаётся собственное правило плана. Охват ограничений подставляем
// лишь при вычислении результата, иначе он переживёт удаление ограничения.
function resolveReview(layers,obligations){
  const result={};
  let scopePath;
  const requiredBy={};
  for(const [source,layer] of layers){
    const rules={};
    for(const kind of ["plan","implementation"]){
      const rule=layer.review?.[kind];
      if(!rule) continue;
      const base=(source==="plan"?"graph.settings":source+".constraints")+".review."+kind;
      if(!reviewEnabled(rule)){
        const disabled=["required","independent"].find(flag=>rule[flag]===false);
        if(source==="plan" && disabled && requiredBy[kind])
          need(false,requiredBy[kind]+" / "+base+"."+disabled);
        result[kind]??={required:false,independent:false};
        continue;
      }
      requiredBy[kind]??=base+(rule.required?".required":".independent");
      const resolved={required:true,independent:true};
      if(kind==="implementation"){
        const path=base+".scope";
        const inherited=result.implementation?.scope;
        resolved.scope=rule.scope??(source==="plan"?inherited:undefined)??"unit";
        need(!inherited||resolved.scope===inherited,scopePath+" / "+path);
        scopePath??=path;
      }
      result[kind]=rules[kind]=resolved;
      (obligations.sources["review."+kind]??=[]).push(source);
    }
    if(Object.keys(rules).length) obligations.review.push({source,review:rules});
  }
  return Object.keys(result).length?result:undefined;
}

// Сперва сверяем обязательные значения между собой. Несогласованность
// двух источников нельзя маскировать первой же ошибкой в плане.
function validateConstraints(graph,layers,origin){
  const {execution,delivery}=graph.settings;
  const mandatory=new Map();
  const jobs=new Map();
  let allowed,typesPath;
  for(const [source,layer] of layers){
    if(source==="plan") continue;
    const prefix=source+".constraints.";
    if(layer.allowedTypes){
      origin("allowedTypes",source);
      allowed=layer.allowedTypes.filter(type=>!allowed||allowed.includes(type));
      const path=prefix+"allowedTypes";
      need(allowed.length,typesPath?typesPath+" / "+path:path);
      if(!layer.allowedTypes.includes(graph.type)||!typesPath) typesPath=path;
    }
    function requireField(key,value,field=key){
      if(value===undefined) return;
      origin(key,source);
      const path=prefix+field,previous=mandatory.get(key);
      need(!previous||previous.value===value,previous?.path+" / "+path);
      mandatory.set(key,{path,value});
    }
    requireField("checks.policy",layer.checks?.policy);
    // Стратегия выбирает требования к готовому графу. В политике реестра
    // остаются все ветви исходных ограничений, независимо от выбора плана.
    const stage=delivery.strategy==="stage"?layer.execution?.byDeliveryStrategy?.stage:undefined;
    for(const name of Object.keys(requiredDependencies)){
      const key="execution."+name;
      if(layer.execution?.[name]!==undefined) requireField(key,layer.execution[name]);
      else requireField(key,stage?.[name],"execution.byDeliveryStrategy.stage."+name);
    }
    for(const key of ["strategy","provider","server","target","directOnly"])
      requireField("delivery."+key,layer.delivery?.[key]);
    requireField("delivery.workflow.requireSuccessfulCI",layer.delivery?.workflow?.requireSuccessfulCI);
    for(const [i,job] of (layer.delivery?.jobs??[]).entries()){
      jobs.set(job,prefix+"delivery.jobs["+i+"]");
      origin("delivery.jobs."+job,source);
    }
  }
  need(!allowed||allowed.includes(graph.type),typesPath+" / graph.type");
  for(const [key,{path,value}] of mandatory){
    if(key==="execution.stageDependency"){
      const stages=new Set(graph.units.filter(u=>u.kind==="stage").map(u=>u.id));
      for(const [index,unit] of graph.units.entries()){
        if(unit.kind!=="stage") continue;
        for(const [i,dep] of (unit.dependsOn??[]).entries()){
          if(!stages.has(dep.id??dep)) continue;
          need((dep.condition??execution.dependency)===value,
            path+" / graph.units["+index+"].dependsOn["+i+"]"+
            (dep.condition?".condition":" / graph.settings.execution.dependency")+
            " ("+unit.id+" → "+(dep.id??dep)+")");
        }
      }
    }else if(key==="delivery.directOnly"){
      need(!delivery.epic,path+" / graph.settings.delivery.epic");
    }else{
      const actual=key.split(".").reduce((row,k)=>row?.[k],graph.settings);
      need(actual===value,path+" / graph.settings."+key);
      if(key==="delivery.target")
        need(delivery.epicMerge!=="none",path+" / graph.settings.delivery.epicMerge");
    }
  }
  const selected=new Set(delivery.jobs);
  for(const [job,path] of jobs) need(selected.has(job),path+" / graph.settings.delivery.jobs");
}

function obligationsFor(graph,layers,declared){
  const obligations={review:[],acceptance:[],complete:[],limits:{},checks:[],sources:{}};
  const rules=[...declared];
  function origin(key,source){
    (obligations.sources[key]??=[]).push(source);
  }
  validateConstraints(graph,layers,origin);
  for(const row of declared) origin("checks."+row.id,"declarations");
  for(const row of graph.checks??[]) origin("checks."+row.id,"plan");
  for(const [source,layer] of layers){
    for(const [kind,value] of Object.entries(layer.execution?.size??{})){
      if(value.mode==="hard"){
        obligations.limits[kind]=Math.min(obligations.limits[kind]??Infinity,value.limit);
        origin("limits."+kind,source);
      }
    }
    if(source!=="plan") for(const check of layer.checks?.rules??[]){
      origin("checks."+check.id,source);
      rules.push({...check,required:true});
    }
    if(source==="plan" && layer.complete?.enabled===false) continue;
    for(const value of layer.complete?.require??[]){
      const field=(source==="plan"?"settings":source+".constraints")+".complete.require";
      need(value!=="delivery"||graph.settings.delivery.strategy!=="none",field+" / settings.delivery.strategy");
      if(!obligations.complete.includes(value)) obligations.complete.push(value);
      origin("complete."+value,field);
    }
  }
  // planChecks пока принимает строки. Кодируем пары без потери типа и неоднозначных разделителей.
  const encode=row=>row.scenarios?{...row,scenarios:row.scenarios.map(v=>JSON.stringify(typeof v==="string"?v:{delta:v.delta,scenario:v.scenario}))}:row;
  // Перенос правила проверяется парой дельт. Наличие согласованной пары
  // или absenceCheck обязательно проверит compareDeltas перед активацией.
  const plan={...graph,requirements:graph.requirements?.filter(d=>d.operation!=="REMOVED"||d.absenceCheck)};
  const combined=planChecks({plan,checks:(graph.checks??[]).map(encode),rules:rules.map(encode)});
  if(combined.conflictId){
    const paths=[];
    function locate(rows,path){
      const index=rows?.findIndex(row=>row.id===combined.conflictId);
      if(index>=0) paths.push(path+"["+index+"]");
    }
    locate(graph.checks,"graph.checks");
    locate(declared,"declarations.checks");
    for(const [source,layer] of layers) locate(layer.checks?.rules,source+".constraints.checks.rules");
    need(false,paths.join(" / "),"CHECK_CONFLICT");
  }
  if(combined.status!=="READY") return {status:combined.status,reasons:combined.reasons};
  obligations.checks=combined.selected.map(row=>{
    if(graph.settings.checks.policy==="strict") row.required=true;
    if(row.scenarios) row.scenarios=row.scenarios.map(v=>JSON.parse(v));
    return row;
  });
  return {status:"READY",value:obligations};
}

// Прочитанные определения не могут быть объявлены внутри YAML в обход проверок файлов.
const definitions=new WeakMap();
export function registerDeclarations(project,rows,client,checkFile){
  const checksById=new Map(),edges=new Map();
  function add(kind,row,path) {
    if(!record(row)||!validId(row.id)) throw Error(path);
    const {id,...fields}=row;
    if(edges.has(id)) throw Object.assign(Error(path+" — "+id),{code:"DECLARATION_CONFLICT"});
    if(kind==="checks"){
      edges.set(id,[]);
      for(const file of fields.files??[]) checkFile?.(file);
      checksById.set(id,{id,...fields});
    }else{
      if(Object.keys(fields).length!==1||!ids(fields.checks,path+".checks")||!fields.checks.length) throw Error(path);
      edges.set(id,fields.checks);
    }
  }
  for(const {kind,row,path} of rows) add(kind,row,path);
  // Определения клиента уже прочитаны доверенным приложением. Они
  // дополняют тот же граф, не могут заменять ID и менять пути проекта.
  if(client!==undefined) {
    if(!record(client)) throw Error("policy.declarations");
    for(const [kind,rows] of Object.entries(client)) {
      if(!["checks","rules"].includes(kind)||!Array.isArray(rows)) throw Error("policy.declarations."+kind);
      for(const row of rows) add(kind,row,"policy.declarations."+kind);
    }
  }
  if(cycles(edges).length) throw Object.assign(Error("declarations.rules"),{code:"DECLARATION_CYCLE"});
  for(const refs of edges.values()) for(const id of refs){
    if(!checksById.has(id)) throw Object.assign(Error(id),{code:"DECLARATION_DEPENDENCY"});
    checksById.get(id).required=true;
  }
  const declared=[...checksById.values()];
  need(checks(declared,"declarations.checks"),"declarations.checks");
  definitions.set(project,{digest:digest(project.declarations??{}),declared,client:digest([client])});
}

/**
 * @param {import("./types.js").ProjectConfig} project
 * @param {import("./types.js").StageGraph|undefined} saved
 * @param {import("./types.js").StageGraphPatch} [patch]
 * @param {import("./types.js").Constraints} [client]
 * @param {string} [planId]
 * @returns {import("./types.js").CoreOperationResult<import("./types.js").EffectiveSettings>}
 */
export function resolveCandidate(project,saved,patch={},client={},planId){
  return resolve(project,saved,patch,client,graph=>validateStageGraph(graph,planId));
}

function resolve(project,saved,patch,client,validate){
  try{
    checkMigration(policyMigration(patch?.settings,"graph.settings")??policyMigration(client,"client.constraints"));
    validateProjectConfig(project);
    validateClientConstraints(client);
    if(saved!==undefined) validateSavedGraph(saved);
    const {graph,sources}=compose(saved,project.defaults??{},patch);
    validate(graph);
    const definitionsForProject=definitions.get(project);
    if(project.declarations&&definitionsForProject?.digest!==digest(project.declarations))
      return {status:"UNKNOWN",reasons:[{code:"DECLARATION_REQUIRED",message:"project.declarations"}]};
    const layers=[["project",project.constraints??{}],["client",client],["plan",graph.settings]];
    const result=obligationsFor(graph,layers,definitionsForProject?.declared??[]);
    if(result.status!=="READY") return result;
    const obligations=result.value;
    const resolvedReview=resolveReview(layers,obligations);
    const settings=resolvedReview?{...graph.settings,review:resolvedReview}:graph.settings;
    return {status:"READY",value:structuredClone({graph,type:graph.type,settings,sources,obligations,
      coordination:project.coordination&&{leaseSeconds:1800,exclusivity:"task",...project.coordination}})};
  }catch(error){
    const path=ciField(patch?.settings,"graph.settings")??ciField(saved?.settings,"saved.settings")??
      (!saved?ciField(project?.defaults,"project.defaults"):undefined);
    if(path && error.message==="settings.delivery.strategy") return requireCI(path);
    return {status:"BLOCKED",reasons:[{code:error.code??"INVALID_SETTINGS",message:error.message}]};
  }
}
export function measureSize(effective,kind,actual,allowed){
  const rule=effective.settings.execution.size?.[kind],limit=effective.obligations.limits[kind];
  const fail=(status,code)=>({status,reasons:[{code,message:"execution.size."+kind}]});
  if(limit!==undefined&&count(actual)&&actual>limit) return fail("BLOCKED","SIZE_LIMIT");
  if(rule?.mode==="custom"&&allowed===false) return fail("BLOCKED","SIZE_CUSTOM");
  if(limit!==undefined&&!count(actual)) return fail("UNKNOWN","SIZE_UNKNOWN");
  if(rule?.mode==="custom"&&allowed!==true) return fail("UNKNOWN","SIZE_CUSTOM");
  const warning=rule?.mode==="warn"&&(!count(actual)||actual>rule.limit);
  return {status:"READY",value:{warnings:warning?[count(actual)?"SIZE_LIMIT":"SIZE_UNKNOWN"]:[]}};
}

import {policyProof,checkAuthority,ciField,ciBinding,ciProposal,conditionsOf,requireCI} from "./policy.mjs";

/**
 * @param {import("./types.js").ProjectConfig} project
 * @param {import("./types.js").StageGraph|undefined} saved
 * @param {import("./types.js").StageGraphPatch} [patch]
 * @param {import("./types.js").Constraints} [client]
 * @param {string} [planId]
 * @param {import("./types.js").ResolutionContext} [context]
 * @returns {import("./types.js").SettingsResolution}
 */
export function resolveSettings(project,saved,patch={},client,planId,context={}) {
  try {
    return resolvePublic(project,saved,patch,client,planId,context);
  } catch(error) {
    return {status:"BLOCKED",reasons:[{code:error.code??"INVALID_SETTINGS",message:error.message}]};
  }
}

function resolvePublic(project,saved,patch,client,planId,context) {
  const store=context.store??"main";
  if(project?.trustedPolicy && project.trustedPolicy!==context.trustedPolicy)
    return {status:"UNKNOWN",reasons:[{code:"TRUSTED_POLICY_REQUIRED",message:"project.trustedPolicy"}]};
  if(project?.extensions?.required?.some(id=>!context.extensions?.inspect(id)?.enabled))
    return {status:"UNKNOWN",reasons:[{code:"EXTENSION_REQUIRED",message:"project.extensions.required"}]};
  const prepared=definitions.get(project);
  if(prepared && prepared.client!==digest([context.declarations]))
    return {status:"UNKNOWN",reasons:[{code:"DECLARATION_REQUIRED",message:"policy.declarations"}]};
  if(context.declarations!==undefined && !prepared && !project?.declarations) {
    project={...project};
    registerDeclarations(project,[],context.declarations);
  }
  const policyHash=policyProof({extensions:context.extensions,openSpec:{store:{id:store}},projectBinding:{files:context.files,trustedPolicy:context.trustedPolicy},
    policy:{constraints:client,declarations:context.declarations}},project??{});
  if("authority" in context) {
    const refusal=checkAuthority({policyAuthority:()=>context.authority},policyHash);
    if(refusal) return refusal;
  }
  const result=resolveCandidate(project,saved,patch,client,planId);
  const path=ciField(patch?.settings,"graph.settings")??ciField(saved?.settings,"saved.settings")??
    (!saved?ciField(project?.defaults,"project.defaults"):undefined);
  if(result.status!=="READY") return result;
  const effective=result.value;
  const proof={policyHash,conditions:conditionsOf(effective)};
  if(!ciField(effective.settings)) return {...result,...proof};
  const subject=path??ciField(effective.settings);
  if(!text(context.proposalId)) return requireCI(subject);
  const binding=ciBinding({project:project.project,store,id:planId??context.proposalId},policyHash,effective);
  const ci=ciProposal(binding,context.proposalId,{saved,patch});
  if(context.confirmation!==ci.digest) return requireCI(subject,ci);
  return {...result,...proof,ci};
}
