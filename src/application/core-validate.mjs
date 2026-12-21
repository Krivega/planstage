import {readdirSync,realpathSync,statSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,relative,sep} from "node:path";
import {safe,stat} from "../config/roots.mjs";
import {read} from "../storage/transactions.mjs";
import {bindTasks} from "../kernel/document.mjs";
import {failure,sha256} from "../kernel/hash.mjs";
import {checkWorkStructure,expectedScenarios} from "../kernel/lifecycle.mjs";
import {configPath,invalidPolicy,parseProjectHeader,readBoundProject,strictYaml} from "../kernel/project.mjs";
import {checkAuthority,policyProof} from "../kernel/policy.mjs";
import {refusalOf} from "../kernel/refusal.mjs";
import {resolveSettings} from "../kernel/settings.mjs";
import {validateDeltas} from "./core-deltas.mjs";
import {checkOpenSpec} from "./core-openspec.mjs";
import {inspectSelection,trackVerified,verifiedStore,withSelectionSnapshot,temporaryDirectoryError} from "./core-root.mjs";

const ok={status:"READY",reasons:[]};
const changesPath="openspec/changes";
const unavailable=()=>failure("SOURCE_UNAVAILABLE","UNKNOWN","Не удалось прочитать материалы проекта.");

function located(result,path,change) {
  const {status,reasons}=result;
  return {status,reasons:reasons.map(reason=>({
    code:reason.code,message:reason.message,status,path:reason.path??path,...(change&&{change})
  }))};
}

// Профиль доверенного клиента может только добавить отказ. Данные в YAML
// и в JSON команды не определяют ни профиль, ни подтверждения предложения.
function profile(check,input) {
  try {
    const result=check(structuredClone(input));
    if(result?.status==="READY") return ok;
    if(["BLOCKED","UNKNOWN"].includes(result?.status) &&
        ["code","message","path"].every(key=>typeof result[key]==="string" && result[key]))
      return {status:result.status,reasons:[result]};
  } catch { /* Отказ приложения не является результатом структурной проверки. */ }
  return failure("VALIDATION_PROFILE","UNKNOWN","Не удалось проверить правила проекта.");
}

function settings(options,project,graph,id,context={}) {
  const {extensions,projectBinding,policy}=options;
  const {storeId,files,trustedPolicy}=projectBinding;
  const refusal=checkAuthority(options,policyProof(options,project));
  if(refusal) return refusal;
  return resolveSettings(project,graph,{},policy?.constraints,id,{
    store:storeId,files,trustedPolicy,extensions,declarations:policy?.declarations,
    ...("authority" in context && {authority:context.authority}),
    proposalId:context.proposalId,confirmation:context.confirmation
  });
}

async function validateChange(options,project,snapshot,id) {
  const dir=changesPath+"/"+id+"/",graphPath=dir+"stages.yaml";
  let path=dir+".openspec.yaml";
  const result=await inspectSelection(options,snapshot,id,async context=>{
    const {binding,change}=context;
    path=graphPath;
    const raw=read(change,"stages.yaml");
    if(raw===null) return failure("GRAPH_REQUIRED");
    let saved;
    try {saved=strictYaml(raw,path);}
    catch {return failure("GRAPH_INVALID");}
    const proof=options.validation?.contexts?.get(id);
    const resolved=settings(options,project,saved,id,proof);
    if(resolved.status!=="READY") return resolved;
    const {graph,obligations}=resolved.value;

    // Пути пришли из проверенного списка файлов, маска apply.tracks может быть многофайловой.
    const taskFailure=result=>{
      const source=result.reasons[0]?.sourcePath;
      if(source) path=dir+source;
      return result;
    };
    const tracking=await trackVerified(context,{graphSha256:sha256(raw)});
    if(tracking.status!=="READY") return taskFailure(tracking);
    if(tracking.value.reply.state==="blocked") return failure("TASK_BLOCKED");
    const tasks=bindTasks(tracking.value.tasks,graph);
    if(tasks.status!=="READY") return taskFailure(tasks);
    const invalid=checkWorkStructure(graph,tasks.value);
    if(invalid) return invalid;

    path=dir+"specs";
    const deltas=await validateDeltas(context,{id,...graph},{moves:proof?.moves,retirements:proof?.retirements});
    if(deltas.status!=="READY") {
      const {area,code}=deltas.reasons[0];
      if(area) path=(["RULE_MISSING","RULE_OCCUPIED"].includes(code)?"openspec/":dir)+"specs/"+area+"/spec.md";
      else if(code==="SPEC_AREAS") path=dir+"proposal.md";
      else if(code==="ABSENCE_CHECK") path=graphPath;
      return deltas;
    }
    path=graphPath;
    const coverage=expectedScenarios(graph,deltas.value,obligations.checks);
    if(coverage.status!=="READY") return coverage;
    if(!options.validation?.change) return ok;
    const files=new Map(tracking.value.files.map(({path})=>[path,read(change,path)]));
    return profile(options.validation.change,{id,graph,schema:binding.schema,taskFormat:binding.taskFormat,
      tasks:tasks.value,files});
  });
  return located(result,path,id);
}

function archiveFiles(dir) {
  const files=new Map();
  if(stat(dir)?.isDirectory()) for(const file of readdirSync(dir,{recursive:true})) {
    const info=statSync(join(dir,file));
    if(info.isFile()) files.set(file.split(sep).join("/"),info.size);
  }
  return files;
}

async function validateSelection(options,project,dir,snapshot) {
  const folder=join(dir,"changes");
  const configFile=stat(join(dir,"config.yaml"))||!stat(join(dir,"config.yml"))?"openspec/config.yaml":"openspec/config.yml";
  const info=stat(folder);
  if(info && !info.isDirectory()) return located(failure("CHANGE_PATH"),changesPath);
  const changes=info?readdirSync(folder,{withFileTypes:true})
    .filter(row=>row.isDirectory() && row.name!=="archive").map(row=>row.name).sort():[];
  const installed=await checkOpenSpec();
  if(installed.status!=="READY") return located(installed,configFile);
  const selection=await inspectSelection(options,snapshot,undefined,config=>{
    if(!options.validation?.project) return ok;
    return profile(options.validation.project,{project,config,configFile,changes,archive:archiveFiles(join(folder,"archive"))});
  });
  if(selection.status!=="READY") return located(selection,configFile);
  const reasons=[];
  for(const id of changes) {
    const result=await validateChange(options,project,snapshot,id);
    reasons.push(...result.reasons);
  }
  const status=reasons.some(r=>r.status==="BLOCKED")?"BLOCKED":reasons.length?"UNKNOWN":"READY";
  return {status,reasons,checkedChanges:changes};
}

function readError(error,store) {
  const path=typeof error.path==="string" && error.path.startsWith(store+sep)?
    relative(store,error.path).split(sep).join("/"):"openspec";
  const change=/^openspec\/changes\/(?!archive\/)([^/]+)/.exec(path)?.[1];
  const refusal=refusalOf(error);
  const result=refusal && error.path?failure("OPENSPEC_BINDING","BLOCKED","Недопустимый тип файла "+path):refusal??unavailable();
  // Снимок мог прерваться на исходной спецификации до обхода графов.
  // В таком случае используем только наличие соответствующих путей черновиков.
  if(path.startsWith("openspec/specs/")) {
    try {
      const changes=readdirSync(safe(store,changesPath),{withFileTypes:true})
        .filter(row=>row.isDirectory() && row.name!=="archive" &&
          stat(safe(store,changesPath+"/"+row.name+"/"+path.slice("openspec/".length))))
        .map(row=>row.name).sort();
      if(changes.length) return {status:result.status,reasons:changes.flatMap(id=>located(result,path,id).reasons)};
    } catch { /* Если каталог тоже недоступен, сохраняем исходную ошибку. */ }
  }
  return located(result,path,change);
}

async function validate(options) {
  const {root}=options;
  if(root!==realpathSync(root)) return located(failure("PROJECT_BINDING"),configPath);
  let raw;
  try {raw=read(root,configPath);}
  catch(error) {return located(error.code?unavailable():failure("CONFIG_PATH"),configPath);}
  if(raw===null) return located(failure("PROJECT_MISSING","UNKNOWN"),configPath);
  let header;
  try {header=parseProjectHeader(raw);}
  catch(error) {return located(refusalOf(error)??failure(error.code??"CONFIG_INVALID"),configPath);}
  const projectBinding=options.projectBinding??{root,store:root,project:header.project,projectHash:sha256(raw)};
  if(options.project!==undefined && options.project!==projectBinding.project)
    return located(failure("PROJECT_BINDING"),configPath);
  const invalid=invalidPolicy(options.policy);
  if(invalid) return located(invalid,configPath);
  const {store,userSchemas,collections,expected}=options.openSpec??{};
  const local={...options,policy:structuredClone(options.policy),projectBinding,openSpec:{store,userSchemas,collections,expected}};
  const binding=await verifiedStore(local);
  const config=readBoundProject(local,binding);
  if(config.status!=="READY") return located(config,configPath);
  const defaults=settings(local,config.value);
  if(defaults.status!=="READY") return located(defaults,configPath);
  let temp;
  try {temp=realpathSync(tmpdir());}
  catch {throw temporaryDirectoryError();}
  if([root,binding.store].some(path=>temp===path || temp.startsWith(path+sep)))
    return located(failure("TEMP_UNAVAILABLE","UNKNOWN"),"openspec");
  return withSelectionSnapshot(binding.store,(dir,snapshot)=>validateSelection(local,config.value,dir,snapshot),
    error=>readError(error,binding.store));
}

export async function validateProject(options) {
  try {return {checkedChanges:[],...await validate(options)};}
  catch(error) {return {checkedChanges:[],...readError(error,options.root)};}
}
