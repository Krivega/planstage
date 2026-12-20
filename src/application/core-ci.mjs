import {revisionAfter} from "../kernel/lifecycle.mjs";
import {read} from "../storage/transactions.mjs";
import {digest,sha256,failure} from "../kernel/hash.mjs";
import {savedMigration} from "../kernel/migration.mjs";
import {resolveCandidate} from "../kernel/settings.mjs";
import {checkAuthority,ciBinding,ciField,ciProposal,requireCI} from "../kernel/policy.mjs";
import {readBoundProject} from "../kernel/project.mjs";

export const pendingCI=Symbol("pendingCI");
const ready=value=>({status:"READY",value});
const latest=record=>record.events.findLast(e=>e.snapshot && ["prepare","activate","revise"].includes(e.type));

export function savedCI(options,record,choice,effective) {
  const path=ciField(effective.settings,"saved.settings");
  if(!path) return {};
  const binding=ciBinding(record.stamp,options.policyHash,effective);
  const confirmed=[record.ciConfirmation,choice.ciConfirmation].some(v=>v && digest(v)===digest(binding));
  return {binding,...(!confirmed&&{refusal:requireCI(path,binding)})};
}

// У отменённого плана уже нет revise. Проверяем совместимость до
// смены политики, пока прежний клиент ещё может завершить архивирование.
export async function checkArchivePolicy(options,stamps=[]) {
  for(const stamp of stamps) {
    const view=await options.state.inspect(stamp);
    if(view.status!=="READY") return view;
    const event=latest(view.value);
    if(!event) return failure("REVISION_SNAPSHOT","UNKNOWN");
    const snapshot=await options.state.snapshot(event.snapshot);
    if(snapshot.status!=="READY") return snapshot;
    const {graph}=snapshot.value.choice.effective;
    const current=resolveCandidate(options.config,graph,{},options.policy?.constraints,stamp.id);
    if(current.status!=="READY") return failure("CANCELLATION_ARCHIVE_REQUIRED",current.status,
      "Перед сменой правил завершите архивирование отменённого плана. "+current.reasons[0].message);
  }
}

export async function checkSavedCI(options,input) {
  const {state,projectBinding}=options;
  const id=input.expected?.id??input.id;
  const editing=["revise","prepare-graph","create","propose","attach"].includes(input.action);
  if(!state || !id || editing&&!input.digest ||
    ["confirm-ci","settings","history","status","receipt","explore"].includes(input.action)) return;
  let key=input.expected;
  if(!key) {
    const found=await state.lookup({project:projectBinding.project,store:projectBinding.storeId??"main",id});
    if(found.status!=="READY") return found;
    if(!found.value.activeGeneration) return;
    key={...found.value,generation:found.value.activeGeneration};
  }
  const view=await state.inspect(key);
  if(view.status!=="READY") return view;
  const record=view.value;
  const pending=record.pending.find(row=>row.request.operationId===input.operationId && row.request.digest===input.digest);
  // При исправлении графа проверяем новый снимок. Во время восстановления
  // старой операции новый снимок может уже существовать только в журнале.
  if(editing && !pending) return;
  const change=pending?.events?.[0];
  const next=change && ["revise","activate"].includes(change.type);
  const ref=next?change.snapshot:pending?.phase==="preparing"?pending.request.snapshot:latest(record)?.snapshot;
  if(!ref) return;
  const snapshot=await state.snapshot(ref);
  if(snapshot.status!=="READY") return snapshot;
  const {choice}=snapshot.value;
  if(!ciField(choice.effective.settings)) return;
  const current=resolveCandidate(options.config,choice.effective.graph,{},options.policy?.constraints,id);
  if(current.status!=="READY") return current;
  const stamp=next?{...record.stamp,revision:revisionAfter(record.stamp,change.type,change.intent)}:record.stamp;
  const {binding,refusal}=savedCI(options,{...record,stamp},choice,current.value);
  if(!refusal) return;
  if(!pending) return refusal;
  // Не меняем версию под незавершённым действием. Это согласие относится
  // только к его завершению. Затем нужен обычный переход confirm-ci.
  const ci=ciProposal(binding,input.operationId,{request:pending.request,ref,stamp});
  if(input.ciConfirmation!==ci.digest) return requireCI(ciField(current.value.settings,"saved.settings"),ci);
  options[pendingCI]=binding;
  delete input.ciConfirmation;
}

export async function confirmCI(options,input,apply) {
  const {expected,operationId,expectedVersion,id}=input;
  const {state,policyHash,projectBinding}=options;
  if(expected.id!==id) return failure("INVALID_BINDING");
  const view=await state.inspect(expected);
  if(view.status!=="READY") return view;
  const record=view.value;
  const event=latest(record);
  if(!event) return failure("REVISION_SNAPSHOT","UNKNOWN");
  const snapshot=await state.snapshot(event.snapshot);
  if(snapshot.status!=="READY") return snapshot;
  const {choice}=snapshot.value;
  const legacy=savedMigration(choice);
  if(legacy) return legacy;
  const current=resolveCandidate(options.config,choice.effective.graph,{},options.policy?.constraints,id);
  if(current.status!=="READY") return current;
  const effective=current.value;
  const {binding}=savedCI(options,record,choice,effective);
  if(!binding) return failure("CI_NOT_CONFIGURED");
  const request={expected,operationId,expectedVersion,binding:apply?input.confirmation:binding};
  function verify() {
    const config=readBoundProject(options);
    if(config.status!=="READY") return config;
    const refusal=checkAuthority(options,policyHash);
    if(refusal) return refusal;
    if(digest(request.binding)!==digest(binding)) return failure("STALE_PREVIEW");
    const graph=read(projectBinding.store,"openspec/changes/"+id+"/stages.yaml");
    if((graph===null?undefined:sha256(graph))!==event.graphHash) return failure("GRAPH_MISMATCH");
    return ready(true);
  }
  if(apply) {
    if(!input.confirmation || digest(request)!==input.digest) return failure("STALE_PREVIEW");
    const saved=await state.confirmCI({...request,digest:input.digest},verify);
    if(saved.status!=="READY") return saved;
    const {stamp,version,binding:confirmed}=saved.value;
    return ready({stamp,projectVersion:version,ci:confirmed});
  }
  if(digest(expected)!==digest(record.stamp)) return failure("STALE_REVISION");
  if(expectedVersion!==record.projectVersion) return failure("STALE_PROJECT");
  if(record.pending.length) return failure("RECOVERY_REQUIRED","UNKNOWN");
  if(!["draft","active"].includes(record.status) && !record.archivePending) return failure("INVALID_PLAN_STATUS");
  const verified=verify();
  if(verified.status!=="READY") return verified;
  return ready({...request,digest:digest(request),confirmation:binding,effective,
    previous:record.ciConfirmation??choice.ciConfirmation??{contract:"legacy",delivery:choice.effective.settings.delivery}});
}
