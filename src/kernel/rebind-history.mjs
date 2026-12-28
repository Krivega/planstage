import {waitKey} from "./decision/links.mjs";
import {coreEvent,verificationStart} from "./events.mjs";
import {recordAttempts} from "./decision/registry.mjs";
import {digest,operationFingerprint} from "./hash.mjs";

const object=v=>v!==null && typeof v==="object" && !Array.isArray(v);
const positive=n=>Number.isSafeInteger(n) && n>0;
const hash=v=>typeof v==="string" && /^[a-f0-9]{64}$/.test(v);
const same=(a,b)=>digest(a)===digest(b);
function valid(condition) {
  if(!condition) throw Error("JOURNAL_CORRUPT");
}

// Не все завершённые операции меняют версию плана. В частности, факт
// проверки может появиться позднее начала работы над соседней задачей.
export function appliedEvents({request,events,result,proof}) {
  const [event]=events;
  if(result.status!=="READY") {
    if(!event.closure) return [];
    return [coreEvent(request,"withdraw",proof.reconciledBy.actor,{
      reason:proof.reason,identity:proof.reconciledBy,snapshot:request.effect.snapshot,evidence:proof.sha256})];
  }
  const {type,actor,digest:ignored,...details}=event;
  if(type==="complete" && event.closure)
    return [coreEvent(request,type,actor,{...details,receipt:result.receipt})];
  if(type==="finish" && proof?.reconciledReviews)
    return [coreEvent(request,type,actor,{...details,reconciledBy:proof.reconciledBy,reconciledReviews:proof.reconciledReviews})];
  return events;
}

// Для одной версии и публикации результат может записать только
// последний начатый запуск. При сверке его старый ответ сохраняется
// в событиях, а запись операции заменяется новым ответом.
function checkEventHistory(current,plan,extra) {
  // Локальный Core добавляет ключи в порядке старта. При повторной
  // сверке перезаписывается значение уже существующего ключа.
  const starts=extra.keys(),latest=new Map(),answers=new Map();
  let version=0;
  const events=current.events.filter(event=>{
    const {operationId,expected,publication,freshChecks}=event;
    const row=extra.get(operationId);
    if(!row || event.checking || !row.request.verification) {
      valid(expected.stateVersion>=version);
      version=expected.stateVersion;
    }
    if(!row) return true;
    const {request,events:[saved]}=row;
    const key=digest([expected,publication]);
    if(!request.verification || event.checking) {
      valid(starts.next().value===operationId);
      if(!request.verification) valid(same(event,saved));
      else valid(same(event,verificationStart(request,saved.actor,saved.publication)));
      if(event.type==="verify" && event.freshChecks) latest.set(key,row);
    } else {
      valid(latest.get(key)===row && (!answers.has(row) || hash(request.verification.reconcile)) &&
        Array.isArray(freshChecks) && freshChecks.every(hash) &&
        same(event,coreEvent(request,"verify",saved.actor,{publication:saved.publication,freshChecks})));
      // Даже вытесненный более поздним запуском ответ остаётся в журнале.
      // Только повторная сверка заменяет старый ответ у того же ключа.
      if(!request.verification.reconcile) valid(same(event,saved));
      answers.set(row,event);
    }
    return false;
  });
  valid(starts.next().done && same({...current,events},plan));
  for(const row of latest.values()) {
    const [saved]=row.events;
    // Сверка остановки до получения ответа не добавляет результата.
    if(row.request.verification && saved.freshChecks) valid(same(answers.get(row),saved));
  }
}

function checkGeneration({registration,rows},state,{allowed,applyEvents}) {
  const {stamp,request}=registration;
  const plan={stamp,status:"preparing",events:[],snapshot:request.snapshot};
  const extra=new Map();
  for(const row of rows.sort((a,b)=>a.request.expected.stateVersion-b.request.expected.stateVersion ||
      a.stamp.stateVersion-b.stamp.stateVersion)) {
    const {expected,operationId,verification,binding}=row.request;
    valid(expected.policyRevision>=plan.stamp.policyRevision && expected.policyRevision<=state.policyRevision &&
      same({...plan.stamp,policyRevision:expected.policyRevision},expected));
    if(row.result?.lease || row.events?.[0].type==="lease") {
      valid(plan.status==="active" && same(expected,row.stamp));
      continue;
    }
    if(binding && !row.events) {
      plan.stamp={...expected,stateVersion:expected.stateVersion+1};
      plan.ciConfirmation=binding;
    } else {
      const [event]=row.events;
      valid(allowed[event.type].includes(plan.status));
      if(event.type==="prepare") valid(operationId===request.operationId && request.digest===row.request.digest &&
        (!event.snapshot || same(event.snapshot,request.snapshot)));
      if(verification || event.type==="verify" && event.freshChecks || event.type==="accept" && event.publication) {
        valid(same(expected,row.stamp));
        if(!verification || verification.fresh || verification.localResult) extra.set(operationId,row);
        continue;
      }
      const events=appliedEvents(row);
      if(!events.length) {
        valid(same(expected,row.stamp));
        continue;
      }
      applyEvents(plan,{...expected},events);
    }
    valid(same(plan.stamp,row.stamp));
  }
  const current=state.changes[stamp.id];
  if(stamp.generation!==current.stamp.generation) {
    valid(["completed","cancelled","superseded"].includes(plan.status) && !plan.archivePending);
    return;
  }
  checkEventHistory(current,plan,extra);
}

function checkLeases(state,{validateEvents,verifyFiles}) {
  const {registry}=state;
  const claims=new Set(),latest=new Map();
  for(const [key,row] of Object.entries(state.lease)) {
    const {stamp,request:command,result,fingerprint}=row;
    valid(row.phase==="done" && !result.cleanupPending && result.operationId===command.operationId &&
      same(stamp,command.expected) && same(stamp,result.stamp));
    // Событие lease низкоуровневого StateClient не является выдачей.
    if(row.events) {
      valid(!result.lease && validateEvents(command,row.events).type==="lease" &&
        fingerprint===operationFingerprint("lease",command,row.events) &&
        ["READY","BLOCKED"].includes(result.status) && hash(command.digest) && result.digest===command.digest);
      if(command.effect) verifyFiles(state,command.effect);
      continue;
    }
    const {lease}=result;
    const {actor,session,workspace,leaseGeneration}=lease;
    valid(result.status==="READY" && lease.operationId===command.operationId && same(stamp,lease.expected) &&
      command.session===session && command.action===lease.action && result.digest===fingerprint &&
      digest({command,owner:{actor,session,workspace}})===fingerprint &&
      positive(leaseGeneration) && leaseGeneration<=registry.sequence &&
      positive(lease.expiresAt) && lease.registryVersion===command.registryVersion+1 &&
      lease.registryVersion<=registry.version && lease.now<=registry.observed);
    if(command.action==="claim") {
      valid(!claims.has(leaseGeneration) && lease.leaseId===digest([key,leaseGeneration]));
      claims.add(leaseGeneration);
    } else valid(["renew","release"].includes(command.action) && lease.leaseId===command.leaseId &&
      leaseGeneration===command.leaseGeneration);
    const previous=latest.get(lease.leaseId);
    if(!previous || lease.registryVersion>previous.registryVersion) latest.set(lease.leaseId,lease);
  }
  valid(claims.size===registry.sequence);
  // finish и сверка могут освободить выдачу без отдельного release.
  for(const {request,result,proof} of Object.values(state.plan)) {
    if(result?.status!=="READY") continue;
    const released=proof?.recoveryLease??(request.releaseLease && request.lease);
    if(released) latest.delete(released.leaseId);
  }
  for(const lease of latest.values())
    valid(lease.action==="release" || lease.expiresAt<=registry.observed ||
      registry.entries.some(entry=>entry.leaseId===lease.leaseId));
  valid(new Set(registry.entries.map(entry=>entry.leaseId)).size===registry.entries.length);
  for(const entry of registry.entries)
    valid(entry.action!=="release" && same(entry,latest.get(entry.leaseId)));
  for(const [key,{fingerprint,value}] of Object.entries(registry.changes))
    valid(hash(key) && hash(fingerprint) && hash(value.policyHash) && positive(value.policyRevision) &&
      value.policyRevision<=state.policyRevision && positive(value.version) &&
      positive(value.protection) && value.protection<=registry.protection);
}

// Воспроизводим начало и снятие попыток, включая частичную передачу.
// Отдельные записи проверок меняют только список операций и отчётов.
function checkAttempts(state) {
  const replay={registry:{attempts:[]}};
  const attempts=replay.registry.attempts;
  const journal=Object.values(state.plan);
  const rows=journal.filter(row=>row.result?.status==="READY" &&
    ["begin","finish","record"].includes(row.events[0].type));
  const changes=Object.values(state.registry.changes).sort((a,b)=>a.value.policyRevision-b.value.policyRevision);
  let protection=1;
  function advance(policyRevision) {
    while(changes.length && changes[0].value.policyRevision<=policyRevision) {
      const {value,absent=[]}=changes.shift();
      if(value.protection===protection) continue;
      protection++;
      valid(value.protection===protection);
      for(const proof of absent) {
        const index=attempts.findIndex(row=>row.id===proof.id && same(row.expected,proof.expected));
        valid(index!==-1 && hash(proof.attempt) && hash(proof.proof));
        const [attempt]=attempts.splice(index,1);
        // Проверка могла дописать отчёты в снятую попытку. Журнал
        // хранит только последний результат после повторных сверок.
        const {expected,unit}=attempt;
        const checked=journal.some(({request,stamp})=>request.verification &&
          waitKey(stamp)===waitKey(expected) && stamp.revision===expected.revision &&
          stamp.stateVersion>expected.stateVersion && stamp.policyRevision<value.policyRevision &&
          Object.values(request.verification.units).some(members=>members.includes(unit)));
        if(!checked) valid(digest(attempt)===proof.attempt);
      }
    }
  }
  for(const {request,events} of rows.sort((a,b)=>a.stamp.policyRevision-b.stamp.policyRevision ||
      a.stamp.stateVersion-b.stamp.stateVersion)) {
    advance(request.expected.policyRevision);
    recordAttempts(replay,events[0],valid,request.lease);
  }
  advance(state.policyRevision);
  valid(protection===state.registry.protection && attempts.length===state.registry.attempts.length);
  const immutable=({checks,operations,...rest})=>rest;
  for(const attempt of state.registry.attempts) {
    const index=attempts.findIndex(row=>row.id===attempt.id && same(row.expected,attempt.expected));
    valid(index!==-1 && same(immutable(attempts[index]),immutable(attempt)));
    attempts.splice(index,1);
  }
}

export function checkHistoryVersions(state) {
  // Каждый из этих ключей занял отдельную запись. Дополнительные
  // версии остаются у снимков и промежуточных шагов операций.
  const journals=[state.registrations,state.plan,state.lease,state.ci??{},state.registry.changes];
  valid(state.version>=journals.reduce((count,journal)=>count+Object.keys(journal).length,0) &&
    state.registry.version<=state.version && state.policyRevision<=state.version+1);
  for(const {value} of Object.values(state.registry.changes)) valid(value.version<=state.version);
  for(const {result} of Object.values(state.ci??{})) valid(result.version<=state.version);
}

export function checkHistory(state,context) {
  const {checkedPlan,checkedOperation,verifyFiles,snapshot}=context;
  valid(positive(state.version) && positive(state.policyRevision) &&
    [state.data,state.snapshots,state.changes,state.plan,state.registrations,state.lease,state.registry.changes].every(object) &&
    (state.ci===undefined || object(state.ci)) && Array.isArray(state.registry.verifications??[]));
  checkHistoryVersions(state);
  for(const [sha256,saved] of Object.entries(state.snapshots))
    valid(digest(saved)===sha256 && [saved.before,saved.after,saved.choice].every(object));
  const {project,store}=state;
  const plans=Object.keys(state.changes).sort().map(id=>{
    valid(/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id));
    const {stamp:{generation,revision},status}=checkedPlan(state,{project,store,id});
    return {id,generation,revision,status};
  });
  const generations=new Map();
  for(const registration of Object.values(state.registrations)) {
    const {stamp,request,fingerprint}=registration;
    valid(Object.hasOwn(state.changes,stamp.id) && stamp.revision===1 && stamp.stateVersion===1 &&
      positive(stamp.policyRevision) && stamp.policyRevision===request.expected.policyRevision &&
      hash(stamp.intent) && stamp.intent===request.intent && hash(request.digest) &&
      fingerprint===operationFingerprint("registration",request));
    verifyFiles(state,request);
    generations.set(waitKey(stamp),{registration,rows:[]});
  }
  for(const row of Object.values(state.plan)) {
    const {request,events,proof,result}=row;
    if(context.passive && row.phase==="preparing") {
      const {registration}=generations.get(waitKey(row.stamp));
      valid(same(registration.stamp,row.stamp) && same(registration.request,request) && !events && !result);
      continue;
    }
    valid(hash(request.digest) && row===checkedOperation(state,{...request,expected:request.confirmedExpected??request.expected}));
    for(const event of events) if(event.snapshot!==undefined) snapshot(state,event.snapshot);
    if(row.phase!=="done") {
      // До фиксации эффекта в истории ещё нет его события. Начало
      // проверки, напротив, уже могло попасть в список событий.
      const generation=generations.get(waitKey(row.stamp));
      valid(context.passive && generation && !result && same(row.stamp,request.expected));
      if(row.phase==="checking") generation.rows.push(row);
      else valid(same({...state.changes[row.stamp.id].stamp,policyRevision:state.policyRevision},row.stamp));
      continue;
    }
    if(request.effect) {
      verifyFiles(state,request.effect);
      valid(hash(proof.sha256));
      if(events[0].closure && result.status==="BLOCKED") {
        valid(proof.history===true && proof.reconciledBy && (!row.closure?.reference || row.closure.reference===proof.reference) &&
          ["processes","jobs","queues","requests"].every(key=>proof.stopped?.[key]===true));
      } else valid(proof.operationId===request.operationId && proof.digest===request.digest && proof.status===result.status);
    }
    if(request.verification) valid(request.verification.result.status===result.status);
    generations.get(waitKey(row.stamp)).rows.push(row);
  }
  for(const row of Object.values(state.ci??{})) {
    const {request:{binding,expected,expectedVersion,operationId,digest:hash},result,stamp}=row;
    valid(hash===digest({binding,expected,expectedVersion,operationId}) &&
      same(result,{binding,stamp,version:expectedVersion+1}));
    generations.get(waitKey(stamp)).rows.push(row);
  }
  for(const row of Object.values(state.lease)) generations.get(waitKey(row.stamp)).rows.push(row);
  checkLeases(state,context);
  checkAttempts(state);
  for(const generation of generations.values()) checkGeneration(generation,state,context);
  return plans;
}
