import {finishedResults} from "../kernel/decision/basis.mjs";
import {digest,failure} from "../kernel/hash.mjs";
import {CoreRefusal} from "../kernel/refusal.mjs";
import {bindParts,collectParts,deliveryParts,verifyParts,dependencyMembers,dependencyContext} from "../kernel/decision/delivery.mjs";
import {outcomeParts} from "../kernel/decision/acceptance.mjs";
import {compareDecisionTimes,own} from "../kernel/decision/common.mjs";
import {withAncestors} from "../kernel/decision/obligations.mjs";
import {waitKey,waitUnits} from "../kernel/decision/links.mjs";
import {includedCarrier} from "../kernel/settings.mjs";

export const deliveryGuard=Symbol("deliveryGuard");
const clock=options=>(options.now?.()??new Date()).toISOString();

async function absent(options,request) {
  const prior=await read(options,{...request,now:clock(options)});
  if(prior.status==="READY") throw new CoreRefusal(failure("PLAN_REPUBLICATION_REQUIRED"));
  if(prior.status!=="BLOCKED"||!["DELIVERY_MISSING","MR_NOT_MERGED"].includes(prior.reasons[0].code))
    throw new CoreRefusal(prior);
}

function value(result) {
  if(result.status!=="READY") throw new CoreRefusal(result);
  return result.value;
}

async function read(options,request) {
  const unknown=failure("DELIVERY_UNAVAILABLE","UNKNOWN");
  try {
    const reply=structuredClone(await options.deliverySource(structuredClone(request)));
    if(reply?.status==="READY" && reply.value?.observation?.kind==="delivery") return reply;
    if(["BLOCKED","UNKNOWN"].includes(reply?.status)) {
      const code=reply.reasons?.[0]?.code;
      return {...failure(/^[A-Z][A-Z_0-9]{0,62}$/.test(code)?code:"DELIVERY_UNAVAILABLE",reply.status),
        ...(reply.integrated && {integrated:reply.integrated})};
    }
  } catch { /* Сведения транспорта могут содержать ключи доступа. */ }
  return unknown;
}

function requestFor(plan,part,target) {
  const {stamp,policyHash:policyDigest,now}=plan;
  const {provider,rule,basis,id,units,results,from,position,materials}=part;
  return {role:"delivery",stamp,policyDigest,now,target,provider,server:rule.server,basis,part:id,
    units,results,from,position,jobs:rule.jobs,workflow:rule.workflow,
    ...(materials && target===part.targets[0] && {materials})};
}

// При самостоятельной сверке нужен именно MR этапа, даже если у него
// нет зависимостей. При допуске потребителя берём тот же снимок, что и
// для проверки зависимостей, включая любой отказ источника.
export async function observeResultDelivery(options,plan,unit) {
  const {graph}=plan.effective;
  const rule=graph.settings.delivery;
  const stage=graph.units.find(row=>row.id===unit);
  if(rule.strategy!=="stage" || rule.provider!=="gitlab" || rule.epic || rule.targets?.length ||
      stage?.kind!=="stage" || stage.parent || graph.units.some(row=>row.parent===unit))
    return failure("RESULT_DELIVERY_UNSUPPORTED");
  const selected=deliveryParts(graph,unit);
  if(selected.status!=="READY") return selected;
  const [part]=bindParts(plan,selected.value);
  if(selected.value.length!==1 || part.id!==unit || part.units.length!==1 || part.units[0]!==unit ||
      part.results.length!==1 || part.results[0]!==unit || part.targets.length!==1)
    return failure("RESULT_DELIVERY_UNSUPPORTED");
  if(!part.basis) return failure("DELIVERY_BASIS","UNKNOWN");
  const [target]=part.targets;
  let facts=plan.deliveryFacts;
  if(!facts) {
    if(!options.deliverySource) return failure("DELIVERY_UNAVAILABLE","UNKNOWN");
    const result=await read(options,{...requestFor(plan,part,target),now:clock(options)});
    if(result.status!=="READY") return failure(result.reasons[0].code,result.status);
    const {head,observation}=result.value;
    if(observation.part!==unit || observation.target!==target) return failure("DELIVERY_MISMATCH");
    facts={targetHeads:{[target]:head},evidence:[observation]};
  }
  const denied=own(facts.deliveryFailures,unit);
  if(denied) return denied;
  const verified=verifyParts([{...part,now:clock(options),heads:facts.targetHeads}],facts.evidence);
  if(verified.status!=="READY") return verified;
  const [{basis,source:provider,server,id:mr,author,input,output,head:targetHead,observation}]=verified.value;
  const {project,expiresAt,method}=facts.evidence.find(row=>row?.kind==="delivery" && !row.superseded &&
    row.part===unit && row.target===target);
  if(!["merge","fast-forward","squash","rebase"].includes(method) ||
    method==="fast-forward" && input!==output) return failure("DELIVERY_MISMATCH");
  if(project!==part.project) return failure("DELIVERY_PROJECT","UNKNOWN");
  if(!/^[1-9]\d*$/.test(mr) || !Number.isSafeInteger(Number(mr))) return failure("DELIVERY_MISMATCH");
  if(author!==author.trim()) return failure("DELIVERY_AUTHOR","UNKNOWN");
  return {status:"READY",value:{basis,project,provider,server,mr,author,input,output,target,targetHead,
    observation,...(expiresAt!=null && {expiresAt})}};
}

// Отдельная публикация связывает именно предлагаемый замысел (включая
// stages.yaml), а не номер предыдущей редакции или текущее состояние флажков.
async function planPublication(options,request) {
  const result=await read(options,{...request,now:clock(options)});
  if(result.status!=="READY") throw new CoreRefusal({...result,publicationRequest:request});
  const {observation,head}=result.value;
  const {provider,target,stamp,part:id}=request;
  const part={...request,id,targets:[target],heads:{[target]:head},project:stamp.project,
    now:clock(options),rule:{provider:provider==="mr"?observation.source:provider}};
  const [proof]=value(verifyParts([part],[observation]));
  const {source,input,output,server}=proof;
  return {source,input,output,server,id:proof.id,target,basis:proof.basis};
}

export async function revisionPublication(options,candidate,current,stamp,events) {
  const {effective,policy,editing}=candidate;
  if(editing) return;
  const {publication,target}=effective.settings.planning??{};
  if(current.status==="active" && current.effective.settings.planning?.publication==="included" &&
      publication==="included") {
    const graph=current.effective.graph;
    const id=includedCarrier(graph);
    const carrier=value(deliveryParts(graph)).find(part=>part.id===id);
    const results={};
    for(const event of events) {
      if(event.type==="revise") for(const unit of event.invalidated?.units??[]) delete results[unit];
      if(event.type==="finish") results[event.unit]=event.result;
    }
    const previous={stamp:current.stamp,effective:current.effective,results,policyHash:current.policy,now:candidate.now};
    const [part]=bindParts(previous,[carrier]);
    if(part.basis) {
      const request=requestFor(previous,part,part.targets[0]);
      // Достаточно факта слияния. Новый CI не отменяет прежнюю публикацию.
      const {jobs,workflow,now,...unpublished}=request;
      await absent(options,unpublished);
      return {unpublished};
    }
  }
  if(!["git","mr"].includes(publication)) return;
  const request={role:"plan",stamp,policyDigest:policy,provider:publication,target,part:"@plan",
    units:[],results:[],materials:stamp.intent,basis:digest({stamp,policy,publication,target})};
  return {request,proof:await planPublication(options,request)};
}

export async function checkPublicationProof(options,publication) {
  if(!publication) return;
  const verify=async()=>{
    if(publication.unpublished) return absent(options,publication.unpublished);
    if(digest(await planPublication(options,publication.request))!==digest(publication.proof))
      throw new CoreRefusal(failure("PLAN_PUBLICATION_CHANGED"));
  };
  await verify();
  if(options[deliveryGuard]) options[deliveryGuard].verify=verify;
}

function requiredParts(plan,all) {
  if(all) return outcomeParts(plan);
  // Связь может вернуться к другому этапу исходного плана. Собираем
  // только его поставки, внешние факты по-прежнему даёт поставщик.
  const {links,suppliers}=dependencyContext(plan);
  const parts=new Map(),pending=[[plan,plan.unit]],seen=new Set();
  for(const [owner,id] of pending) {
    if(!Array.isArray(owner.units)) continue;
    const lineage=withAncestors(owner,[id]);
    for(const edge of links.get(waitKey(owner.stamp))?.values()??[]) {
      if(seen.has(edge)||edge.from.revision!==owner.stamp.revision) continue;
      // Неполную ветвь оценит допуск конкретного узла. Не прерываем
      // сбор наблюдений по соседним задачам при отсутствии привязки.
      if(id && edge.from.kind!=="plan") {
        let consumers;
        try {consumers=waitUnits(owner,edge.from);}
        catch {continue;}
        if(!consumers.some(u=>lineage.has(u.id))) continue;
      }
      seen.add(edge);
      const supplier=suppliers.get(waitKey(edge.to.key));
      if(!supplier?.effective?.graph||supplier.stamp.revision!==edge.to.revision) continue;
      if(edge.condition==="delivered" && supplier===plan) collectParts(parts,edge.parts??[]);
      for(const member of dependencyMembers(supplier,edge)) {
        pending.push([supplier,member]);
        if(plan[finishedResults] && supplier===plan && owner===plan && edge.source==="local" &&
          Object.hasOwn(plan[finishedResults],member) && plan.facts.unsynced.includes(member) && ["done","delivered"].includes(edge.condition)) {
          const selected=deliveryParts(plan.effective.graph,member);
          if(selected.status==="READY" && selected.value.length===1 && selected.value[0].id===member) {
            (plan.localDependencies??=new Set()).add(member);
            collectParts(parts,selected.value);
          }
        }
      }
    }
  }
  return [...parts.values()];
}

export async function observeDeliveries(options,plan,purpose,recordIntegrated) {
  const rule=plan.effective.settings.delivery;
  if((!options.deliverySource && !recordIntegrated) || ["manual","none"].includes(rule.strategy) || purpose==="verify") return;
  const all=purpose==="complete"||purpose==="delivery";
  const parts=bindParts(plan,requiredParts(plan,all));
  // Закрепляем только подтверждённую интеграцию. Отсутствие или сбой
  // CI не отменяет слияние, но по-прежнему запрещает закрытие.
  const pending=[],observed=[];
  function remember(part,target,head,rows) {
    if(!recordIntegrated || !rule.targets?.some(t=>t.id===target && t.afterIntegration && t.required)) return;
    const scoped={...part,targets:[target],heads:{[target]:head},materials:undefined};
    const verified=verifyParts([scoped],rows);
    if(verified.status!=="READY" && !verified.reasons.every(r=>/^(JOB|PIPELINE)_/.test(r.code))) return;
    const row=rows.find(r=>r?.kind==="delivery" && !r.superseded && r.part===part.id && r.target===target);
    if(row?.integrated===true) pending.push({part:part.id,target,row});
  }
  if(!options.deliverySource) {
    for(const part of parts) for(const target of part.targets)
      remember(part,target,options.outcomeFacts?.targetHeads?.[target]??part.heads?.[target],options.evidence??[]);
    if(pending.length) await recordIntegrated(pending,parts,options.evidence);
    return;
  }
  const successful=[];
  const fingerprint=({head,observation})=>digest({head,observation:{...observation,observedAt:undefined}});
  const targetHeads=Object.create(null),deliveryFailures=Object.create(null),evidence=[];
  for(const part of parts) {
    if(!part.basis) continue;
    for(const target of part.targets) {
      const request=requestFor(plan,part,target);
      const result=await read(options,request);
      const integrated=result.status==="READY"?result.value:result.integrated;
      if(integrated?.observation) {
        const row=integrated.observation;
        if(row.part!==part.id || row.target!==target) throw new CoreRefusal(failure("DELIVERY_MISMATCH"));
        observed.push(row);
        remember(part,target,integrated.head,[row]);
      }
      if(result.status!=="READY") delete result.integrated;
      if(result.status!=="READY") {
        if(deliveryFailures[part.id]?.status!=="BLOCKED") deliveryFailures[part.id]=result;
        continue;
      }
      const {head,observation}=result.value;
      if(Object.hasOwn(targetHeads,target)&&targetHeads[target]!==head)
        throw new CoreRefusal(failure("DELIVERY_HEAD_CHANGED","UNKNOWN"));
      targetHeads[target]=head;
      evidence.push(observation);
      successful.push({request,hash:fingerprint(result.value)});
    }
  }
  if(pending.length) await recordIntegrated(pending,parts,observed);
  const failures=Object.values(deliveryFailures);
  if(all && failures.length) throw new CoreRefusal(failures.find(r=>r.status==="BLOCKED")??failures[0]);
  // Условная запись не должна использовать отозванное за время работы
  // свидетельство. Новый снимок сравниваем после проверки доступа.
  if(options[deliveryGuard]) options[deliveryGuard].verify=async()=>{
    for(const {request,hash} of successful) {
      const current=value(await read(options,{...request,now:clock(options)}));
      const {observedAt,expiresAt}=current.observation;
      const now=clock(options);
      if(!(compareDecisionTimes(observedAt,now)<=0) ||
         expiresAt!=null && !(compareDecisionTimes(expiresAt,now)>0))
        throw new CoreRefusal(failure("DELIVERY_INCOMPLETE","UNKNOWN"));
      if(hash!==fingerprint(current)) throw new CoreRefusal(failure("OBSERVATION_STALE"));
    }
  };
  plan.deliveryFacts={targetHeads,deliveryFailures,evidence};
  Object.assign(plan.facts,plan.deliveryFacts);
}

export function evidenceFor(options,plan) {
  const rows=options.evidence??[];
  return plan.deliveryFacts?[...rows.filter(r=>r.kind!=="delivery"),...plan.deliveryFacts.evidence]:rows;
}
