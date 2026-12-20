import {branch} from "../core/strategy.js";
import {closureSettings} from "./settings.mjs";
import {publicationIdentity} from "./recovery.mjs";
import {stat} from "../config/roots.mjs";
import {apply as install,bindDirectories,bundledSkill} from "../storage/setup.mjs";
import {read} from "../storage/transactions.mjs";
import {digest,sha256,failure} from "./hash.mjs";

const directories={
  codex:".agents/skills","codex-desktop":".agents/skills",claude:".claude/skills",
  cursor:".cursor/skills",copilot:".github/skills",gemini:".gemini/skills",
  opencode:".opencode/skills",universal:"skills"
};
const ready=()=>({version:1,status:"READY",reasons:[]});
export function list() {
  const clients=Object.entries(directories).map(([id,dir])=>({
    id,path:dir+"/planstage/SKILL.md",discovery:"UNKNOWN",execution:"UNKNOWN"
  }));
  return {...ready(),clients};
}
const migration={plan:["propose","continue"],planning:["planstage-planning"],implement:["next","context","begin","finish"],
  review:["review"],revise:["revise"],complete:["complete","receipt"],"verify-change":["checks","verify"]};

function exportSkill(directory,input,write) {
  const ids=input?.clients;
  const clients=Array.isArray(ids)?list().clients.filter(c=>ids.includes(c.id)):[];
  if(!clients.length||clients.length!==ids.length||
    Object.keys(input).some(k=>k!=="clients"&&k!=="digest"))
    return failure("CLIENT_SELECTION","BLOCKED","Укажите клиентов из списка без повторов.");
  if(write&&!input.digest) return failure("PREVIEW_REQUIRED");
  try {
    if(!stat(directory)?.isDirectory()) return failure("CLIENT_ROOT");
    const paths=[...new Set(clients.map(c=>c.path))];
    const parents=new Set();
    for(const path of paths) {
      const parts=path.split("/");
      for(let i=1;i<parts.length;i++) parents.add(parts.slice(0,i).join("/"));
    }
    const {root,dirs,bindings,check}=bindDirectories(directory,[...parents]);
    const text=bundledSkill("planstage");
    const inputs=new Map();
    const files=paths.map(path=>{
      const before=read(root,path);
      inputs.set(path,before);
      const action=before===null?"create":before===text?"unchanged":"conflict";
      return {path,action,before:before===null?null:sha256(before),after:sha256(text)};
    });
    if(files.some(file=>file.action==="conflict"))
      return {...failure("CLIENT_CONFLICT","BLOCKED","Сохраните отличающийся файл и сверьте его с пакетом."),clients,files};
    const mappings=Object.entries(migration).map(([from,actions])=>({from,actions,separate:from==="planning"}));
    const conflicts=[];
    for(const target of paths) for(const {from} of mappings) {
      const path=target.replace(/planstage\/SKILL.md$/,"planstage-"+from+"/SKILL.md");
      const prior=read(root,path);
      if(prior!==null && prior!==bundledSkill(from)) conflicts.push({path,action:"preserve",before:sha256(prior)});
    }
    const view=digest({bindings,clients,dirs,files,mappings,conflicts});
    if(write) {
      if(input.digest!==view) return failure("STALE_PREVIEW");
      const changes=files.filter(f=>f.action==="create").map(({path})=>({path,before:null,after:text}));
      install(root,dirs,changes,inputs,check);
    }
    return {...ready(),clients,dirs,files,mappings,conflicts,digest:view,applied:write};
  } catch {
    return failure("CLIENT_PATH","BLOCKED","Проверьте пути и доступ к файлам, затем повторите просмотр.");
  }
}

export const preview=(root,input)=>exportSkill(root,input,false);
export const apply=(root,input)=>exportSkill(root,input,true);

// Сеанс удостоверяет клиент приложения. Часы и поколение принадлежат
// источнику состояния, фоновый таймер между вызовами CLI не нужен.
/**
 * @param {import("./types.js").StateClient} state
 * @param {import("./types.js").LeaseIdentity} identity
 * @returns {import("./types.js").RegistryClient}
 */
export function createRegistryClient(state,identity) {
  const registry=state.registry(identity);
  return Object.freeze({...registry,
    async maintain(command,activity) {
      const current=await registry.read();
      if(current.status!=="READY") return current;
      const {entries,now}=current.value;
      const held=entries.find(e=>e.leaseId===command.leaseId&&e.leaseGeneration===command.leaseGeneration&&
        e.session===identity.session&&e.actor===identity.actor&&e.workspace===identity.workspace);
      if(!held) return failure("LEASE_REQUIRED");
      if(now<held.renewAt||!(activity?.working===true||activity?.checking===true))
        return {status:"READY",value:held};
      return registry.transition({...command,action:"renew"});
    }
  });
}

// Проверяется и удаление. Пустая строка и отсутствие поля не означают
// подтверждённое отсутствие файла.
export function publicationEffects({before,after}) {
  const left=new Map(before.map(e=>[e.path,e.sha256]));
  const right=new Map(after.map(e=>[e.path,e.sha256]));
  return [...new Set([...left.keys(),...right.keys()])].sort()
    .map(path=>({path,before:left.get(path)??null,after:right.get(path)??null}));
}

const gitHash=v=>typeof v==="string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v);
const text=v=>typeof v==="string" && v.trim().length>0;
const externalHash=v=>typeof v==="string" && /^[0-9a-f]{64}$/.test(v);
const short=name=>name.replace(/^refs\/heads\//,"");

export function publicationBinding(options,settings) {
  const {publication:mode,target}=closureSettings(settings);
  const client=options.publication;
  if(mode==="local") return {status:"READY",value:{mode}};
  if(mode==="external") return text(client?.store)
    ? {status:"READY",value:{mode,target:client.store}}
    : failure("PUBLICATION_TARGET","UNKNOWN");
  if(!text(target)) return failure("PUBLICATION_TARGET","UNKNOWN");
  const route={mode,target};
  if(mode==="included") {
    const d=settings.delivery;
    const integration=["git","mr"].includes(d.epicMerge);
    if(!integration && d.strategy!=="plan") return failure("CLOSURE_CARRIER_REQUIRED");
    route.carrier=integration?"@integration":"plan";
    route.provider=integration?d.epicMerge:["gitlab","github"].includes(d.provider)?"mr":d.provider;
    if(integration) route.from=d.stageTarget;
    else if(settings.planning?.publication==="included") route.includesPlan=true;
  }
  if(mode==="mr" || route.provider==="mr") {
    const server=mode==="included"?settings.delivery.server:undefined;
    if(server!=null && client?.server!=null && server!==client.server) return failure("PUBLICATION_MISMATCH");
    route.server=server??client?.server;
    route.project=options.projectBinding?.project;
    if(!text(route.server) || !text(route.project)) return failure("PUBLICATION_TARGET","UNKNOWN");
  }
  return {status:"READY",value:route};
}

export function publicationRoute(options,settings) {
  const binding=publicationBinding(options,settings);
  if(binding.status!=="READY" || binding.value.mode==="local") return binding;
  const {mode,target}=binding.value;
  const base=mode==="external"?options.publication.base:
    options.outcomeFacts?.targetHeads?.[target]??options.workFacts?.targetHeads?.[target];
  if(!(mode==="external"?externalHash:gitHash)(base)) return failure("PUBLICATION_TARGET","UNKNOWN");
  return {status:"READY",value:{...binding.value,base}};
}

/**
 * @param {import("./types.js").PublicationClient} client
 * @param {import("./types.js").Request} request
 * @param {import("./types.js").ArchiveBundle} bundle
 * @param {import("./types.js").PublicationRoute} route
 * @param {string} [prior]
 * @param {(reference:string,binding?:string)=>Promise<void>} [savePending]
 * @param {string} [binding]
 * @returns {Promise<import("./types.js").CoreOperationResult<import("./types.js").Publication>>}
 */
export async function observePublication(client,request,bundle,route,prior,savePending,binding) {
  const unknown=()=>failure("PUBLICATION_UNKNOWN","UNKNOWN");
  const mismatch=()=>failure("PUBLICATION_MISMATCH");
  if(route.mode==="local") return mismatch();
  let response;
  try {
    response=structuredClone(await client?.observe?.(...structuredClone([request,bundle,route])));
  } catch { return unknown(); }
  if(response?.status!=="READY")
    return response?.status==="BLOCKED"?failure("PUBLICATION_REJECTED"):unknown();
  const row=response.value??{};
  const {reference,integrated,origin,target,base,head,merge,effects,complete,activeAbsent,diffVerified,
    server,project,iid,source,input,method,contentVerified}=row;
  const hash=route.mode==="external"?externalHash:gitHash;
  if(!text(reference)||!origin||!text(target)||!hash(base)) return unknown();
  if(prior && reference!==prior || digest(request)!==digest(origin) || target!==route.target || base!==route.base)
    return mismatch();
  if(row.revoked || row.reverted || row.replaced) return failure("PUBLICATION_REVOKED");
  if(row.stale || row.unavailable) return unknown();
  const mr=route.mode==="mr" || route.provider==="mr";
  const identity=mr?{server,project,iid,source,input}:route.mode==="included"?{input}:{};
  if(mr) {
    if(!text(server)||!text(project)||!Number.isSafeInteger(iid)||iid<1||!text(source)) return unknown();
    if(server!==route.server || project!==route.project || project!==request.expected.project ||
        !branch(short(source)) || short(source)===short(target) ||
        route.from && short(source)!==short(route.from)) return mismatch();
  }
  if((mr || route.mode==="included") && !gitHash(input)) return unknown();
  const key=publicationIdentity(identity);
  if(binding && binding!==key) return mismatch();
  // Запоминаем наблюдаемый MR даже при неполном комплекте. На следующем
  // чтении одна и та же ссылка не может прикрыть другой IID или исходный SHA.
  async function incomplete(result) {
    if(!prior && typeof integrated==="boolean")
      await savePending?.(reference,key);
    return result;
  }
  if(integrated!==true)
    return incomplete(integrated===false && row.rejected===true
      ? failure("PUBLICATION_REJECTED") : failure("PUBLICATION_PENDING","UNKNOWN"));
  if(row.rejected || head===base || merge===base) return mismatch();
  if(!hash(head) || (route.mode!=="external" || merge!==undefined) && !hash(merge) ||
    complete!==true || activeAbsent!==true || !Array.isArray(effects) ||
    digest(effects)!==digest(publicationEffects(bundle))) return incomplete(unknown());
  if(mr) {
    if(!["merge","fast-forward","squash","rebase"].includes(method)) return incomplete(unknown());
    if(method==="fast-forward" && merge!==input) return mismatch();
    if(["squash","rebase"].includes(method) && contentVerified!==true)
      return incomplete(failure("PUBLICATION_CONTENT",contentVerified===false?"BLOCKED":"UNKNOWN"));
  }
  if(route.includesPlan && (!row.materials || row.materials!==request.expected.intent))
    return incomplete(row.materials?failure("PLAN_PUBLICATION"):unknown());
  if(bundle.cancellation && row.unchangedSpecs!==bundle.cancellation.specs)
    return incomplete(row.unchangedSpecs?failure("PUBLICATION_CHANGED"):unknown());
  if(diffVerified!==true)
    return incomplete(failure("PUBLICATION_DIFF",diffVerified===false?"BLOCKED":"UNKNOWN"));
  return {status:"READY",value:{reference,integrated,origin,target,base,head,merge,...identity,
    ...(mr && {method,...(contentVerified===true && {contentVerified})}),effects,complete,activeAbsent,diffVerified,
    ...(route.includesPlan && {materials:row.materials}),
    ...(bundle.cancellation && {unchangedSpecs:row.unchangedSpecs})}};
}
