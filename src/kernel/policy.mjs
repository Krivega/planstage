import {CoreRefusal} from "./refusal.mjs";
import {digest,failure} from "./hash.mjs";

// Единый отпечаток обязательных условий для доверенного StateClient и
// проверки локальных входов. Общие ID не зависят от пути рабочей копии.
/**
 * @param {import("./types.js").CoreOptions} options
 * @param {import("./types.js").ProjectConfig} project
 */
export function policyProof(options,project) {
  const {defaults,language,...policy}=project;
  // Учитываем не только ID, но и фактические версии доверенных
  // привязок и их зависимостей. Незадействованные модули сюда не входят.
  const authority=options.extensions?.authority(project.extensions?.required);
  return digest({policy,store:options.openSpec?.store?.id??"main",
    authority:authority?.modules.length?authority:undefined,
    definitions:options.projectBinding?.files,client:options.projectBinding?.trustedPolicy,
    constraints:options.policy?.constraints,declarations:options.policy?.declarations});
}

// Доверенную копию проверяющего кода и зависимости выбирает среда.
// Ни YAML ветки, ни данные команды не могут предоставить эту аттестацию.
export function checkAuthority(options,policyHash) {
  if(!("policyAuthority" in options)) return;
  let proof;
  try { proof=options.policyAuthority?.(); }
  catch { return failure("POLICY_SOURCE_UNKNOWN","UNKNOWN"); }
  if(proof?.checkerVerified!==true || proof.dependenciesVerified!==true ||
     !/^[a-f0-9]{64}$/.test(proof.policyHash)) return failure("POLICY_SOURCE_UNKNOWN","UNKNOWN");
  if(proof.policyHash!==policyHash) return failure("POLICY_CHANGED","BLOCKED","policyHash");
}

export function ciField(settings,path="settings") {
  for(const key of ["jobs","workflow"])
    if(settings?.delivery && Object.hasOwn(settings.delivery,key)) return path+".delivery."+key;
}

export function conditionsOf({graph,settings,obligations}) {
  // Источник значения (defaults или сохранённый план) при записи меняется.
  // Важны итоговое значение и состав графа, включая условия отдельных связей.
  return digest({graph,settings,obligations});
}

export function ciBinding(stamp,policyHash,effective) {
  const {project,store,id,generation,revision}=stamp;
  return {contract:"source-sha-v1",project,store,id,generation,revision,policyHash,conditions:conditionsOf(effective)};
}

export function ciProposal(binding,proposalId,snapshot) {
  const subject={...binding,proposalId,snapshot:digest(snapshot)};
  return {...subject,digest:digest(subject)};
}

export function requireCI(path,ci) {
  return {...failure("CORE_POLICY_MIGRATION_REQUIRED","BLOCKED",path),...(ci&&{ci})};
}

// Подтверждение предложения привязывается к поколению и редакции в
// регистрируемом снимке. Сам снимок становится действующим только при CAS.
export function confirmProposal(choice,stamp,operationId,snapshot,previous) {
  const {effective,input,policy}=choice;
  const path=ciField(effective.settings,"graph.settings");
  if(!path) return;
  const binding=ciBinding(stamp,policy,effective);
  if(previous && digest(previous)===digest(binding)) {
    choice.ciConfirmation=binding;
    return;
  }
  const {ciConfirmation,...request}=input;
  const ci=ciProposal(binding,operationId,{request,snapshot});
  if(ciConfirmation!==ci.digest) throw new CoreRefusal(requireCI(path,ci),path);
  choice.ciConfirmation=binding;
}
