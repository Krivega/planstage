import {isDeepStrictEqual as same} from "node:util";
import {safe,stat} from "../config/roots.mjs";
import {syncDirectory} from "../storage/git-files.mjs";
import {CoreRefusal} from "./refusal.mjs";
import {digest,sha256,failure} from "./hash.mjs";
import {contents,original,preserve,publish} from "./local-rebind.mjs";

const hash=value=>typeof value==="string" && /^[a-f0-9]{64}$/.test(value);
function check(ok,code="RECOVERY_REQUIRED") {
  if(!ok) throw new CoreRefusal(failure(code,"UNKNOWN"));
}
function current({base,name}) {
  return {registered:contents(base,name+".registered"),clock:contents(base,name+"/clock"),
    "project.json":contents(base,name+"/project.json")};
}
const optional=(dir,path)=>stat(safe(dir,path))?contents(dir,path,true):null;
const manifestName=id=>"finish-"+id+".manifest";
const receiptName=journal=>"finish-"+sha256(journal)+".receipt";

// Читаем исходную операцию даже после публикации нового журнала. До
// проверки решения никаких прав на запись прочитанная опись не даёт.
export function recoverySource(area,request,scope) {
  const live=current(area),directory=safe(area.base,area.name);
  const pending=/^recover-finish:([a-f0-9]{64}):([a-f0-9]{64})$/.exec(live.registered);
  check(pending || hash(live.registered));
  check(live.registered!==area.identity,"REBIND_NOT_REQUIRED");
  const receipt=optional(directory,receiptName(live["project.json"]));
  const done=!pending && receipt!==null;
  if(done) check(request.mode==="apply","RECOVERY_NOT_REQUIRED");
  const prior=pending?.[1]??(done?JSON.parse(receipt).initial:null);
  let old=live,reconciledBy=scope.operator,manifest=null;
  if(prior!==null) {
    check(hash(prior));
    manifest=contents(directory,manifestName(prior),true);
    if(pending) check(pending[2]===sha256(manifest));
    reconciledBy=JSON.parse(manifest).reconciledBy;
    check(reconciledBy.actor===scope.operator.actor && reconciledBy.workspace===scope.operator.workspace,"IDENTITY_CHANGED");
    old=original(safe(directory,"finish-"+prior));
  }
  const {time,checksum}=JSON.parse(old.clock),now=Date.now();
  check(hash(old.registered) && old.registered!==area.identity && Number.isSafeInteger(time) && time>=0 &&
    checksum===digest([old.registered,time]),"CLOCK_UNCONFIRMED");
  check(Number.isSafeInteger(now) && now>=time,"CLOCK_ROLLBACK");
  const envelope=JSON.parse(old["project.json"]);
  check(envelope.state && digest(envelope.state)===envelope.checksum,"JOURNAL_CORRUPT");
  return {area,live,old,prior,done,manifest,reconciledBy,now,time,envelope};
}

// Вызывается синхронно внутри withRebindArea. Обработчик observe снова
// проверяет источник оператора, права, Git и каждый файл перед заменой.
export function settleFinish(source,area,request,scope,candidate,observe,guard) {
  const {old,prior,done,reconciledBy,now}=source;
  const {base,name,identity}=area,directory=safe(base,name);
  const {version,observed,plans,envelope}=candidate;
  const live={...source.live},apply=request.mode==="apply";
  check(same(area,source.area) && same(current(area),live),"STALE_PREVIEW");
  check(Number.isSafeInteger(observed) && observed>=0 && observed<=source.time,"CLOCK_UNCONFIRMED");
  const expiresAt=source.envelope.state.registry.entries.map(entry=>entry.expiresAt);
  let time=source.time;
  for(const expiry of expiresAt) {
    check(Number.isSafeInteger(expiry) && expiry>=0 && expiry<=now,"CLOCK_UNCONFIRMED");
    time=Math.max(time,expiry);
  }
  const previousIdentity=old.registered;
  const clock=JSON.stringify({time,checksum:digest([previousIdentity,time])});
  const journal=JSON.stringify(envelope),journalHash=sha256(old["project.json"]);
  const evidence=observe();
  const decision={action:"local-recover-finish",project:scope.project,store:scope.store,projectHash:scope.projectHash,
    storeHash:scope.storeHash,policyHash:scope.policyHash,area,previousIdentity,journalHash,clockHash:sha256(old.clock),
    nextClock:sha256(clock),nextJournal:sha256(journal),evidence,reconciledBy};
  const key=session=>digest({decision,session});
  const id=key(scope.session),initial=prior??id,backup=safe(directory,"finish-"+initial);
  const manifestFile=manifestName(initial),receiptFile=receiptName(journal);
  let manifest=optional(directory,manifestFile),receipt=optional(directory,receiptFile);
  const initialSession=prior?JSON.parse(source.manifest).session:scope.session;
  const description=JSON.stringify({...decision,backup,session:initialSession});
  const seal=sha256(description),intent="recover-finish:"+initial+":"+seal;
  const confirmation=session=>JSON.stringify({initial,seal,session,digest:key(session),
    continuedBy:{actor:scope.operator.actor,workspace:scope.operator.workspace,sessionHash:session},
    journalHash:sha256(journal),finish:"EFFECT_REJECTED",rebindRequired:true});
  check(initial===key(initialSession) && (!prior || source.manifest===description && manifest===description));
  check(!manifest || manifest===description,"BACKUP_CONFLICT");
  if(receipt) {
    const {session}=JSON.parse(receipt);
    check(prior && hash(session) && receipt===confirmation(session) && live["project.json"]===journal,"RECEIPT_CONFLICT");
  }
  if(done) check(receipt===confirmation(scope.session) && live.registered===previousIdentity &&
    live.clock===clock && live["project.json"]===journal,"RECEIPT_CONFLICT");
  else if(prior) check(live.registered===intent && (
    live["project.json"]===old["project.json"] && [old.clock,clock].includes(live.clock) ||
    live["project.json"]===journal && live.clock===clock));
  if(apply && id!==request.digest) throw new CoreRefusal(failure("STALE_PREVIEW"));
  const result={evidence,digest:id,projectVersion:version,resultVersion:envelope.state.version,plans,backup,
    previousIdentity,identity,journalHash,time,expiresAt,recovered:apply,finish:"EFFECT_REJECTED",rebindRequired:true};
  let copied=Boolean(stat(backup));
  check(copied || !manifest,"BACKUP_CONFLICT");
  function verify() {
    guard();
    check(same(observe(),evidence),"STALE_PREVIEW");
    guard();
    const instant=Date.now();
    check(Number.isSafeInteger(instant) && instant>=now && same(current(area),live),"STALE_PREVIEW");
    check(optional(directory,manifestFile)===manifest && optional(directory,receiptFile)===receipt);
    if(copied) check(same(original(backup),old),"BACKUP_CONFLICT");
  }
  verify();
  if(!apply) return result;
  syncDirectory(base);
  syncDirectory(directory);
  if(done) return result;
  if(!copied) {
    preserve(directory,backup,old,verify);
    copied=true;
  }
  if(!manifest) {
    publish(directory,manifestFile,description,verify);
    manifest=description;
  }
  if(!prior) {
    publish(base,name+".registered",intent,verify);
    live.registered=intent;
  }
  for(const [path,bytes] of [["clock",clock],["project.json",journal]]) {
    if(live[path]===bytes) continue;
    publish(directory,path,bytes,verify);
    live[path]=bytes;
  }
  if(receipt!==confirmation(scope.session)) {
    publish(directory,receiptFile,confirmation(scope.session),verify);
    receipt=confirmation(scope.session);
  }
  publish(base,name+".registered",previousIdentity,verify);
  live.registered=previousIdentity;
  verify();
  return result;
}
