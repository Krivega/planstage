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
