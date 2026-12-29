import { isDeepStrictEqual as same } from "node:util";
import { validId } from "../kernel/document.mjs";
import { sha256 } from "../kernel/hash.mjs";
import { revisionAfter } from "../kernel/lifecycle.mjs";
import { audience } from "./core-registry-contract.mjs";
import { fields, hash, positive, proposed, sha, snapshot, validIntent, validateCommand, validStamp } from "./core-registry-commands.mjs";

/** @import { RegistryClientCommand, RegistryClientApproval, RegistryClientProfile, RegistryClientIdentity, RegistryClientResult } from "../kernel/registry-client-types.js" */

// P8 передаёт проверенные профиль и сеанс P3. lastGeneration берётся из
// полной проверки ID перед attach (0, если привязки ещё не было). Текст
// attachNotice задаёт доверенная интеграция для этого профиля до запроса.
// Для recover P8 берёт сведения из сохранённого проверенного finish либо
// после отдельной проверки V4. Действующая служба их пока не поставляет.
// Не выводим их из ответа recover и не передаём координатору чужой резерв.
/**
 * @typedef {{
 *   profile:RegistryClientProfile,
 *   pair:RegistryClientIdentity & {sourceId:string, audience:string},
 *   binding?:{registryOrigin:string,sourceId:string,project:string,store:string,userId:number,audience:string},
 *   lastGeneration?:number,
 *   attachNotice?:{storage:string,readers:string,publication:string},
 *   originalFinish?:{
 *     operationId:string, key:Extract<RegistryClientCommand,{action:"finish"}>["key"],
 *     expected:Extract<RegistryClientCommand,{action:"finish"}>["expected"],
 *     unit:string, sha:string, author:number, publication?:object
 *   }
 * }} Session
 */

const leases = ["claim","begin","renew","release"];
const terms = {leaseSeconds:1800,renewAfterSeconds:600};
const unknown = () => ({status:"UNKNOWN",reasons:[{code:"INVALID_RESPONSE"}]});
const text = value => typeof value === "string" && !!value.trim() && !/\p{Cc}/u.test(value);

function envelope(action,{profile,pair}) {
  if (pair.sourceId !== profile.sourceId || audience(profile,pair) !== pair.audience) throw Error();
  return {status:"READY",sourceId:profile.sourceId,audience:pair.audience,
    ...(!["verify","complete"].includes(action) && {reasons:[]})};
}

function validFile(change) {
  if (!fields(change,["path","before","after","content"])) return false;
  const {path,before,after,content} = change;
  if (!text(path) || /[\\:]/.test(path) || path.split("/").some(part =>
    !part || /[. ]$/.test(part) || part.toLowerCase() === ".git") ||
    before !== null && !hash(before)) return false;
  if (after === null) return before !== null && content === null;
  if (typeof content !== "string" || !hash(after)) return false;
  const bytes = Buffer.from(content,"base64");
  return bytes.toString("base64") === content && sha256(bytes) === after;
}

function validArchive(archive,id) {
  if (!fields(archive,["base","path","changes"]) || !sha(archive.base) ||
      !Array.isArray(archive.changes) || !text(archive.path)) return false;
  const match = /^openspec\/changes\/archive\/(\d{4}-\d{2}-\d{2})-(.+)$/.exec(archive.path);
  if (!match || match[2] !== id || new Date(match[1]).toISOString().slice(0,10) !== match[1]) return false;
  const active = "openspec/changes/"+id+"/";
  const archived = archive.path+"/";
  const files = new Map();
  for (const change of archive.changes) {
    if (!validFile(change) || files.has(change.path)) return false;
    files.set(change.path,change);
  }
  if (!["tasks.md","proposal.md","stages.yaml"].every(file => files.has(active+file))) return false;
  // У родителя не может одновременно быть содержимое и дочерний путь.
  const paths = [...files.keys()].map(path => path+"/").sort();
  if (paths.some((path,i) => i > 0 && path.startsWith(paths[i-1]))) return false;
  const spec = /^specs\/[^/]+\/spec\.md$/;
  for (const [path,{before,after}] of files) {
    if (path.startsWith(active)) {
      const file = path.slice(active.length);
      if (after !== null || files.get(archived+file)?.after !== before ||
          spec.test(file) && !files.has("openspec/"+file)) return false;
    } else if (path.startsWith(archived)) {
      if (before !== null || files.get(active+path.slice(archived.length))?.before !== after) return false;
    } else {
      const file = path.slice("openspec/".length);
      if (!path.startsWith("openspec/") || !spec.test(file) || !files.has(active+file)) return false;
    }
  }
  return true;
}

/**
 * @param {unknown} reply
 * @param {RegistryClientCommand} command
 * @param {Session} session
 * @returns {RegistryClientResult<RegistryClientApproval>}
 */
export function validatePreview(reply,command,session) {
  try {
    const checked = validateCommand(command,session.profile);
    if (checked.status !== "READY") return unknown();
    const {action,key} = checked.value;
    const value = snapshot(reply);
    const {approved,archive} = value;
    if (!proposed(approved,checked.value)) return unknown();
    if (action === "recover" && !originalFinish(checked.value,session)) return unknown();
    const expected = {...envelope(action,session),approved,route:{status:"READY",reasons:[],key}};
    if (action === "attach") {
      const notice = snapshot(session.attachNotice);
      if (!fields(notice,["storage","readers","publication"]) || !Object.values(notice).every(text)) return unknown();
      Object.assign(expected.route,notice);
    }
    if (leases.includes(action)) expected.terms = {...terms,userId:session.pair.userId};
    if (action === "complete") {
      if (!validArchive(archive,key.id) || sha256(JSON.stringify(archive)) !== approved.confirmation.archiveHash)
        return unknown();
      expected.archive = archive;
    }
    if (same(value,expected)) return {status:"READY",value:approved};
  } catch { /* Ошибки разбора не включаем в результат. */ }
  return unknown();
}

function validPeriod({renewAt,expiresAt}) {
  return positive(renewAt) && positive(expiresAt) &&
    expiresAt-renewAt === (terms.leaseSeconds-terms.renewAfterSeconds)*1000;
}

function checkLease(reply,subject,expected,elapsedMs) {
  const {action,stamp,canEdit,replayed,lease,current} = reply;
  if (typeof canEdit !== "boolean" || canEdit && (action !== "begin" || replayed) ||
      replayed !== undefined && replayed !== true) return false;
  expected.canEdit = canEdit;
  if (replayed) expected.replayed = true;
  if (action === "release" || replayed && !lease && !current) return true;
  if (!fields(lease,["unit","leaseId","leaseGeneration","renewAt","expiresAt"]) ||
      !fields(current,["stamp","now","renewAt","expiresAt"]) ||
      !validPeriod(lease) || !validPeriod(current) || !positive(current.now) ||
      current.expiresAt < lease.expiresAt || current.now < current.expiresAt-terms.leaseSeconds*1000 ||
      current.now >= current.expiresAt || canEdit && elapsedMs >= current.expiresAt-current.now ||
      !validStamp(current.stamp,stamp) || current.stamp.stateVersion < stamp.stateVersion ||
      !same(current.stamp,{...stamp,stateVersion:current.stamp.stateVersion}) ||
      lease.unit !== subject.unit || !hash(lease.leaseId) || !positive(lease.leaseGeneration) ||
      action !== "claim" && (lease.leaseId !== subject.leaseId || lease.leaseGeneration !== subject.leaseGeneration))
    return false;
  Object.assign(expected,{lease,current});
  return true;
}

function singleMark({before,after,unit,beforeHash,afterHash}) {
  if (typeof before !== "string" || typeof after !== "string" || before.length !== after.length ||
      Buffer.byteLength(before) > 1024*1024 || Buffer.byteLength(after) > 1024*1024 ||
      sha256(before) !== beforeHash || sha256(after) !== afterHash) return false;
  let index = 0;
  while (index < before.length && before[index] === after[index]) index++;
  if (before[index] !== " " || after[index] !== "x" || before.slice(index+1) !== after.slice(index+1)) return false;
  const start = before.lastIndexOf("\n",index-1)+1;
  const end = before.indexOf("\n",index);
  const line = before.slice(index,end < 0 ? undefined : end);
  return /^\s*(?:[-+*]|\d{1,9}[.)])\s*\[$/.test(before.slice(start,index)) &&
    /^ \]\s*\d+\.\d+\\?\s+(\S+)/.exec(line)?.[1] === unit;
}

function validPublication(publication,{unit,author,operationId,sha:source,key:{id}}) {
  if (!singleMark(publication)) return false;
  const {before,after,beforeHash,afterHash,state,publisher,head} = publication;
  const expected = {unit,author,operationId,sha:source,branch:"plans/"+id+"/progress",
    path:"openspec/changes/"+id+"/tasks.md",before,after,beforeHash,afterHash,state:"pending"};
  if (state === "confirmed" && positive(publisher) && sha(head))
    Object.assign(expected,{state,publisher,head});
  return same(publication,expected);
}

export function originalFinish({key,subject,expected},session) {
  const original = snapshot(session.originalFinish);
  const required = ["operationId","key","expected","unit","sha","author"];
  if (Object.hasOwn(original,"publication")) required.push("publication");
  if (!fields(original,required) || !positive(original.author) || !validId(original.unit) || !sha(original.sha) ||
      !same(original.key,key) || original.operationId !== subject.operationId ||
      !validStamp(original.expected,key)) return;
  const {stateVersion} = original.expected;
  if (stateVersion > expected.stateVersion || !same(original.expected,{...expected,stateVersion})) return;
  if (original.publication !== undefined && !validPublication(original.publication,original)) return;
  return original;
}

function checkPublication({publication,action},approved,session,expected) {
  const {key,subject} = approved.command;
  const original = action === "finish"
    ? {operationId:approved.operationId,key,unit:subject.unit,sha:subject.sha,author:session.pair.userId}
    : originalFinish(approved.command,session);
  if (!original || !validPublication(publication,original)) return false;
  // Только незавершённый finish может ещё продвинуть версию при recover.
  if (action === "recover" && original.expected.stateVersion === approved.command.expected.stateVersion)
    expected.stamp.stateVersion++;
  expected.publication = publication;
  if (!original.publication) return true;
  if (original.publication.state === "confirmed") return same(original.publication,publication);
  const {publisher,head,...patch} = publication;
  return same(original.publication,{...patch,state:"pending"});
}

// intent — хранимое одобрение исходного просмотра. Ответы summary и ошибки
// не доказывают исход эффекта. Разрешение на правку проверяет только P8.
/**
 * @param {unknown} reply
 * @param {RegistryClientApproval} intent
 * @param {Session} session
 * @param {number} elapsedMs
 * @returns {RegistryClientResult<Record<string,unknown>>}
 */
export function validateReceipt(reply,intent,session,elapsedMs) {
  try {
    // Привязка сохранена вместе с намерением до POST. В частности,
    // один ключ attach не содержит ни источника, ни проекта.
    const {registryOrigin,sourceId,policy:{project,store}} = session.profile;
    const {userId,audience} = session.pair;
    if (!same(session.binding,{registryOrigin,sourceId,project,store,userId,audience})) return unknown();
    const saved = snapshot(intent);
    if (!validIntent(saved,session.profile) || !Number.isFinite(elapsedMs) || elapsedMs < 0) return unknown();
    const {command,operationId,digest,confirmation} = saved;
    const {action,key,subject} = command;
    const value = snapshot(reply);
    const {stamp,receipt} = value;
    const binding = action === "attach" ? {project:session.profile.policy.project,store:session.profile.policy.store,
      id:key.id,generation:session.lastGeneration+1} : key;
    if (!validStamp(stamp,binding)) return unknown();
    const expected = {...envelope(action,session),action,operationId,digest,stamp:{...command.expected}};
    if (["activate","revise","begin","finish","complete"].includes(action)) expected.stamp.stateVersion++;
    if (action === "attach") {
      if (!Number.isSafeInteger(session.lastGeneration) || session.lastGeneration < 0 ||
          stamp.revision !== 1 || stamp.stateVersion !== 2) return unknown();
      expected.stamp = stamp;
    } else if (action === "activate" || action === "revise") {
      expected.stamp.revision = revisionAfter(command.expected,action,stamp.intent);
      expected.stamp.intent = stamp.intent;
    } else if (leases.includes(action)) {
      if (!checkLease(value,subject,expected,elapsedMs)) return unknown();
    } else if (["finish","recover"].includes(action)) {
      if (!checkPublication(value,saved,session,expected)) return unknown();
    } else if (action === "verify" && subject.publication) {
      expected.publication = subject.publication;
    } else if (action === "complete") {
      if (!fields(receipt,["id","sha256"]) || !hash(receipt.sha256) || receipt.id !== "sha256:"+receipt.sha256)
        return unknown();
      Object.assign(expected,{receipt,verification:subject.verification,archiveHash:confirmation.archiveHash});
    }
    if (!same(value,expected)) return unknown();
    if (leases.includes(action)) value.canEdit = false;
    return {status:"READY",value};
  } catch {
    return unknown();
  }
}
