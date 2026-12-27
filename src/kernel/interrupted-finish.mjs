import {pathParts} from "../config/roots.mjs";
import {confirmedFinish,coreEvent} from "./events.mjs";
import {leaseScope} from "./decision/reservation.mjs";
import {operationKey} from "./operations.mjs";
import {waitKey} from "./decision/links.mjs";
import {executableUnits} from "./document.mjs";
import {digest} from "./hash.mjs";

const same=(a,b)=>digest(a)===digest(b);
const hash=v=>typeof v==="string" && /^[a-f0-9]{64}$/.test(v);
const text=v=>typeof v==="string" && v.trim().length>0;
const record=v=>v!==null && typeof v==="object" && !Array.isArray(v);
function valid(condition) {
  if(!condition) throw Error("JOURNAL_CORRUPT");
}

function checkIdentities(values,writes) {
  valid(record(values) && Object.keys(values).length===writes.length &&
    writes.every(path=>Object.hasOwn(values,path) && hash(values[path])) &&
    new Set(Object.values(values)).size===writes.length);
}

function checkSnapshot(saved,active,{effect,work,expected},unit,policyHash) {
  const {before,after,choice}=saved;
  const {writes,checked,proof,controls,policy,localSubjects}=choice;
  valid(record(before) && record(after) && same(saved,{before,after,choice}) &&
    same(choice,{input:{action:"finish",unit},writes,checked,proof,controls,policy,localSubjects}) &&
    hash(controls) && policy===policyHash && proof.id===expected.id && same(proof,active.choice.proof));
  valid(Array.isArray(checked) && checked.every(text) && !checked.includes(unit) &&
    new Set(checked).size===checked.length && Array.isArray(writes) && writes.length &&
    new Set(writes).size===writes.length && same(Object.keys(before).sort(),Object.keys(after).sort()) &&
    same(Object.keys(before).filter(path=>before[path]!==after[path]).sort(),[...writes].sort()));
  for(const bytes of [...Object.values(before),...Object.values(after)])
    valid(typeof bytes==="string" && Buffer.from(bytes,"base64").toString("base64")===bytes);
  checkIdentities(effect.identities,writes);
  valid(same(effect,{external:false,origin:effect.origin,identities:effect.identities,
    before:effect.before,after:effect.after,snapshot:{ref:effect.snapshot.ref,sha256:effect.snapshot.sha256}}));
  if(work.localAcceptance===undefined) valid(localSubjects===undefined);
  else valid(Array.isArray(work.localAcceptance) && work.localAcceptance.length &&
    same(localSubjects,work.localAcceptance.map(({unit,subject})=>({unit,subject}))));
}

// selectWork определяет область самой задачи, даже если исполнитель
// получил более широкий резерв. Снимок begin сохраняется для inspectAttempts.
function checkBaseline(start,graph,coordination) {
  const {baseline,origin,scope,paths,pathsComplete}=start.attempt;
  valid(hash(origin) && record(baseline));
  const {head,branch,index,working,untracked,deleted}=baseline;
  valid(same(baseline,{head,branch,index,working,untracked,deleted}) &&
    [index,working,untracked,deleted].every(hash) && (head || branch) &&
    (head===null || text(head) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) &&
    (branch===null || text(branch) && /^refs\/heads\/[^\x00-\x20\x7f]+$/.test(branch)));
  const expected=leaseScope(graph,start.unit,coordination?.exclusivity??"task",valid,pathParts);
  valid(same(scope,expected) && same(paths,expected.paths) && pathsComplete===expected.pathsComplete &&
    same({paths:start.paths},pathsComplete?{paths}:{}));
}

function checkAttempt({registry,plan},events,event,graph) {
  const {unit,identity,begin,expected,lease}=event;
  const {actor,session,workspace,principal}=identity;
  valid([actor,workspace,session,begin].every(text) && (principal==null || text(principal)) &&
    same(identity,{actor,session,workspace,principal}) &&
    confirmedFinish(events,event,expected) && same(event.resolvedAttempts,[begin]));
  const last=events.findLast(e=>e.unit===unit && ["begin","finish"].includes(e.type) ||
    e.doneUnits?.includes(unit) || e.invalidated?.units?.includes(unit));
  valid(last?.type==="begin" && last.operationId===begin && !events.some(e=>e.operationId===event.operationId));
  const start=plan[operationKey(expected,begin,"plan")];
  valid(start.phase==="done" && start.result.status==="READY" && same(start.events,[last]));
  valid(registry.attempts.every(a=>Array.isArray(a.operations) && Array.isArray(a.checks) &&
    a.checks.every(hash) && new Set(a.checks).size===a.checks.length));
  const attempts=registry.attempts.filter(a=>waitKey(a.expected)===waitKey(expected) && a.id===begin);
  valid(attempts.length===1 && same(attempts[0].expected,last.expected) && attempts[0].unit===unit &&
    attempts[0].operationId===begin && !attempts[0].remaining);
  // При воспроизведении recordAttempts переносит выдачу из запроса
  // поверх данных события. Проверяем каждую из исходных связей отдельно.
  for(const source of [start.request,last.attempt,attempts[0]]) valid(same({lease:source.lease},{lease}));
  valid(!registry.entries.some(entry=>entry.cleanupOf!==undefined || entry.recoveryOf!==undefined));
  const units=executableUnits(graph);
  valid(units.status==="READY" && units.value.executable.has(unit));
  checkBaseline(last,graph,registry.coordination);
  if(!registry.coordination) {
    valid(lease===undefined);
    return;
  }
  const claims=registry.entries.filter(e=>e.leaseId===lease.leaseId);
  valid(claims.length===1);
  const entry=claims[0];
  const {leaseId,leaseGeneration}=entry;
  valid(same(lease,{actor,session,workspace,leaseId,leaseGeneration}) &&
    entry.actor===actor && entry.session===session && entry.workspace===workspace &&
    waitKey(entry.expected)===waitKey(expected) && entry.scope.members.includes(unit) &&
    entry.expiresAt>registry.observed && entry.expiresAt===entry.now+1000*registry.coordination.leaseSeconds &&
    same(entry.scope,leaseScope(graph,entry.unit,registry.coordination.exclusivity,valid,pathParts)));
}

// Внешняя сумма журнала и даже отпечаток операции не проверяют поля,
// которые исчезнут при переходе из pending в done. До перехода требуем
// точную форму start, включая воспроизводимый просмотр данного finish.
export function checkInterruptedFinish(state,row,saved,active) {
  const {phase,stamp,request,events,fingerprint,localPhase,replacements}=row;
  const {operationId,expected,digest:confirmation,projectVersion,work,effect,releaseLease,lease}=request;
  const {unit,identity,origin,mark,begin,pending,warnings,resolvedAttempts,doneUnits,measurements,checks,checkProofs,result}=events[0];
  valid(phase==="pending" && events.length===1 && same(stamp,expected) &&
    same(row,{phase,stamp,request,events,fingerprint,localPhase,replacements}));
  valid(same(request,{operationId,expected,confirmedExpected:expected,digest:confirmation,projectVersion,work,effect,releaseLease,lease}) &&
    same(work,{action:"finish",actor:work.actor,localAcceptance:work.localAcceptance}) && hash(work.actor) &&
    typeof releaseLease==="boolean" && (!releaseLease || lease!==undefined));
  valid([origin,mark,result].every(hash) && origin===effect.origin && text(unit) &&
    [pending,warnings,resolvedAttempts,doneUnits,measurements,checks,checkProofs].every(Array.isArray));
  valid(same(events[0],coreEvent(request,"finish",identity.actor,{unit,identity,origin,mark,begin,lease,
    pending,warnings,resolvedAttempts,doneUnits,measurements,checks,checkProofs,result})));
  checkSnapshot(saved,active,request,unit,state.policyHash);
  if(localPhase===undefined) valid(replacements===undefined);
  else {
    valid(localPhase==="writing");
    checkIdentities(replacements,saved.choice.writes);
    const originals=new Set(Object.values(effect.identities));
    valid(Object.values(replacements).every(value=>!originals.has(value)));
  }
  checkAttempt(state,state.changes[expected.id].events,events[0],active.choice.effective.graph);
  valid(confirmation===digest({expected,operationId,unit,actor:work.actor,controls:saved.choice.controls,
    origin,mark,result,doneUnits,pending,warnings,measurements,checks,releaseLease,lease,begin,resolvedAttempts,
    localAcceptance:work.localAcceptance,checkProofs}));
}
