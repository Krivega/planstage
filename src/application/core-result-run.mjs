import {digest,failure} from "../kernel/hash.mjs";
import {latestResultRun,localRun,verificationStart} from "../kernel/events.mjs";
import {intactObservation} from "../kernel/decision/clients.mjs";
import {coverage} from "../kernel/planning/coverage.mjs";
import {outcomeSnapshot} from "./core-access.mjs";
import {coveragePlan} from "./core-extension-results.mjs";
import {resultHead} from "./core-result-files.mjs";
import {finishOrigin} from "./core-workspace.mjs";
import {requireChange} from "./core-change-files.mjs";

export function runBinding({binding,plan},snapshot) {
  const origin=finishOrigin(binding,plan.originWorkspace);
  requireChange(origin && origin===plan.origin,"WORKSPACE_CHANGED");
  const {checkInputs,build}=snapshot.facts;
  return {...resultHead(binding.root),origin,inputs:digest({checkInputs,build})};
}

const unknown=()=>failure("RESULT_RUN_REQUIRED","UNKNOWN");

function complete(row,input,actor) {
  const {report}=row;
  const manual=input.type==="manual" || row.source==="manual";
  if(!report?.passed || manual && report.performer!==actor.id ||
    (report.skipped??0)!==0 || (report.failed??0)!==0) return false;
  const {selected,executed}=report;
  return selected===undefined && executed===undefined ||
    Number.isSafeInteger(selected) && selected>0 && executed===selected;
}

// Повторная сверка не использует допуск прежнего исполнителя из workCoverage.
export function checkResultRun(options,work,run) {
  try {
    const {operationId,checks,verification}=run;
    const {observations}=verification.result;
    const snapshot=coveragePlan(outcomeSnapshot(work,options),{...options,operationId,mode:"final"});
    if(verification.actor!==digest(options.actor) || operationId!==options.localResult.runId ||
      digest(verification.localResult)!==digest(runBinding(work,snapshot))) return unknown();
    const current=[...options.finishFacts?.observations??[],...options.evidence??[]];
    const isolated=coverage(snapshot,observations);
    const latest=isolated.value??isolated.report;
    const assessment=current.length?coverage(snapshot,[...current,...observations]):isolated;
    const report=assessment.value??assessment.report;
    const required=checks.filter(id=>report?.required.includes(id));
    if(!required.length || required.some(id=>report.checks[id]!==true || latest?.checks?.[id]!==true ||
      verification.result.coverage?.checks?.[id]!==true ||
      !observations.some(row=>row.check===id && row.operationId===operationId &&
        row.input===snapshot.facts.checkInputs[id]?.key && complete(row,snapshot.facts.checkInputs[id],options.actor) &&
        digest(row.actor)===digest(snapshot.facts.checkInputs[id].actor)))) return unknown();
    return {status:"READY",value:{...run,coverage:report}};
  } catch {return unknown();}
}

export async function readResultRun(options,work,unit) {
  try {
    const {plan,events}=work;
    const latest=latestResultRun(events,plan.stamp,unit,options.localResult?.runId);
    if(latest.status!=="READY") return latest;
    const {expected,operationId,digest:hash,event,checks}=latest.value;
    const found=await options.state[localRun]({expected,operationId,digest:hash},unit,plan.stamp);
    if(found.status!=="READY") return unknown();
    const {phase,request,proof,events:[saved]}=found.value;
    const {verification}=request;
    const result=verification.result;
    if(phase!=="done" || proof?.verification || !result || result.inputsChanged || result.pendingChecks?.length ||
      digest(event)!==digest(verificationStart(request,saved.actor)) ||
      verification.caller!==digest({actor:options.actor,mode:"final"}) ||
      !result.observations.every(row=>intactObservation(row) && row.mode==="final" && row.operationId===operationId)) return unknown();
    return checkResultRun(options,work,{expected,operationId,checks,verification});
  } catch {return unknown();}
}
