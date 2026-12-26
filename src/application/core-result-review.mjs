import {verificationKeys} from "../kernel/recovery.mjs";
import {digest} from "../kernel/hash.mjs";
import {checkReport,implementationReview} from "../kernel/decision/independent.mjs";
import {unitResult} from "../kernel/decision/axes.mjs";
import {compareDecisionTimes,text} from "../kernel/decision/common.mjs";
import {readResultHistory} from "../kernel/decision/result-history.mjs";
import {verifyCurrent} from "./core-change-files.mjs";
import {observeResultDelivery} from "./core-delivery.mjs";
import {resultFiles} from "./core-result-files.mjs";
import {checkResultRun,readResultRun} from "./core-result-run.mjs";

const missing=(row,code)=>({...row,accepted:false,missing:[code]});
const problem=result=>result.reasons[0].code;
const stable=value=>text(value) && value===value.trim();
const ok=value=>({status:"READY",value});

// Сетевые данные и журнал получаем до условной записи. На этом этапе
// запрос об отсутствии отчёта так же полезен, как положительное решение.
export async function resultInputs(options,work,unit) {
  const {plan}=work;
  const row={stamp:plan.stamp,unit,reason:"PROGRESS_UNKNOWN",paths:[],accepted:false};
  const refuse=code=>({refusal:missing(row,code)});
  if(!options.localResult) return refuse("RESULT_SOURCE_REQUIRED");
  const stage=plan.units.find(item=>item.id===unit);
  if(options.state.shared || plan.status!=="active" || !plan.origin || !plan.unsynced().includes(unit) ||
    !stage?.paths?.length) return refuse("RESULT_NOT_APPLICABLE");
  if(plan.stale.includes(unit)) return refuse("PROGRESS_CHANGED");
  if(verificationKeys(plan,{members:[unit],paths:stage.paths,pathsComplete:true}).length || plan.finishFacts.checking?.includes(unit) ||
    plan.finishFacts.working?.includes(unit)) return refuse("WORK_IN_PROGRESS");
  const history=await readResultHistory(options.state,work,unit);
  if(history.status!=="READY") return refuse(problem(history));
  const {finish,revisions}=history.value;
  row.finish={digest:finish.digest,result:finish.result,revision:finish.expected.revision};
  const delivery=await observeResultDelivery(options,plan,unit);
  if(delivery.status!=="READY") return refuse(problem(delivery));
  row.delivery=delivery.value;
  const run=await readResultRun(options,work,unit);
  return {row,finish,revisions,run};
}

function authorsFor(source,scope,known) {
  const proof=structuredClone(source.authors(structuredClone(scope)));
  if(proof?.authorsComplete!==true || !Array.isArray(proof.authors) || !proof.authors.every(stable) ||
    !known.every(id=>proof.authors.includes(id))) return;
  return {authorsComplete:true,authors:[...new Set(proof.authors)].sort()};
}

// Только локальные имена артефактов и идентификаторы. Ссылку во внешней
// системе разрешает приложение, не передавая в Core параметры доступа.
const reference=value=>stable(value) && /^[\p{L}\p{N}._/-]{1,256}$/u.test(value) &&
  value.split("/").every(p=>p && p!=="." && p!=="..");

export function resultDecision(options,work,inputs) {
  if(inputs.refusal) return inputs.refusal;
  const {plan,binding,choice}=work;
  const {row,finish,revisions,run}=inputs;
  const {unit,delivery}=row;
  const {project,input,output,targetHead}=delivery;
  const now=(options.now?.()??new Date()).toISOString();
  if(delivery.expiresAt!=null && !(compareDecisionTimes(delivery.expiresAt,now)>0))
    return missing(row,"DELIVERY_INCOMPLETE");
  const stage=plan.units.find(u=>u.id===unit);
  const progress=binding.root===binding.store?plan.tasks.map(t=>"openspec/changes/"+binding.id+"/"+t.sourcePath):[];
  const files=resultFiles(binding.root,stage.paths,progress,delivery,finish);
  if(files.status!=="READY") return missing(row,problem(files));
  const {result,head,tree,paths,manifests}=files.value;
  const scope={project,unit,input,output,targetHead,head,paths,manifests};
  const view={...row,paths,head,tree,manifests,origin:plan.origin};
  if(!paths.length || result===finish.result) return missing(view,"RESULT_NOT_APPLICABLE");
  if(run.status!=="READY") return missing(view,problem(run));
  const current=checkResultRun(options,work,run.value);
  if(current.status!=="READY") return missing(view,problem(current));
  const {operationId,verification,coverage}=current.value;
  view.runId=operationId;
  if(coverage.refuted.some(r=>r.violates===unit)) return missing(view,"CRITERION_REFUTED");
  const performed=unitResult(plan,unit,{...plan.finishFacts,coverage});
  if(performed.status!=="READY") return missing(view,problem(performed));
  const local={...plan,results:{...plan.results,[unit]:result}};
  let ordinary;
  const source=options.reviewSource && (target=>ordinary=structuredClone(options.reviewSource(target)));
  const review=implementationReview(local,unit,source);
  if(review.status!=="READY") return missing(view,problem(review));
  let authors;
  try {authors=authorsFor(options.localResult,scope,[delivery.author,finish.actor]);}
  catch {return missing(view,"REVIEW_AUTHORS_UNKNOWN");}
  if(!authors) return missing(view,"REVIEW_AUTHORS_UNKNOWN");
  const {stateVersion,...revision}=plan.stamp;
  const {id,store,generation}=revision;
  const target={project,store,id,generation,revision:revision.revision,kind:"implementation",scope:"stage",
    subject:unit,result,inputs:digest({domain:"local-result-v1",revision,policy:plan.policyHash,schema:choice.proof,
      origin:plan.origin,identity:plan.identity,finish:finish.digest,original:finish.result,revisions,delivery,scope,tree,
      stage,criteria:plan.finishFacts.criteria?.[unit],operationId,actor:verification.actor,binding:verification.localResult,
      checks:performed.value,observations:verification.result.observations.map(r=>r.integrity),authors})};
  view.target=target;
  let answer;
  const decision=checkReport(t=>answer=structuredClone(options.localResult.review(t)),target,authors);
  if(decision.status!=="READY") return missing(view,problem(decision));
  if([plan.identity.actor,options.actor.principal,finish.actor,finish.identity?.principal].includes(answer.reviewer.id))
    return missing(view,"REVIEW_SELF");
  if(ordinary?.reportId && ordinary.reportId===answer.reportId) return missing(view,"REVIEW_REUSED");
  if(!reference(answer.reportId) || !reference(answer.artifact)) return missing(view,"REVIEW_REFERENCE");
  // Источник отчёта тоже мог дождаться смены снимка или истечения срока.
  if(checkResultRun(options,work,run.value).status!=="READY" ||
    digest(resultFiles(binding.root,stage.paths,progress,delivery,finish))!==digest(files))
    return missing(view,"RESULT_CHANGED");
  const checkedAt=(options.now?.()??new Date()).toISOString();
  if(delivery.expiresAt!=null && !(compareDecisionTimes(delivery.expiresAt,checkedAt)>0))
    return missing(view,"DELIVERY_INCOMPLETE");
  if(!(compareDecisionTimes(answer.expiresAt,checkedAt)>0))
    return missing(view,"REVIEW_EXPIRED");
  return {...view,accepted:true,missing:[],reportId:answer.reportId,artifact:answer.artifact,expiresAt:answer.expiresAt,decisionDigest:digest(answer)};
}

export async function resultReview(options,work,unit) {
  const inputs=await resultInputs(options,work,unit);
  const control=await options.state.project();
  const decision=resultDecision(options,work,inputs);
  verifyCurrent(options,work.binding,work.snapshot,"before");
  if(control.value?.version!==work.view.projectVersion) return ok(missing({unit},"STALE_PROJECT"));
  // Адрес сервера и личные данные автора участвуют только в отпечатке.
  if(decision.delivery) {
    const {basis,project,provider,mr,input,output,target,targetHead}=decision.delivery;
    decision.delivery={basis,project,provider,mr,input,output,target,targetHead};
  }
  return ok(decision);
}
