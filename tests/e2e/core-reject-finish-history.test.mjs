import assert from "node:assert/strict";
import test from "node:test";
import {interruptedFinish} from "../helpers/interrupted-finish.mjs";
import {installedModule} from "../helpers/openspec.mjs";

const {prepareRejectedFinish,inspectRebindHistory}=await installedModule("kernel/revisions");
const {digest,operationFingerprint}=await installedModule("kernel/hash");
const ready=r=>{assert.equal(r.status,"READY",JSON.stringify(r.reasons));return r.value;};
const operator={actor:"owner",session:"current",workspace:"copy"};

test("Прерванный finish допускает только один отказ с сохранением исходной попытки",async t=>{
  const {load,lease,id}=await interruptedFinish(t);
  const envelope=load(),original=structuredClone(envelope);
  const {state}=envelope;
  const scope={project:state.project,store:state.store,coordination:{registry:"local",exclusivity:"task"},policyHash:state.policyHash};
  const key=Object.keys(state.plan).find(key=>state.plan[key].phase==="pending"),row=state.plan[key];
  const recover=(raw=envelope,time=lease.expiresAt)=>prepareRejectedFinish(raw,scope,time,operator);
  const result=ready(recover());
  assert.deepEqual(envelope,original);
  assert.equal(result.version,state.version);
  assert.deepEqual(result.row,row);
  const candidate=result.envelope;
  const rejected=candidate.state.plan[key];
  assert.deepEqual(candidate.state,{...state,version:state.version+1,plan:{...state.plan,[key]:rejected}});
  assert.equal(rejected.phase,"done");
  assert.equal(rejected.result.status,"BLOCKED");
  assert.equal(rejected.result.reasons[0].code,"EFFECT_REJECTED");
  assert.deepEqual(rejected.request,row.request);
  assert.deepEqual(rejected.events,row.events);
  assert.deepEqual(rejected.proof.reconciledBy,operator);
  assert.equal(rejected.proof.sha256,row.request.effect.snapshot.sha256);
  ready(inspectRebindHistory(candidate,scope,lease.expiresAt));
  assert.notEqual(recover(candidate).status,"READY");
  assert.equal(recover(envelope,lease.expiresAt-1).reasons[0].code,"ACTIVE_RESERVATION");
  assert.notEqual(recover({...envelope,checksum:digest("other")}).status,"READY");
  // Правим обе копии begin и саму попытку. Одного совпадения между
  // ними недостаточно для последующего inspectAttempts.
  const alterAttempt=mutate=>(r,s)=>{
    const start=Object.values(s.plan).find(row=>row.request.operationId===r.events[0].begin);
    const event=start.events[0];
    mutate(event.attempt);
    mutate(s.registry.attempts[0]);
    const {digest:ignored,...body}=event;
    event.digest=digest(body);
    start.fingerprint=operationFingerprint("plan",start.request,start.events);
    const history=s.changes[id].events;
    history[history.findIndex(e=>e.operationId===event.operationId)]=structuredClone(event);
  };
  const mutations={
    baseline:alterAttempt(a=>delete a.baseline),
    baselineIndex:alterAttempt(a=>a.baseline.index="bad"),
    baselineHead:alterAttempt(a=>a.baseline.head="bad"),
    baselineBranch:alterAttempt(a=>a.baseline.branch={}),
    attemptOrigin:alterAttempt(a=>delete a.origin),
    attemptScope:alterAttempt(a=>a.scope.tree=digest("wrong scope")),
    attemptPaths:alterAttempt(a=>a.paths=["other"]),
    incompletePaths:alterAttempt(a=>a.pathsComplete=false),
    written:r=>r.localPhase="written",
    unknown:r=>r.localPhase="other",
    unprepared:r=>delete r.localPhase,
    incomplete:r=>r.replacements={},
    duplicated:r=>r.replacements=r.request.effect.identities,
    principal:r=>r.events[0].identity.principal={},
    extra:r=>r.replacements["proposal.md"]=digest("extra"),
    identity:r=>r.request.effect.identities={},
    result:r=>r.result={},
    proof:r=>r.proof={},
    closure:r=>r.closure={},
    stamp:r=>r.stamp.stateVersion++,
    version:r=>r.request.projectVersion++,
    versionFloor:(r,s)=>{
      s.version=Object.keys(s.plan).length+Object.keys(s.registrations).length+Object.keys(s.lease).length-1;
      r.request.projectVersion=s.version-2;
    },
    registryVersion:(_,s)=>s.registry.version=s.version+1,
    laterWrite:(_,s)=>s.version++,
    earlierPreview:r=>r.request.confirmedExpected.stateVersion--,
    confirmed:r=>r.request.confirmedExpected.revision++,
    work:r=>r.request.work.action="begin",
    origin:r=>r.request.effect.origin=digest("other"),
    preview:r=>r.request.digest=digest("other"),
    intent:r=>r.request.projectChange={},
    extraEvent:r=>r.events.push(r.events[0]),
    external:r=>r.request.effect.external=true,
    lease:r=>r.request.lease.session="other",
    begin:r=>r.events[0].begin="other",
    beginLease:(r,s)=>{
      const start=Object.values(s.plan).find(row=>row.request.operationId===r.events[0].begin);
      delete start.request.lease;
      start.fingerprint=operationFingerprint("plan",start.request,start.events);
    },
    checkList:(_,s)=>s.registry.attempts[0].checks={},
    checkHash:(_,s)=>s.registry.attempts[0].checks=["invalid"],
    missingOperations:(_,s)=>delete s.registry.attempts[0].operations,
    operationList:(_,s)=>s.registry.attempts[0].operations={},
    attempt:r=>r.events[0].resolvedAttempts=[],
    cleanup:(_,s)=>s.registry.entries[0].cleanupOf="another",
    concurrent:(_,s)=>s.registry.attempts[0].operations=["checking"],
    missing:(_,s)=>s.registry.attempts=[],
    applied:(r,s)=>s.changes[id].events.push(r.events[0]),
    history:(_,s)=>s.changes[id].events[0].actor="other",
    pending:(r,s)=>s.plan.another={...r,stamp:{...r.stamp,id:"other"}},
    key:(r,s)=>{delete s.plan[key];s.plan.another=r;}
  };
  for(const [name,mutate] of Object.entries(mutations)) await t.test(name,()=>{
    const copy=structuredClone(state),r=copy.plan[key];
    mutate(r,copy);
    // Даже при повторном вычислении внешних сумм остаются обязательны
    // связи с исходным просмотром, операцией, выдачей и историей.
    const {digest:ignored,...body}=r.events[0];
    r.events[0].digest=digest(body);
    r.fingerprint=operationFingerprint("plan",r.request,r.events);
    copy.registryDigest=digest(copy.registry);
    const refusal=recover({state:copy,checksum:digest(copy)});
    assert.notEqual(refusal.status,"READY");
    if(["earlierPreview","laterWrite"].includes(name)) {
      assert.equal(refusal.status,"UNKNOWN");
      assert.equal(refusal.reasons[0].code,"RECOVERY_UNCONFIRMED");
    }
    if(name==="confirmed" || name==="version") assert.equal(refusal.reasons[0].code,"JOURNAL_CORRUPT");
    assert.deepEqual(Object.keys(refusal).sort(),["reasons","status"]);
  });
});
