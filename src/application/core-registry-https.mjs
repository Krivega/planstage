import https from "node:https";
import { digest } from "../kernel/hash.mjs";
import { source } from "./core-registry-contract.mjs";
import { checkInstallation } from "./core-registry-state.mjs";

const MiB = 1024 * 1024;
export const connectionLost = error => ["NO_CONNECTION","ECONNREFUSED","ECONNRESET","EHOSTUNREACH",
  "ENETUNREACH","ENOTFOUND","EAI_AGAIN","ETIMEDOUT"].includes(error?.code);
const operation = /^\/v2\/operations\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const check = ok => { if (!ok) throw Error("REGISTRY_HTTPS"); };

// Маршрут задаёт адрес, метод и верхнюю границу независимо от вызывающего кода.
// P8 дополнительно сужает пределы preview/apply для конкретной команды.
function destination(profile, route, authenticated) {
  check(typeof route === "string");
  const anonymous = route === "/login/begin" || route === "/login/confirm";
  check(anonymous !== authenticated);
  const login = anonymous || route === "/login/logout";
  const list = route === "/v1/plans", read = operation.test(route);
  const preview = route === "/v1/preview", apply = route === "/v1/apply";
  check(login || list || read || preview || apply);
  const origin = login ? profile.loginOrigin : profile.registryOrigin;
  check(typeof origin === "string" && new URL(origin).origin === origin && source(origin + route));
  return {
    url:origin + route, method:list || read ? "GET" : "POST",
    size:(list ? 8 : preview ? 32 : apply || read ? 13 : 1) * MiB,
    timeout:preview || apply ? 120000 : 5000,
  };
}

function boundedBody(payload) {
  const field = name => Reflect.get(Object.getPrototypeOf(Uint8Array.prototype),name,payload);
  const size = field("byteLength");
  check(size <= MiB);
  return Buffer.from(new Uint8Array(field("buffer"),field("byteOffset"),size));
}

async function exchange(identity,profile,route,payload,limits,signal) {
  let canDisconnect = false;
  try {
    checkInstallation(import.meta.filename);
    const target = destination(profile,route,!!identity);
    if (identity) check(identity.binding === digest(profile));
    const {timeoutMs,maxBytes} = limits;
    check(Number.isSafeInteger(maxBytes) && maxBytes > 0 && maxBytes <= target.size);
    check(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= target.timeout);
    check(typeof profile.ca === "string" && profile.ca.length > 0);
    check(target.method === "GET" ? payload === undefined : payload instanceof Uint8Array);
    const body = payload === undefined ? undefined : boundedBody(payload);
    const abort = AbortSignal.any([signal,AbortSignal.timeout(timeoutMs)]);
    abort.throwIfAborted();
    canDisconnect = route === "/v1/plans";
    const response = await new Promise((resolve,reject) => {
      const req = https.request(target.url,{
        method:target.method, signal:abort, agent:false, rejectUnauthorized:true,
        ca:profile.ca, ...(identity && {cert:identity.cert,key:identity.key}),
        ...(body && {headers:{"Content-Type":"application/json","Content-Length":body.length}}),
      },resolve);
      req.once("error",reject);
      req.end(body);
    });
    try {
      if (canDisconnect && [401,403,503].includes(response.statusCode))
        return {statusCode:response.statusCode,bytes:Buffer.alloc(0)};
      canDisconnect &&= response.statusCode === 200;
      check([200,403,503].includes(response.statusCode) && !response.headers["content-encoding"]);
      const length = response.headers["content-length"];
      check(length === undefined || Number(length) <= maxBytes);
      const chunks = [];
      let size = 0;
      for await (const chunk of response) {
        size += chunk.length;
        check(size <= maxBytes);
        chunks.push(chunk);
      }
      abort.throwIfAborted();
      check(response.complete);
      return {statusCode:response.statusCode,bytes:Buffer.concat(chunks,size)};
    } finally { response.destroy(); }
  } catch (error) {
    // Ошибки транспорта могут содержать адрес, заголовки и детали TLS.
    if (canDisconnect && connectionLost(error)) throw Object.assign(Error("REGISTRY_HTTPS"),{code:"NO_CONNECTION"});
    throw Error("REGISTRY_HTTPS");
  }
}

export function request(profile,route,payload,limits,signal) {
  return exchange(undefined,profile,route,payload,limits,signal);
}

function withIdentity({cert,key},profile) {
  check(typeof cert === "string" && !!cert && typeof key === "string" && !!key);
  const identity = {cert,key,binding:digest(profile)};
  return {request:(...args) => exchange(identity,...args)};
}

/** @type {NonNullable<import("../kernel/registry-client-types.js").RegistryClientOptions["transport"]>} */
export const transport = {request,withIdentity};
