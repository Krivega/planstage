import { isDeepStrictEqual as same, types } from "node:util";
import { validId } from "../kernel/document.mjs";

/** @import { RegistryClientCommand, RegistryClientApproval, RegistryClientProfile, RegistryClientResult } from "../kernel/registry-client-types.js" */

export const positive = n => Number.isSafeInteger(n) && n > 0;
export const hash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
export const sha = value => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
export const uuid = value => typeof value === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
export const fields = (value,keys) => value !== null && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value,key));

// Для вызова из JS действуют те же ограничения, что после строгого разбора
// байтов. Копируем только данные, не вызывая геттеры или toJSON клиента.
export function snapshot(input,depth = 0,copies = new Map()) {
  if (input === null || typeof input === "boolean" || Number.isSafeInteger(input) ||
      typeof input === "string" && input.isWellFormed()) return input;
  if (depth > 12 || typeof input !== "object" || types.isProxy(input)) throw Error();
  if (copies.has(input)) return copies.get(input);
  const array = Array.isArray(input);
  if (Object.getPrototypeOf(input) !== (array ? Array.prototype : Object.prototype)) throw Error();
  const keys = Reflect.ownKeys(input);
  if (array && keys.length !== input.length+1) throw Error();
  const value = array ? [] : {};
  for (const key of keys) {
    if (array && key === "length") continue;
    const field = Object.getOwnPropertyDescriptor(input,key);
    if (typeof key !== "string" || key === "__proto__" || !field.enumerable || !Object.hasOwn(field,"value") ||
        array && key !== String(value.length)) throw Error();
    value[key] = snapshot(field.value,depth+1,copies);
  }
  copies.set(input,value);
  return value;
}

export function validStamp(stamp,key) {
  return fields(stamp,["project","store","id","generation","revision","policyRevision","intent","stateVersion"]) &&
    ["project","store","id","generation"].every(field => stamp[field] === key[field]) &&
    [stamp.generation,stamp.revision,stamp.policyRevision,stamp.stateVersion].every(positive) && hash(stamp.intent);
}

function branch(value) {
  return typeof value === "string" && !!value && !value.startsWith("-") && value !== "HEAD" &&
    !/[\s\p{Cc}~^:?*\[\\]/u.test(value) && !value.includes("..") && !value.includes("@{") &&
    !value.endsWith(".") && value.split("/").every(part => part && !part.startsWith(".") && !part.endsWith(".lock"));
}

function validSubject(action,subject) {
  switch (action) {
    case "attach": case "activate": case "revise": return sha(subject);
    case "claim": return fields(subject,["unit"]) && validId(subject.unit);
    case "recover": return fields(subject,["operationId"]) && uuid(subject.operationId);
    case "complete": return fields(subject,["verification"]) && uuid(subject.verification);
    case "verify": {
      const parent = subject?.publication;
      return subject?.mode === "final" && (fields(subject,["mode"]) ||
        fields(subject,["mode","publication"]) && fields(parent,["operationId","digest"]) &&
        uuid(parent.operationId) && hash(parent.digest));
    }
    case "begin": case "renew": case "release": case "finish": {
      const fence = ["unit","leaseId","leaseGeneration"];
      if (!validId(subject?.unit) || !hash(subject.leaseId) || !positive(subject.leaseGeneration)) return false;
      if (action === "begin") return fields(subject,[...fence,"branch","head","materials"]) &&
        branch(subject.branch) && sha(subject.head) && sha(subject.materials);
      if (action === "finish") return fields(subject,[...fence,"sha"]) && sha(subject.sha);
      return fields(subject,fence);
    }
    default: return false;
  }
}

// Нужен весь проверенный профиль. Редакция установленного файла policy
// независима от policyRevision журнала в expected, её сверяют через свежий stamp.
function validCommand(command,profile,writing) {
  const {action,key,subject,expected} = command;
  const {policy,sourceId,writes,conventions} = profile;
  const {id} = key;
  if (writing && (!writes?.actions.includes(action) || !writes.ids.includes(id))) return false;
  if (!validSubject(action,subject) ||
      !validId(id) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || id === "archive" ||
      !id.startsWith(conventions.prefix ?? "") || key.kind !== "shared") return false;
  if (action === "attach") return fields(command,["action","key","subject"]) && fields(key,["kind","id"]);
  return fields(command,["action","key","subject","expected"]) &&
    fields(key,["kind","project","store","id","generation","sourceId"]) &&
    key.project === policy.project && key.store === policy.store && key.sourceId === sourceId &&
    validStamp(expected,key);
}

/**
 * @param {unknown} input
 * @param {RegistryClientProfile} profile
 * @returns {RegistryClientResult<RegistryClientCommand>}
 */
export function validateCommand(input,profile) {
  try {
    const value = snapshot(input);
    if (validCommand(value,profile,true)) return {status:"READY",value};
  } catch { /* Не возвращаем чужие данные из исключения. */ }
  return {status:"BLOCKED",reasons:[{code:"INVALID_COMMAND"}]};
}

export function proposed(value,command) {
  const {operationId,digest,confirmation} = value;
  const required = ["command","operationId","digest"];
  if (!uuid(operationId) || !hash(digest) || !same(command,value.command)) return false;
  const {action,subject,expected} = command;
  if ([subject.operationId,subject.publication?.operationId,subject.verification].includes(operationId)) return false;
  if (["begin","finish","recover"].includes(action)) return fields(value,[...required,"confirmation"]) &&
    same(confirmation,{operationId,digest,expected});
  if (action === "complete") return fields(value,[...required,"confirmation"]) &&
    fields(confirmation,["archiveHash"]) && hash(confirmation.archiveHash);
  return fields(value,required);
}

/**
 * @param {unknown} input
 * @param {RegistryClientApproval} saved original approval from the validated preview
 * @param {RegistryClientProfile} profile
 * @returns {RegistryClientResult<RegistryClientApproval>}
 */
export function validateApproval(input,saved,profile) {
  try {
    const value = snapshot(input);
    if (same(value,snapshot(saved)) && validCommand(value.command,profile,true) && proposed(value,value.command))
      return {status:"READY",value};
  } catch { /* Не возвращаем данные просмотра. */ }
  return {status:"BLOCKED",reasons:[{code:"INVALID_APPROVAL"}]};
}

// Только сверка уже сохранённого намерения. Право на новый POST
// независимо проверяется через validateApproval с точным просмотром.
export function validIntent(value,profile) {
  return validCommand(value.command,profile,false) && proposed(value,value.command);
}
