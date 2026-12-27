import {copyCoreOptions,stateRefusal} from "./core.mjs";
import {read} from "../storage/transactions.mjs";
import {digest,failure,sha256} from "../kernel/hash.mjs";
import {migration} from "../kernel/migration.mjs";
import {checkAuthority,policyProof} from "../kernel/policy.mjs";
import {configPath,invalidPolicy,parseProjectHeader,readBoundProject,strictYaml} from "../kernel/project.mjs";
import {safe,stat} from "../config/roots.mjs";
import {workIdentity} from "../kernel/decision/authority.mjs";
import {validPointer} from "./core-root.mjs";
import {localRebind} from "../kernel/local-rebind.mjs";
import {inspectRebindHistory} from "../kernel/revisions.mjs";

const warning="До применения остановите работу с другими копиями и сверьте журнал. Целостность не доказывает актуальность копии.";

// Внутри блокировки нельзя ждать OpenSpec или вызывать внешние службы.
// Читаем только сведения о выборе хранилища в уже проверенных каталогах.
function storeInputs(root,store,trust) {
  function yaml(raw) {
    const data=strictYaml(raw);
    if(!data || typeof data!=="object" || Array.isArray(data)) throw Error("OPENSPEC_BINDING");
    return data;
  }
  const configs=base=>["openspec/config.yaml","openspec/config.yml"].map(path=>read(base,path));
  const local=configs(store);
  if(local.some(raw=>raw!==null && yaml(raw).store!==undefined)) return;
  if(!trust) {
    if(stat(safe(root,".openspec-store"))) return;
    return digest(local);
  }
  const metadata=read(store,".openspec-store/store.yaml");
  if(!metadata || yaml(metadata).id!==trust.id || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(trust.id) ||
    !local.some(raw=>raw!==null)) return;
  const pointers=root===store?[]:configs(root);
  for(const raw of pointers) if(raw!==null) {
    const pointer=yaml(raw);
    if(pointer.store!==undefined && (!validPointer(pointer.store,trust) || pointer.presets!==undefined)) return;
  }
  return digest({store,metadata,local,pointers,checkout:trust.checkout});
}

export function scopeFor(options,action="local-rebind") {
  const {root,project,openSpec,actor,extensions}=options;
  const legacy=migration(options)??extensions?.migration??invalidPolicy(options.policy);
  if(legacy) return legacy;
  if(["migration","legacyAdmission","confirmOwner","resolveAssignee","commitTransfer","registry"].some(key=>options[key]!==undefined))
    return failure("UNSUPPORTED_FORMAT");
  if(options.source!==undefined || options.shared || options.acceptedPolicy || options.identify ||
    options.identitySource!==undefined && options.identitySource!=="local" || extensions?.provider("identity") ||
    extensions?.provider("registry")) return failure("LOCAL_REQUIRED");
  const local=structuredClone(actor);
  if(!local?.session || local.source!==undefined && local.source!=="local") return failure("SESSION_REQUIRED","UNKNOWN");
  const raw=read(root,configPath);
  if(raw===null) return failure("PROJECT_MISSING","UNKNOWN");
  const projectHash=sha256(raw);
  const binding=options.projectBinding??{root,store:root,project:parseProjectHeader(raw).project,projectHash};
  if(project!==undefined && project!==binding.project) return failure("PROJECT_BINDING");
  const who=workIdentity(local,{stamp:binding,now:new Date().toISOString(),identitySource:options.identitySource,
    server:options.identityServer},action);
  if(who.status!=="READY") return who;
  const context={...options,projectBinding:binding};
  const config=readBoundProject(context,{root,store:openSpec?.store?.path??root,storeId:openSpec?.store?.id});
  if(config.status!=="READY") return config;
  const storeHash=storeInputs(root,binding.store,openSpec?.store);
  if(!storeHash) return failure("OPENSPEC_BINDING");
  const {coordination}=config.value;
  if(coordination && coordination.registry!=="local") return failure("LOCAL_REQUIRED");
  const required=[...extensions?.required()??[],...config.value.extensions?.required??[]];
  if(required.some(id=>!extensions?.inspect(id)?.enabled))
    return failure("EXTENSION_REQUIRED","UNKNOWN");
  const policyHash=policyProof(context,config.value);
  const session=digest({identity:who.value,server:local.server,source:local.source,projectHash,storeHash,root});
  return checkAuthority(context,policyHash)??{status:"READY",
    value:{project:binding.project,store:binding.storeId??"main",storeId:binding.storeId,
      coordination,policyHash,projectHash,storeHash,session,...(action==="recover" && {binding,operator:who.value})}};
}

// Обычный bind уже открывает состояние. Здесь сначала сверяем только
// доверенные входы, затем повторяем проверку под блокировками хранилища.
/**
 * @param {import("../kernel/types.js").CoreOptions} options
 * @param {import("../kernel/types.js").LocalRebindRequest} request
 * @returns {import("../kernel/types.js").LocalRebindResult}
 */
export function rebindLocalRegistry(options,request) {
  const refuse=({status,reasons})=>({version:1,status,reasons,nextActions:[]});
  try {
    const invalid=stateRefusal(options);
    if(invalid) return refuse(invalid);
    if(!request || ![Object.prototype,null].includes(Object.getPrototypeOf(request)) ||
      !Object.hasOwn(request,"mode")) return refuse(failure("INVALID_REQUEST"));
    const input={...request};
    const keys=input.mode==="apply"?["mode","digest","confirm"]:["mode"];
    if(Object.keys(input).some(k=>!keys.includes(k))) return refuse(failure("INVALID_REQUEST"));
    const context=copyCoreOptions(options);
    const checked=scopeFor(context);
    if(checked.status!=="READY") return refuse(checked);
    const scope=checked.value;
    const verify=()=>digest(scopeFor(context))===digest(checked);
    const result=localRebind(context.root,{...scope,verify},input,inspectRebindHistory);
    if(result.status!=="READY") return refuse(result);
    const {version:projectVersion,...receipt}=result.value;
    return {version:1,status:"READY",reasons:[],nextActions:[],warning,project:scope.project,store:scope.store,
      policyHash:scope.policyHash,projectVersion,...receipt};
  } catch {return refuse(failure("STATE_UNAVAILABLE","UNKNOWN"));}
}
