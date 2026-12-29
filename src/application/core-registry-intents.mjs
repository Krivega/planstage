import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { digest } from "../kernel/hash.mjs";
import { decode, label } from "./core-registry-contract.mjs";
import { fields, hash, sha, snapshot, uuid, validateCommand } from "./core-registry-commands.mjs";
import { originalFinish } from "./core-registry-receipts.mjs";
import { openState, operationKeys as keys } from "./core-registry-state.mjs";
import { awaitProvider, readPinnedProfile } from "./core-registry-trust.mjs";

export const ready = value => ({status:"READY",value});
export const failure = (code,status = "BLOCKED") => ({status,reasons:[{code}]});
class Refusal extends Error {
  constructor(result) { super(); this.result = result; }
}
export function check(ok,code = "INVALID_RESPONSE",status = "UNKNOWN") {
  if (!ok) throw new Refusal(failure(code,status));
}
export function unwrap(result) {
  if (result.status !== "READY") throw new Refusal(result);
  return result.value;
}
export async function protect(work) {
  try { return await work(); }
  catch (error) {
    return error instanceof Refusal ? error.result : failure("OPERATION_UNAVAILABLE","UNKNOWN");
  }
}

export const json = data => Buffer.from(JSON.stringify(data));
export async function load({storage,signal},name) {
  const {generation,bytes} = unwrap(await awaitProvider(signal,() => storage.snapshot(name)));
  return {generation,name,data:generation ? decode(bytes) : undefined};
}
export async function save({storage,signal},{name,generation},data,guard) {
  signal?.throwIfAborted();
  const bytes = json(data);
  const updated = unwrap(await storage.update(name,generation,() => {
    signal?.throwIfAborted();
    guard?.();
    return bytes;
  }));
  check(updated.generation === generation+1 && Buffer.from(updated.bytes).equals(bytes),"STATE_CHANGED");
  return {name,generation:updated.generation,data};
}

// Контракт профиля v1 не содержит политики отображения attach или истории
// finish. Их устанавливает отдельно доверенная интеграция по SHA-256 профиля.
// Не допускаем ни замены, ни получения эталона из ответа на проверяемый POST.
function evidenceKey(input,{profile,sha256}) {
  if (!hash(input.sha256) || input.sha256 !== sha256) return;
  const {attachNotice,originalFinish:finish} = input;
  if (fields(input,["sha256","attachNotice"]) && fields(attachNotice,["storage","readers","publication"]) &&
      Object.values(attachNotice).every(value => typeof value === "string" && value.trim() && !/\p{Cc}/u.test(value)))
    return keys.evidence(sha256);
  if (!fields(input,["sha256","originalFinish"]) || !uuid(finish?.operationId)) return;
  const {key,operationId,expected} = finish;
  const command = {action:"recover",key,subject:{operationId},expected};
  if (validateCommand(command,profile).status === "READY" && originalFinish(command,input))
    return keys.evidence(sha256,operationId);
}

/**
 * @param {import("../kernel/registry-client-types.js").RegistryClientOperationEvidence} evidence
 * @param {import("../kernel/registry-client-types.js").RegistryClientEvidenceOptions} options
 * @returns {Promise<import("../kernel/registry-client-types.js").RegistryClientResult<{sha256:string}>>}
 */
export function installRegistryOperationEvidence(evidence,options) {
  return protect(async () => {
    const input = snapshot(evidence);
    const {profile,confirm,signal,clock = {now:Date.now},storage = openState(join(homedir(),".planstage-registry"))} = options;
    check(label(profile) && typeof confirm === "function","INVALID_REQUEST","BLOCKED");
    const pin = async () => unwrap(await readPinnedProfile({profile,storage,clock}));
    const key = evidenceKey(input,await pin());
    check(key,"INVALID_EVIDENCE","BLOCKED");
    check(await awaitProvider(signal,abort => confirm({profile,...structuredClone(input)},abort)) === true,
      "CONFIRMATION_REQUIRED","BLOCKED");
    return storage.exclusive(profile,guard => protect(async () => {
      check(evidenceKey(input,await pin()) === key,"PROFILE_CHANGED","BLOCKED");
      await save({storage,signal},{name:key,generation:0},input,guard);
      return ready({sha256:input.sha256});
    }));
  });
}

// Вход и имя профиля могут измениться. Источник, адрес службы, проект,
// пространство номеров участников и сам владелец сверки остаются прежними.
export function principal({profile,pair}) {
  const {registryOrigin,sourceId,policy:{project,store},identity} = profile;
  return {registryOrigin,sourceId,project,store,userId:pair.userId,server:identity.server,repository:identity.project};
}
export function sessionKey({sha256,generation,pair}) {
  return digest([sha256,generation,pair.workspace,pair.session,pair.audience,pair.expiresAt]);
}
export function binding(session) {
  const {server,repository,...source} = principal(session);
  return {...source,audience:session.pair.audience};
}

export async function evidenceFor(options,session,command) {
  const {action,subject} = command;
  if (action !== "attach" && action !== "recover") return {};
  const id = action === "recover" ? subject.operationId : undefined;
  if (id) {
    const {data} = await load(options,keys.finish(id));
    if (data && same(data.principal,principal(session))) {
      check(originalFinish(command,data),"FINISH_MISMATCH");
      return {originalFinish:data.originalFinish};
    }
  }
  const key = keys.evidence(session.sha256,id);
  const {data,generation} = await load(options,key);
  check(generation === 1 && evidenceKey(data,session) === key,"EVIDENCE_REQUIRED");
  if (id) check(originalFinish(command,data),"FINISH_MISMATCH");
  return id ? {originalFinish:data.originalFinish} : {attachNotice:data.attachNotice};
}

export async function rememberFinish(options,session,approved,receipt,guard) {
  if (receipt.action !== "finish") return;
  const {operationId,command:{key,subject:{unit,sha},expected}} = approved;
  const originalFinish = {operationId,key,expected,unit,sha,author:session.pair.userId,publication:receipt.publication};
  const item = await load(options,keys.finish(operationId));
  const data = {principal:principal(session),originalFinish};
  if (item.generation) {
    if (same(item.data,data)) return;
    const {head,publisher,...rest} = receipt.publication;
    check(rest.state === "confirmed" && same(item.data,{...data,originalFinish:{...originalFinish,
      publication:{...rest,state:"pending"}}}),"FINISH_MISMATCH");
  }
  await save(options,item,data,guard);
}

// Повтор может не вернуть резерв, обновить current или подтвердить прежнюю
// отметку. Остальные части исхода, в том числе квитанция архива, неизменны.
export function received(row,receipt) {
  const {current,replayed,canEdit,lease,publication,...result} = receipt;
  if (row.evidence && receipt.action === "complete")
    check(row.evidence === receipt.receipt.sha256,"RECEIPT_CHANGED");
  const next = {...row,state:"received"};
  if (publication && receipt.action !== "verify") {
    const {state,publisher,head,...patch} = publication;
    result.publication = patch;
    if (state === "confirmed") next.publishedMark = digest({publisher,head});
    else check(!row.publishedMark);
  } else if (publication) result.publication = publication;
  next.result = digest(result);
  if (lease) next.lease = digest(lease);
  for (const key of ["result","lease","publishedMark"])
    check(!row[key] || row[key] === next[key],"RECEIPT_CHANGED");
  return next;
}

export function reconciled(row,decision) {
  check(row.state === "pending" || row.state === decision.decision);
  const {evidence} = decision;
  if (decision.decision === "verificationRequired") {
    if (row.verification?.evidence === evidence) {
      check(row.verification.target === decision.target);
      return {...row,verification:decision};
    }
    const seen = row.published ?? [];
    check(!seen.includes(evidence),"STALE_DECISION");
    return {...row,published:[...seen,evidence],verification:decision};
  }
  check(!row.published || decision.decision !== "noEffect");
  check(!row.evidence || row.evidence === evidence,"DECISION_CHANGED");
  return {...row,state:decision.decision,evidence};
}

// Разрешаем только одну проверку по единственной незавершённой публикации.
// Исходное закрытие остаётся заблокированным до отдельной сверки.
export function permit(journal,command,session) {
  const pending = Object.entries(journal.data).filter(([,row]) => row.state === "pending");
  const parent = command.action === "verify" && command.subject.publication;
  if (!parent) return pending.length === 0;
  if (pending.length !== 1) return false;
  const [[id,row]] = pending;
  return !row.candidate && row.verification?.audience === session.pair.audience &&
    id === parent.operationId && row.verification.digest === parent.digest &&
    same(row.verification.key,command.key) && same(row.verification.expected,command.expected) &&
    same(row.principal,principal(session));
}

export function validatedDecision(reply,approved,session) {
  if (!fields(reply,["status","reconciliation"])) return;
  const {reconciliation:value,status} = reply;
  const {operationId,digest,command:{action,key,expected}} = approved;
  const {userId:owner,audience,sourceId} = session.pair;
  const {decision,evidence,target} = value;
  if (!hash(evidence)) return;
  const match = {owner,audience,sourceId,operationId,digest,action,key,...(expected && {expected}),decision,evidence};
  if (decision === "verificationRequired") {
    if (action !== "complete" || status !== "UNKNOWN" || !sha(target)) return;
    Object.assign(match,{phase:"published",target});
  } else {
    if (status !== "READY") return;
    if (decision === "noEffect") Object.assign(match,{revoked:true,inactive:true});
    else if (decision !== "confirmed") return;
  }
  if (same(match,value)) return value;
}
