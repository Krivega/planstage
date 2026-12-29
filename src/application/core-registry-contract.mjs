import { X509Certificate } from "node:crypto";
import { types } from "node:util";
import { sha256 } from "../kernel/hash.mjs";

/** @import { RegistryClientPin, RegistryClientProfile, RegistryClientResult } from "../kernel/registry-client-types.js" */

const actions = new Set(["attach", "activate", "revise", "claim", "begin", "renew", "release",
  "finish", "recover", "verify", "complete"]);
const positive = value => Number.isSafeInteger(value) && value > 0;
const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
const hash = value => matches(value, /^[0-9a-f]{64}$/);
const token = value => matches(value, /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,126}$/);
export const label = value => token(value) && !Object.hasOwn(Object.prototype, value);
const list = (items, valid) => Array.isArray(items) && items.length > 0 &&
  new Set(items).size === items.length && items.every(valid);
const host = value => typeof value === "string" && value.length <= 253 &&
  value.split(".").every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part));

function fields(row, required, optional = []) {
  return row !== null && typeof row === "object" && Object.getPrototypeOf(row) === Object.prototype &&
    required.every(key => Object.hasOwn(row, key)) &&
    Reflect.ownKeys(row).every(key => (required.includes(key) || optional.includes(key)) &&
      Object.hasOwn(Object.getOwnPropertyDescriptor(row, key), "value"));
}

// Сканируем исходные токены до JSON.parse объекта. Имена сравниваются после
// декодирования экранирования. У версии 1 все числа целые, без округления дробей.
export function decode(bytes) {
  const raw = new TextDecoder("utf-8", {fatal:true, ignoreBOM:true}).decode(bytes);
  const tokens = /"(?:[^"\\]|\\.)*"[ \t\r\n]*:?|[{}]|[\[\],: \t\r\n]+|[0-9]+|true|false|null/y;
  const stack = [];
  while (tokens.lastIndex < raw.length) {
    const match = tokens.exec(raw);
    if (!match) throw Error();
    const [part] = match;
    if (part === "{") stack.push(new Set());
    else if (part === "}") stack.pop();
    else if (part.startsWith('"') && part.endsWith(":")) {
      const key = JSON.parse(part.slice(0,-1));
      if (stack.at(-1).has(key)) throw Error();
      stack.at(-1).add(key);
    }
  }
  return JSON.parse(raw);
}

const states = ["draft","active","preparing","completed","cancelled","superseded"];
export const listState = value => states.includes(value);
export const listText = value => typeof value === "string" && value.trim() && !/\p{Cc}/u.test(value) && value.isWellFormed();

function publicationValid(value) {
  const shape = (...extra) => fields(value,["unit","operationId","author","state",...extra]);
  return listText(value?.unit) && positive(value.author) &&
    matches(value.operationId,/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/) &&
    (value.state === "unknown" && shape() ||
      value.state === "pending" && shape("message") && listText(value.message) ||
      value.state === "confirmed" && shape("publisher","head") && positive(value.publisher) &&
        matches(value.head,/^[a-f0-9]{40}$/));
}

function stampValid(stamp,key) {
  return fields(stamp,["project","store","id","generation","revision","policyRevision","intent","stateVersion"]) &&
    ["project","store","id","generation"].every(field => stamp[field] === key[field]) &&
    [stamp.revision,stamp.policyRevision,stamp.stateVersion].every(positive) &&
    matches(stamp.intent,/^[a-f0-9]{64}$/);
}

export function validRows(rows,policy,shared) {
  if (!Array.isArray(rows)) return false;
  const seen = new Set();
  const ownerValid = value => listText(value) && (shared?.conventions.owner !== "decimal" ||
    positive(Number(value)) && String(Number(value)) === value);
  let source = shared?.sourceId;
  for (const row of rows) {
    if (!fields(row,["key","state","archived","leases","nextAction"],["stamp","publication","history"])) return false;
    const {key,leases,history,stamp,state,archived,publication} = row;
    if (!fields(key,["project","store","kind","sourceId","id","generation"])) return false;
    const {project,store,kind,sourceId,id,generation} = key;
    source ??= sourceId;
    const full = JSON.stringify([project,store,kind,sourceId,id,generation]);
    if (seen.has(full) || project !== policy.project || store !== policy.store || !listText(sourceId) ||
        sourceId !== source || kind !== (shared ? "shared" : "local") || !positive(generation) ||
        !matches(id,/^[a-z0-9]+(?:-[a-z0-9]+)*$/) || id === "archive" || !label(id) ||
        !id.startsWith(shared?.conventions.prefix ?? "") || !listState(state) ||
        typeof archived !== "boolean" || row.nextAction !== "history") return false;
    // Фильтр архива не должен скрыть открытую привязку или обойти проверку stamp.
    if (archived && !["completed","cancelled","superseded"].includes(state)) return false;
    seen.add(full);
    if (!Array.isArray(leases) || leases.some(item => !fields(item,["unit","owner","expiresAt"]) ||
        !listText(item.unit) || !ownerValid(item.owner) || !positive(item.expiresAt))) return false;
    if (leases.length && (state !== "active" || archived ||
        new Set(leases.map(lease => lease.unit)).size !== leases.length)) return false;
    if ((shared || history !== undefined) && (!Array.isArray(history) || history.some(event =>
        !fields(event,["type","subject","actor"]) || !listText(event.type) || event.subject !== id || !listText(event.actor))))
      return false;
    if (stamp !== undefined && !stampValid(stamp,key) ||
        publication !== undefined && !publicationValid(publication)) return false;
    // Подтверждение CI может увеличить версию без события, а record
    // сопровождает основное событие. Проверяем только нижнюю границу.
    if (stamp && history) {
      const changes = history.filter(event => ["prepare","activate","revise","begin","finish",
        "complete","cancel","supersede","archive"].includes(event.type));
      if (stamp.stateVersion < 1+changes.length) return false;
    }
    if (!stamp && !archived && ["draft","active"].includes(state) && shared?.writes?.ids.includes(id)) return false;
  }
  return true;
}

// Диагностируем только гарантии ответа для ожидаемых источника и сеанса.
// undefined — неверная структура или привязка. Пустой массив не заменяет проверку строк.
export function listProtocolIssues(data,profile,audience) {
  if (!fields(data,["status","reasons","rows","sourceId","audience"],
      ["complete","operationReadVersion","serviceRevision"]) ||
      data.status !== "READY" || !Array.isArray(data.reasons) || data.reasons.length ||
      !Array.isArray(data.rows) || data.sourceId !== profile.sourceId || data.audience !== audience) return;
  const complete = Object.hasOwn(data,"complete") ? data.complete : undefined;
  const version = Object.hasOwn(data,"operationReadVersion") ? data.operationReadVersion : undefined;
  const revision = Object.hasOwn(data,"serviceRevision") ? data.serviceRevision : undefined;
  if (complete !== undefined && typeof complete !== "boolean" ||
      version !== undefined && !positive(version) || revision !== undefined && !token(revision)) return;
  const reasons = [];
  if (complete !== true) reasons.push({code:"LIST_COMPLETENESS_UNCONFIRMED"});
  if (version !== 2) reasons.push({code:"OPERATION_READ_V2_REQUIRED"});
  if (revision !== profile.serviceRevision) reasons.push({code:"SERVICE_REVISION_UNCONFIRMED"});
  // У прежнего формата нет трёх гарантий и может не быть stamp черновика.
  // Этот вариант пригоден только для объяснения отказа, строки из него не выдаём.
  if (reasons.length) {
    const legacy = complete === undefined && version === undefined && revision === undefined;
    const source = legacy ? {sourceId:profile.sourceId,conventions:profile.conventions} : profile;
    if (!validRows(data.rows,profile.policy,source)) return;
  }
  return reasons;
}

// URL должны быть точными. Не нормализуем явные учётные данные, порт,
// путь или пустой '?' / '#' до сравнения с доверенным значением.
function web(value, origin = false) {
  if (typeof value !== "string") return false;
  const url = new URL(value);
  return url.protocol === "https:" && host(url.hostname) && url.port !== "0" &&
    (origin ? value === url.origin : value === url.origin + url.pathname &&
      /^(\/[a-zA-Z0-9._~-]+)+$/.test(url.pathname));
}

export function source(value) {
  if (typeof value !== "string" || !value.startsWith("/")) return web(value);
  return !/[\\\p{Cc}]/u.test(value) && value.slice(1).split("/").every(part =>
    part.trim() === part && !["", ".", "..", ".git"].includes(part.toLowerCase()));
}

function authority(pem, now) {
  if (typeof pem !== "string") throw Error();
  const certificate = new X509Certificate(pem);
  if (!certificate.ca || certificate.validFromDate.getTime() > now || certificate.validToDate.getTime() <= now ||
      certificate.toString().trimEnd() !== pem.replaceAll("\r\n", "\n").replace(/\n$/, "")) throw Error();
  return certificate.publicKey;
}

export function policyValid(policy) {
  if (!fields(policy, ["version", "revision", "project", "store", "settingsVersion", "coreVersions",
    "registry", "exclusivity", "projectHash", "policyHash", "delivery"])) return false;
  const {delivery} = policy;
  return policy.version === 1 && positive(policy.revision) && label(policy.project) && label(policy.store) &&
    policy.settingsVersion === 4 && policy.registry === "local" && policy.exclusivity === "task" &&
    list(policy.coreVersions, v => matches(v, /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9]+(?:[.-][a-zA-Z0-9]+)*)?$/)) &&
    hash(policy.projectHash) && hash(policy.policyHash) &&
    fields(delivery, ["strategy", "dependency", "stageDependency", "target", "server"]) &&
    ["plan","stage","group","incremental","manual"].includes(delivery.strategy) &&
    ["done","delivered"].includes(delivery.dependency) && ["done","delivered"].includes(delivery.stageDependency) &&
    (delivery.strategy !== "stage" || delivery.dependency === "delivered" && delivery.stageDependency === "delivered") &&
    host(delivery.server) && typeof delivery.target === "string" &&
    delivery.target.split("/").every(part => token(part) && !part.includes("..") && !/[.]$|\.lock$/.test(part));
}

function identityValid(identity) {
  if (!fields(identity, ["server", "project", "authorizationUrl", "redirectUri", "clientId", "scope",
    "context", "certificatePrefix", "maxLifetimeSeconds"])) return false;
  const {server, project, authorizationUrl, redirectUri, clientId, scope, context, certificatePrefix,
    maxLifetimeSeconds} = identity;
  const callback = new URL(redirectUri);
  return host(server) && positive(project) && web(authorizationUrl) &&
    new URL(authorizationUrl).host === server &&
    web(redirectUri.replace(/^http:/, "https:")) && callback.protocol === "http:" &&
    callback.hostname === "127.0.0.1" && positive(Number(callback.port)) &&
    token(clientId) && scope === "read_user" && token(context) && token(certificatePrefix) &&
    certificatePrefix.length <= 48 && positive(maxLifetimeSeconds) && maxLifetimeSeconds <= 28800;
}

function rulesValid({conventions, writes}) {
  if (!fields(conventions, [], ["prefix", "owner"])) return false;
  const {prefix, owner} = conventions;
  if (owner !== undefined && !["decimal","text"].includes(owner)) return false;
  if (prefix !== undefined && !matches(prefix, /^[a-z0-9]+(?:-[a-z0-9]+)*-?$/)) return false;
  if (writes === undefined) return true;
  return fields(writes, ["ids", "actions"]) && list(writes.actions, action => actions.has(action)) &&
    list(writes.ids, id => label(id) && id !== "archive" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) &&
      id.startsWith(prefix ?? ""));
}

function valid(profile, pin, now) {
  return fields(profile, ["version", "name", "revision", "protocol", "expiresAt", "sourceId",
    "serviceRevision", "policy", "loginOrigin", "registryOrigin", "ca", "clientCa", "identity",
    "conventions"], ["writes"]) &&
    profile.version === pin.version && profile.name === pin.name && profile.revision === pin.revision &&
    profile.protocol === 1 && positive(now) && positive(profile.expiresAt) && profile.expiresAt > now &&
    label(profile.sourceId) && token(profile.serviceRevision) && policyValid(profile.policy) &&
    web(profile.loginOrigin, true) && web(profile.registryOrigin, true) &&
    identityValid(profile.identity) && rulesValid(profile) &&
    !authority(profile.ca, now).equals(authority(profile.clientCa, now));
}

const typedArray = Object.getPrototypeOf(Uint8Array.prototype);
const viewField = (view, field) => Reflect.get(typedArray, field, view);

// Не читаем свойства самого объекта. Фиксированный диапазон не растёт
// вместе с SharedArrayBuffer между проверкой размера и копированием.
function boundedView(bytes) {
  if (!types.isUint8Array(bytes)) return;
  const length = viewField(bytes, "byteLength");
  if (length > 65536) return;
  return new Uint8Array(viewField(bytes, "buffer"), viewField(bytes, "byteOffset"), length);
}

/**
 * @param {Uint8Array} bytes
 * @param {RegistryClientPin} pin
 * @param {number} now Unix time in milliseconds
 * @returns {RegistryClientResult<RegistryClientProfile>}
 */
export function parseProfile(bytes, pin, now) {
  const blocked = code => ({status: "BLOCKED", reasons: [{code}]});
  let view;
  try {
    view = boundedView(bytes);
  } catch {
    return blocked("PROFILE_SIZE");
  }
  if (!view) return blocked("PROFILE_SIZE");
  try {
    if (!fields(pin, ["from", "sha256", "name", "version", "revision"]) || !hash(pin.sha256) ||
        !label(pin.name) || pin.version !== 1 || !positive(pin.revision) || !source(pin.from))
      return blocked("PROFILE_PIN");
  } catch {
    return blocked("PROFILE_PIN");
  }
  try {
    const raw = new Uint8Array(view);
    if (raw.byteLength !== view.byteLength || raw.byteLength > 65536) return blocked("PROFILE_SIZE");
    if (sha256(raw) !== pin.sha256) return blocked("PROFILE_DIGEST");
    const value = decode(raw);
    if (valid(value, pin, now)) return {status: "READY", value};
  } catch {
    // Ошибки разбора могут раскрывать путь, содержимое профиля или сертификата.
  }
  return blocked("PROFILE_INVALID");
}

/**
 * @param {RegistryClientProfile} profile
 * @param {import("../kernel/registry-client-types.js").RegistryClientLoginProof} proof
 * @returns {Uint8Array}
 */
export function loginBytes(profile, proof) {
  const {context, server, project} = profile.identity;
  return new TextEncoder().encode(JSON.stringify([context, server, project, proof.state,
    sha256(proof.csr), sha256(proof.code), sha256(proof.verifier)]));
}

/**
 * @param {RegistryClientProfile} profile
 * @param {import("../kernel/registry-client-types.js").RegistryClientIdentity} identity
 * @returns {string}
 */
export function audience(profile, identity) {
  const {server, project} = profile.identity;
  const {userId, workspace, session} = identity;
  if (!positive(userId) || !matches(workspace, /^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/) ||
      !matches(session, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/))
    throw Error("INVALID_IDENTITY");
  return sha256(JSON.stringify([server, String(project), userId, workspace, session]));
}
