import {refusalOf} from "../kernel/refusal.mjs";
import {migration} from "../kernel/migration.mjs";
import {evaluateOutcome} from "../kernel/decision/decide.mjs";
import {digest,failure} from "../kernel/hash.mjs";
import {observations,observationFailure} from "../kernel/project.mjs";
import {unconfirmedHook} from "../kernel/extensions.mjs";
import {workIdentity} from "../kernel/decision/authority.mjs";

// Через копии параметров проходит ссылка на последнее наблюдение этой
// операции. Предикат satisfies может быть новым замыканием с тем же JSON.
export const latestObservation=Symbol("latestObservation");

const ok={version:1,status:"READY",reasons:[]};
export function checkAccess(options) {
  return migration(options)??ok;
}

export async function clientOutcome(options,plan,evidence,action) {
  const access=checkAccess(options);
  return access.status==="READY"?evaluateOutcome(plan,evidence,action,options.reviewSource):access;
}

// Берём прогресс из проверенного состояния, а критерии из того же
// источника, что у finish. Внешние факты не могут убрать известное
// расхождение отметок со снимком или журналом.
export function outcomeSnapshot({plan},options,subject) {
  const {finishFacts={}}=options;
  const current=options[latestObservation]?.current;
  const {outcomeFacts={},workFacts={}}=current??options;
  const facts={...plan.facts,...outcomeFacts,...plan.deliveryFacts,criteria:finishFacts.criteria,stale:plan.facts.stale};
  if(current) {
    facts.suppliers=outcomeFacts.suppliers??workFacts.suppliers;
    facts.satisfies=outcomeFacts.satisfies??workFacts.satisfies;
  }
  return {...plan,subject,facts,intentFacts:options.revisionFacts};
}

// Доверенные сведения о допуске, источниках и результате существуют
// только на стороне клиента. Ключ запроса включает точную версию.
export async function accessFor(options,input,phase,stamp) {
  const legacy=migration(options);
  if(legacy) return legacy;
  const {project}=options.projectBinding??{};
  const {id=stamp?.id,action,unit,operationId}=input;
  let now;
  try {now=(options.now?.()??new Date()).toISOString();}
  catch {return failure("ACCESS_UNAVAILABLE","UNKNOWN");}
  const subject=input.subject;
  const scope={project,id,action,unit,subject,operationId,phase,now,stamp};
  let actor;
  try {
    actor=options.identify?await options.identify(structuredClone(scope)):options.actor;
    const legacyActor=migration({actor});
    if(legacyActor) return legacyActor;
    actor=structuredClone(actor);
    const permission=action==="progress"?"verify":action;
    const who=workIdentity(actor,{stamp:stamp??{project},now,identitySource:options.identitySource,
      server:options.identityServer},permission);
    if(who.status!=="READY") return who;
    const plan={project,id,generation:stamp?.generation,stamp,units:[],checks:[],requirements:[]};
    const revision=digest({project,id,stamp,policy:options.projectBinding?.projectHash});
    const request={...scope,plan,revision,actor,policy:options.policy??{}};
    const result={status:"READY",value:{...options,actor}};
    const row=options.observe?await options.observe(structuredClone(request)):
      options.observeMany?(await observations(options,project,actor,revision,[request]))[0]:{};
    const refusal=observationFailure(row,"ACCESS_UNAVAILABLE",request);
    if(refusal) return refusal;
    const facts=row.facts??row;
    if(action==="desktop") result.value.desktopFacts=facts;
    const access=checkAccess({actor,facts,action,operation:action,assignment:action==="desktop"});
    if(access.status!=="READY") return access;
    // Привязка — проверка допуска без внешней записи. Вызываем её и
    // при повторной сверке перед записью, уже после проверки права чтения.
    const {extensions,config}=options;
    if(extensions) {
      const hook=unconfirmedHook(extensions,action);
      if(hook) return failure("HOOK_REQUIRED","UNKNOWN",hook.id);
      const decision=await extensions.evaluate(action,request);
      if(decision.status!=="READY") return decision;
      // Последняя проверка могла отключить и ранее вызванный модуль.
      // inspect также проверяет доступность его зависимостей.
      const required=[...extensions.required(),...(config?.extensions?.required??[]),...decision.results.map(row=>row.id)];
      if(required.some(id=>!extensions.inspect(id).enabled)) return failure("EXTENSION_REQUIRED","UNKNOWN");
    }
    for(const key of ["revisionFacts","finishFacts","outcomeFacts","workFacts","evidence","archiveFacts","proofs"])
      if(Object.hasOwn(facts,key)) result.value[key]=facts[key];
    return migration(result.value)??result;
  } catch(error) {return refusalOf(error)??failure("ACCESS_UNAVAILABLE","UNKNOWN");}
}

// Внутренние запросы чтения относятся к тому же участнику, что и
// исходный запрос. Нельзя объединять части обзора, видимые разным людям.
export async function readAccess(options,input,stamp,phase="read") {
  const result=await accessFor(options,input,phase,stamp);
  if(result.status==="READY" && digest(result.value.actor)!==digest(options.actor))
    return failure("IDENTITY_CHANGED","UNKNOWN");
  return result;
}
