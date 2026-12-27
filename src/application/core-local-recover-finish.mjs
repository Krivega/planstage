import {lstatSync} from "node:fs";
import {isDeepStrictEqual as same} from "node:util";
import {safe} from "../config/roots.mjs";
import {digest,failure} from "../kernel/hash.mjs";
import {CoreRefusal,refusalOf} from "../kernel/refusal.mjs";
import {bindTasks} from "../kernel/document.mjs";
import {taskMark} from "../kernel/decision/result-history.mjs";
import {prepareRejectedFinish} from "../kernel/revisions.mjs";
import {recoveryAccess} from "../kernel/recovery.mjs";
import {withRebindArea} from "../kernel/store.mjs";
import {recoverySource,settleFinish} from "../kernel/local-finish-recovery.mjs";
import {gitIdentity} from "../storage/git-files.mjs";
import {lockedChange} from "../storage/transactions.mjs";
import {readBoundProject} from "../kernel/project.mjs";
import {resolveCandidate} from "../kernel/settings.mjs";
import {ciField} from "../kernel/policy.mjs";
import {accessFor} from "./core-access.mjs";
import {savedCI} from "./core-ci.mjs";
import {copyCoreOptions,stateRefusal} from "./core.mjs";
import {scopeFor} from "./core-local-rebind.mjs";
import {finishFiles,progressFrom,progressFiles} from "./core-actions.mjs";
import {withVerifiedBinding,trackVerified} from "./core-root.mjs";
import {bindingProof,changeIntent,fileIdentities,requireChange,verifyCurrent} from "./core-change-files.mjs";
import {committedWork,finishOrigin} from "./core-workspace.mjs";

function unwrap(result) {
  if(result.status!=="READY") throw new CoreRefusal(result);
  return result.value;
}

function requestFor(request) {
  requireChange(request && [Object.prototype,null].includes(Object.getPrototypeOf(request)) &&
    Object.hasOwn(request,"mode"),"INVALID_REQUEST");
  const input={...request},apply=input.mode==="apply";
  const keys=apply?["mode","digest","confirm","copiesStopped","originalFilesConfirmed"]:["mode"];
  requireChange((apply || input.mode==="preview") && Reflect.ownKeys(input).every(k=>keys.includes(k)),"INVALID_REQUEST");
  if(apply) requireChange(typeof input.digest==="string" && /^[a-f0-9]{64}$/.test(input.digest) &&
    input.confirm===true && input.copiesStopped===true && input.originalFilesConfirmed===true,"CONFIRMATION_REQUIRED");
  return input;
}

function witnessFor(read,scope,row) {
  let witness;
  try {witness=structuredClone(read());}
  catch {throw new CoreRefusal(failure("FINISH_WITNESS_UNAVAILABLE","UNKNOWN"));}
  const {operationId,digest,expected}=row.request,{id,generation,revision,project,store}=expected;
  const {unit,result}=row.events[0],{root,store:storePath}=scope.binding;
  const {dir:gitDir,common:gitCommonDir,instance}=gitIdentity(root);
  const head=witness?.head;
  requireChange(typeof head==="string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) &&
    same(witness,{version:1,project,store,id,generation,revision,unit,operationId,digest,root,storePath,gitDir,gitCommonDir,
      head,result,revoked:false}),"FINISH_WITNESS_MISMATCH");
  return {witness,instance};
}

// Проверяем граф последней принятой редакции и строим отметки тем же
// способом, что при finish. Текущие done берём из реального OpenSpec.
async function materials(options,source,{row,saved}) {
  const {expected,work}=row.request,event=row.events[0],{id}=expected;
  const {state}=source.envelope,{events}=state.changes[id];
  const active=events.findLast(e=>e.type==="activate" || e.type==="revise");
  const {choice}=state.snapshots[active.snapshot.sha256],graph=choice.effective.graph;
  if(ciField(choice.effective.settings)) {
    const current=unwrap(resolveCandidate(options.config,graph,{},options.policy?.constraints,id));
    const {refusal}=savedCI(options,state.changes[id],choice,current);
    if(refusal) throw new CoreRefusal(refusal);
  }
  const {binding,tasks:tracked}=unwrap(await withVerifiedBinding(options,{id},ctx=>
    trackVerified(ctx,{graphSha256:active.graphHash})));
  const proof=bindingProof(binding,binding.schemaHash,choice.proof);
  const files=verifyCurrent(options,binding,saved,"before");
  const tasks=unwrap(bindTasks(tracked,graph)),progress=progressFrom(events);
  const unit=event.unit,task=tasks.find(t=>t.unitId===unit);
  requireChange(digest(proof)===digest(choice.proof) && changeIntent(proof,graph,files,tasks)===expected.intent &&
    progress[unit]==="in_progress" && task && taskMark(task)===event.mark,"CHANGE_CHANGED");
  const stale=tasks.filter(t=>t.done!==(progress[t.unitId]==="done")).map(t=>t.unitId);
  const plan={...graph,unit,tasks,stale,stamp:expected,origin:event.origin,originWorkspace:event.identity.workspace,
    localAcceptance:work.localAcceptance??[]};
  const rebuilt=finishFiles({plan,events,snapshot:{before:saved.before,choice:{proof,
    controls:saved.choice.controls,policy:saved.choice.policy}}});
  requireChange(digest(rebuilt.saved)===digest(saved),"SNAPSHOT_MISMATCH");
  return {binding,plan};
}

function observation(options,scope,candidate,materials,read) {
  const {row,saved}=candidate,{binding,plan}=materials;
  const {expected,operationId}=row.request,{id,generation,revision}=expected;
  const {unit,result}=row.events[0];
  const {witness,instance}=witnessFor(read,scope,row);
  const current=unwrap(scopeFor(options,"recover"));
  requireChange(digest(current)===digest(scope),"STALE_PREVIEW");
  unwrap(recoveryAccess(options,expected,scope.policyHash,unit,scope.operator));
  const files=Object.keys(verifyCurrent(options,binding,saved,"before")).sort();
  for(const path of files) requireChange(lstatSync(safe(binding.changeDir,path)).nlink===1,"CHANGE_PATH");
  const identities=fileIdentities(binding,files);
  const origin=finishOrigin(binding,scope.operator.workspace);
  const paths=plan.units.find(item=>item.id===unit).paths;
  const work=committedWork(binding.root,paths,progressFiles(binding,plan));
  requireChange(origin && witness.head===work.head && work.result===result,"RESULT_CHANGED");
  return {id,generation,revision,unit,operationId,phase:row.localPhase??"pending",files:"before",head:work.head,
    witnessHash:digest(witness),workHash:digest({work,instance}),origin,identities,snapshot:row.request.effect.snapshot.sha256};
}

const warning="Сверьте актуальность журнала и исходные файлы. Остановите все копии. Восстановление отклоняет finish и требует отдельной перепривязки.";

/**
 * @param {import("../kernel/types.js").LocalFinishRecoveryOptions} options
 * @param {import("../kernel/types.js").LocalFinishRecoveryRequest} request
 * @returns {Promise<import("../kernel/types.js").LocalFinishRecoveryResult>}
 */
export async function recoverLocalFinish(options,request) {
  try {
    const invalid=stateRefusal(options);
    if(invalid) throw new CoreRefusal(invalid);
    const input=requestFor(request),apply=input.mode==="apply";
    const context=copyCoreOptions(options);
    const scope=unwrap(scopeFor(context,"recover"));
    context.projectBinding=scope.binding;
    context.policyHash=scope.policyHash;
    context.config=unwrap(readBoundProject(context));
    const {root}=context;
    const read=()=>options.finishWitness();
    const source=unwrap(withRebindArea(root,scope,false,area=>
      ({status:"READY",value:recoverySource(area,input,scope)})));
    const candidate=unwrap(prepareRejectedFinish(source.envelope,scope,source.now,source.reconciledBy));
    witnessFor(read,scope,candidate.row);
    const {expected,operationId}=candidate.row.request;
    async function authorize() {
      const client=unwrap(await accessFor(context,{action:"recover",operationId,expected},"recover",expected));
      unwrap(recoveryAccess(client,expected,scope.policyHash,candidate.row.events[0].unit,scope.operator));
      return digest(["actor","revisionFacts","finishFacts","outcomeFacts","workFacts","evidence","archiveFacts","proofs"]
        .map(key=>client[key]));
    }
    const access=await authorize();
    const checked=await materials(context,source,candidate);
    const observe=()=>observation(context,scope,candidate,checked,read);
    // Вне блокировок завершаем асинхронную проверку OpenSpec. С момента
    // захвата состояния все чтения и публикации строго синхронны.
    const run=lock=>withRebindArea(root,scope,apply,(area,guard)=>{
      const verify=()=>{lock?.check();guard();};
      verify();
      const {evidence, ...receipt}=settleFinish(source,area,input,scope,candidate,observe,verify);
      const {identities,origin,snapshot,...details}=evidence;
      return {status:"READY",value:{...receipt,...details}};
    });
    const result=unwrap(apply?await lockedChange(root,async lock=>{
      requireChange(await authorize()===access,"OBSERVATION_STALE");
      lock.check();
      return run(lock);
    }):run());
    return {version:1,status:"READY",reasons:[],nextActions:[],warning,project:scope.project,store:scope.store,
      policyHash:scope.policyHash,...result};
  } catch(error) {
    const {status,reasons}=refusalOf(error)??failure("STATE_UNAVAILABLE","UNKNOWN");
    return {version:1,status,reasons:reasons.map(({code})=>({code,message:code})),nextActions:[]};
  }
}
