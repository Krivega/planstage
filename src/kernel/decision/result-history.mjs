import {confirmedFinish} from "../events.mjs";
import {digest,failure} from "../hash.mjs";
import {revisionAfter} from "../lifecycle.mjs";
import {appliedEvents} from "../rebind-history.mjs";
import {hash} from "./common.mjs";

export const taskMark=({sourcePath,line,description,unitId,taskFormat})=>digest({sourcePath,line,description,unitId,taskFormat});
const unknown=()=>failure("RESULT_HISTORY_UNKNOWN","UNKNOWN");
const same=(a,b)=>digest(a)===digest(b);
const revision=e=>e.type==="activate" || e.type==="revise";
function check(ok) {
  if(!ok) throw Error("RESULT_HISTORY_UNKNOWN");
}
function one(rows) {
  check(rows.length===1);
  return rows[0];
}

// Включаем редакцию, в которой возник результат. Более ранние изменения
// не влияют на него, а новый finish никогда не подменяем прежним.
function chain(events,unit) {
  const end=events.findLastIndex(e=>e.type==="finish" && e.unit===unit);
  check(end>=0);
  const finish=events[end];
  const begin=one(events.filter(e=>e.type==="begin" && e.operationId===finish.begin));
  const source=events.slice(0,end).findLast(revision);
  check(source && events.indexOf(source)<events.indexOf(begin) && events.indexOf(begin)<end);
  const later=events.slice(end+1);
  check(!later.some(e=>e.type==="begin" && e.unit===unit || e.doneUnits?.includes(unit) ||
    ["activate","complete","archive","cancel","supersede"].includes(e.type)));
  return {source,begin,finish,changes:later.filter(revision)};
}

function checkedEvent(event,stamp) {
  const {digest:checksum,expected,...details}=event;
  check(checksum===digest({...details,expected}) && event.subject===stamp.id &&
    ["id","store","project","generation","policyRevision"].every(key=>expected[key]===stamp[key]) &&
    Number.isSafeInteger(expected.stateVersion) && expected.stateVersion>0 && expected.stateVersion<stamp.stateVersion);
}

function conditions(event,snapshots,unit,mark) {
  const {snapshot,history,invalidated}=event;
  const saved=snapshots.get(snapshot.sha256);
  check(snapshot.ref==="sha256:"+snapshot.sha256 && digest(saved)===snapshot.sha256);
  const {choice}=saved;
  const {effective,proof,policy,tasks,input}=choice;
  check(input.action===event.type && same(input.expected,event.expected) && digest(input)===event.inputHash &&
    same(choice.history,history) && same(choice.invalidated,invalidated) && same(input.mapping??{},event.mapping) &&
    hash(event.intent) && hash(policy) && proof.id===event.subject);
  const task=one(tasks.filter(t=>t.unitId===unit));
  const {graph}=effective;
  const stage=one(graph.units.filter(u=>u.id===unit));
  check(taskMark(task)===mark && stage.kind==="stage" && !graph.units.some(u=>u.parent===unit));
  const requirements=(graph.requirements??[]).filter(r=>r.units?.includes(unit));
  const checks=effective.obligations.checks.filter(c=>c.unit===unit || requirements.some(r=>r.checks?.includes(c.id)));
  const parts=choice.parts.filter(part=>part.units.includes(unit) || part.results.includes(unit));
  return {choice,task,checks,parts,basis:digest({stage,requirements,checks,parts,proof,policy,settings:effective.settings})};
}

export function resultHistory(events,stamp,unit,tasks,snapshots) {
  return history(events,stamp,unit,tasks,()=>snapshots);
}

function history(events,stamp,unit,tasks,loadSnapshots) {
  try {
    const {source,begin,finish,changes}=chain(events,unit);
    const rows=[source,begin,finish,...changes];
    for(const event of rows) checkedEvent(event,stamp);
    const snapshots=loadSnapshots(rows);
    const task=one(tasks.filter(t=>t.unitId===unit));
    check(task.done===true && taskMark(task)===finish.mark && hash(finish.result) &&
      confirmedFinish(events,finish,finish.expected) && source.expected.stateVersion<begin.expected.stateVersion);
    let prior=source;
    const original=conditions(source,snapshots,unit,finish.mark);
    check(!original.task.done && finish.expected.revision===revisionAfter(source.expected,source.type,source.intent) &&
      finish.expected.intent===source.intent);
    let {revision,intent,stateVersion}=finish.expected;
    for(const event of changes) {
      const current=conditions(event,snapshots,unit,finish.mark);
      const {expected,invalidated,history,mapping}=event;
      check(expected.revision===revision && expected.intent===intent && expected.stateVersion>stateVersion &&
        same(current.choice.prior,prior.snapshot) && current.basis===original.basis && current.task.done===true &&
        !history.some(row=>row.from===unit || row.to===unit) && !Object.hasOwn(mapping,unit) &&
        !Object.values(mapping).some(ids=>ids.includes(unit)) && !invalidated.units.includes(unit) &&
        !invalidated.checks.some(id=>original.checks.some(c=>c.id===id)) &&
        !invalidated.delivery.some(id=>original.parts.some(part=>part.id===id)));
      prior=event;
      revision++;
      intent=event.intent;
      stateVersion=expected.stateVersion;
    }
    check(stamp.revision===revision && stamp.intent===intent);
    return {status:"READY",value:{finish,revisions:changes.map(e=>e.digest)}};
  } catch {return unknown();}
}

// После записи соседа finish применяется на новой версии, а ключ операции
// остаётся привязан к исходному просмотру. Отступать разрешено только
// по непрерывной цепочке подтверждённых соседних завершений той же редакции.
function checkOperation(journal,events,event) {
  const {expected,operationId}=event;
  const outcome=journal.outcome(expected,operationId);
  check(outcome.status==="READY");
  let candidate=expected,limit=events.indexOf(event);
  for(;;) {
    const row=journal.operation({expected:candidate,operationId,digest:outcome.digest});
    if(row!==null) {
      const {phase,request}=row;
      check(phase==="done" && same(request.expected,expected) &&
        same(request.confirmedExpected??request.expected,candidate) && same(appliedEvents(row)[0],event));
      return;
    }
    check(event.type==="finish");
    candidate={...candidate,stateVersion:candidate.stateVersion-1};
    const neighbour=one(events.slice(0,limit).filter(e=>e.type==="finish" && e.expected.stateVersion===candidate.stateVersion));
    checkedEvent(neighbour,expected);
    check(neighbour.unit!==event.unit && same(neighbour.expected,candidate) && confirmedFinish(events,neighbour,candidate));
    limit=events.indexOf(neighbour);
  }
}

// Клиент вызывает проверку внутри одного чтения журнала. За пределы
// этого чтения выходят только подтверждённое завершение и хеши редакций.
export const localHistory=Symbol("localHistory");
export function confirmedHistory(events,stamp,unit,tasks,journal) {
  return history(events,stamp,unit,tasks,rows=>{
    const snapshots=new Map();
    for(const event of rows) {
      checkOperation(journal,events,event);
      if(revision(event)) snapshots.set(event.snapshot.sha256,journal.snapshot(event.snapshot));
    }
    return snapshots;
  });
}

export async function readResultHistory(state,{events,plan},unit) {
  try {
    check(plan.status==="active");
    const result=await state[localHistory](events,plan.stamp,unit,plan.tasks);
    return result.status==="READY"?result.value:unknown();
  } catch {return unknown();}
}
