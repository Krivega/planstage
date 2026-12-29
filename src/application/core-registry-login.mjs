import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { sha256 } from "../kernel/hash.mjs";
import { audience, decode, listProtocolIssues, loginBytes } from "./core-registry-contract.mjs";
import { checkInstallation } from "./core-registry-state.mjs";
import { awaitProvider, pinProfile, profileKeys, readPinnedProfile, readRevocationProfile } from "./core-registry-trust.mjs";

/** @import { RegistryClientResult, RegistryClientStatus, RegistryClientLogout } from "../kernel/registry-client-types.js" */

const ready = value => ({status:"READY",value});
const failure = (code,status = "BLOCKED") => ({status,reasons:[{code}]});
const json = value => Buffer.from(JSON.stringify(value));
const token = () => randomBytes(32).toString("base64url");
const lifetime = 300000;

class Refusal extends Error {
  constructor(result) { super(); this.result = result; }
}
class IncompatibleList extends Refusal {}
function requireThat(ok,code) {
  if (!ok) throw new Refusal(failure(code));
}
function unwrap(result) {
  if (result.status !== "READY") throw new Refusal(result);
  return result.value;
}
async function protect(work) {
  try { checkInstallation(import.meta.filename); } catch { return failure("INSTALLATION_PATH"); }
  try { return await work(); }
  catch (error) {
    return error instanceof Refusal ? error.result : failure("LOGIN_UNAVAILABLE","UNKNOWN");
  }
}

function exact(value,fields) {
  return value && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value,field));
}

// PKCS#10 с единственным CN, пустыми атрибутами и готовым SPKI из Node.
// Для P-256 и ограниченного профилем CN длина каждого элемента < 256.
function der(tag,...parts) {
  const bytes = Buffer.concat(parts);
  requireThat(bytes.length < 256,"CSR_SIZE");
  const size = bytes.length < 128 ? [bytes.length] : [0x81,bytes.length];
  return Buffer.concat([Buffer.from([tag,...size]),bytes]);
}
function credentials({certificatePrefix}) {
  const {privateKey,publicKey} = generateKeyPairSync("ec",{namedCurve:"prime256v1"});
  const name = der(0x0c,Buffer.from(certificatePrefix.replace(/-$/,"")));
  const subject = der(0x30,der(0x31,der(0x30,Buffer.from("0603550403","hex"),name)));
  const spki = publicKey.export({type:"spki",format:"der"});
  const info = der(0x30,Buffer.from([2,1,0]),subject,spki,der(0xa0));
  const algorithm = Buffer.from("300a06082a8648ce3d040302","hex");
  const signature = der(3,Buffer.from([0]),sign("sha256",info,privateKey));
  const lines = der(0x30,info,algorithm,signature).toString("base64").match(/.{1,64}/g);
  const csr = ["-----BEGIN CERTIFICATE REQUEST-----",...lines,"-----END CERTIFICATE REQUEST-----",""].join("\n");
  return {key:privateKey.export({type:"pkcs8",format:"pem"}),csr,fingerprint:sha256(spki)};
}

function authorize({authorizationUrl,redirectUri,clientId,scope},challenge,begin) {
  const {state,url} = begin;
  const params = new URLSearchParams({response_type:"code",client_id:clientId,scope,redirect_uri:redirectUri,
    state,code_challenge:challenge,code_challenge_method:"S256"});
  requireThat(exact(begin,["state","url"]) && typeof state === "string" && /^[\w-]{43}$/.test(state) &&
    Buffer.from(state,"base64url").toString("base64url") === state && url === authorizationUrl+"?"+params,
    "AUTHORIZATION_INVALID");
}

async function reserve(redirectUri) {
  const {origin,host,port,pathname} = new URL(redirectUri);
  let launch, pending;
  const server = createServer({maxHeaderSize:8192,requestTimeout:5000,headersTimeout:5000},(req,res) => {
    res.setHeader("Connection","close");
    res.setHeader("Cache-Control","no-store");
    res.setHeader("Referrer-Policy","no-referrer");
    res.setHeader("Content-Security-Policy","default-src 'none'; frame-ancestors 'none'");
    res.setHeader("Content-Type","text/plain; charset=utf-8");
    const invalid = () => res.writeHead(400).end();
    if (!pending || req.method !== "GET" || req.headersDistinct.host?.length !== 1 || req.headers.host !== host ||
        req.headers["transfer-encoding"] !== undefined || req.headers["content-length"] !== undefined) return invalid();
    if (launch) {
      if (req.url !== launch) return invalid();
      launch = undefined;
      return res.writeHead(302,{Location:pending.url}).end();
    }
    if (!req.url.startsWith(pathname+"?") || req.url.includes("#")) return invalid();
    const params = new URLSearchParams(req.url.slice(pathname.length+1));
    if (params.getAll("state").length !== 1 || params.get("state") !== pending.state ||
        new Set(params.keys()).size !== params.size) return invalid();
    const denied = params.has("error") && !params.has("code");
    const code = params.get("code");
    if (!denied && (params.size !== 2 || !code || code.length > 2048 || !/^[\w.~+/-]+=*$/.test(code))) return invalid();
    const {resolve} = pending;
    pending = undefined;
    res.end("Вернитесь в терминал для проверки входа.");
    resolve(denied ? undefined : code);
  });
  server.maxConnections = 32;
  server.setTimeout(5000,socket => socket.destroy());
  try {
    server.listen({host:"127.0.0.1",port:Number(port),exclusive:true});
    await once(server,"listening");
  } catch { throw new Refusal(failure("CALLBACK_UNAVAILABLE")); }
  return {
    async wait(begin,browser,signal) {
      const {promise,resolve,reject} = Promise.withResolvers();
      pending = {...begin,resolve};
      launch = "/start/"+token();
      signal.throwIfAborted();
      const cancel = () => reject(Error());
      signal.addEventListener("abort",cancel,{once:true});
      try {
        Promise.resolve(browser.open(origin+launch,signal)).catch(reject);
        const code = await promise;
        requireThat(code,"LOGIN_DENIED");
        return code;
      } finally { signal.removeEventListener("abort",cancel); }
    },
    close() { pending = undefined; server.close(); server.closeAllConnections(); },
  };
}

async function request(options,profile,route,body,pair,signal = options.signal) {
  const limits = {timeoutMs:5000,maxBytes:route === "/v1/plans" ? 8*1024*1024 : 16384};
  const {statusCode,bytes} = await awaitProvider(signal,abort => {
    profile = structuredClone(profile);
    const client = pair ? options.transport.withIdentity({cert:pair.cert,key:pair.key},profile) : options.transport;
    abort.throwIfAborted();
    return client.request(profile,route,body && json(body),limits,abort);
  },limits.timeoutMs,route === "/login/confirm");
  requireThat(statusCode === 200 && bytes instanceof Uint8Array && bytes.length <= limits.maxBytes,"LOGIN_RESPONSE");
  return {data:decode(bytes),bytes};
}

function validate(profile,pair) {
  const {identity,sourceId,clientCa} = profile;
  const {userId,session,key,cert} = pair;
  const leaf = new X509Certificate(cert);
  const issuer = new X509Certificate(clientCa);
  const privateKey = createPrivateKey(key);
  const startsAt = leaf.validFromDate.getTime(), expiresAt = leaf.validToDate.getTime();
  requireThat(pair.sourceId === sourceId && typeof cert === "string" &&
    leaf.toString().trimEnd() === cert.replaceAll("\r\n","\n").replace(/\n$/,"") &&
    !leaf.ca && leaf.subject === "CN="+identity.certificatePrefix+userId &&
    privateKey.asymmetricKeyDetails?.namedCurve === "prime256v1" && leaf.checkPrivateKey(privateKey) &&
    leaf.checkIssued(issuer) && leaf.verify(issuer.publicKey) &&
    leaf.keyUsage?.length === 1 && leaf.keyUsage[0] === "1.3.6.1.5.5.7.3.2" &&
    startsAt < expiresAt && expiresAt-startsAt <= identity.maxLifetimeSeconds*1000,"CERTIFICATE_INVALID");
  const workspace = leaf.fingerprint256;
  return {startsAt,expiresAt,workspace,audience:audience(profile,{userId,workspace,session})};
}

function current(pair,clock) {
  const now = clock.now();
  requireThat(pair.startsAt <= now && now < pair.expiresAt,"SESSION_EXPIRED");
}

function currentAuthorities(profile,now) {
  for (const pem of [profile.ca,profile.clientCa]) {
    const ca = new X509Certificate(pem);
    requireThat(ca.validFromDate.getTime() <= now && now < ca.validToDate.getTime(),"ISSUER_EXPIRED");
  }
}

function currentProfile(profile,clock) {
  const now = clock.now();
  requireThat(now < profile.expiresAt,"PROFILE_EXPIRED");
  currentAuthorities(profile,now);
}

// Синхронно, в том числе после последнего обхода рабочего дерева.
export function checkSessionTime({profile,pair},clock) {
  currentProfile(profile,clock);
  current(pair,clock);
}

async function verifyAccess(options,profile,pair,signal = options.signal) {
  currentProfile(profile,options.clock);
  current(pair,options.clock);
  const timeout = AbortSignal.timeout(5000);
  const deadline = signal ? AbortSignal.any([signal,timeout]) : timeout;
  const {data,bytes} = await request(options,profile,"/v1/plans",undefined,pair,deadline);
  const reasons = listProtocolIssues(data,profile,pair.audience);
  requireThat(reasons,"LIST_INVALID");
  deadline.throwIfAborted();
  if (reasons.length) return reasons;
  const {promise,reject} = Promise.withResolvers();
  const cancel = () => reject(Error());
  deadline.addEventListener("abort",cancel,{once:true});
  try {
    const checked = Promise.resolve().then(() => options.verifyList(bytes,structuredClone(profile),pair.audience));
    requireThat(await Promise.race([checked,promise]) === true,"LIST_INVALID");
    deadline.throwIfAborted();
    currentProfile(profile,options.clock);
    current(pair,options.clock);
    return reasons;
  } finally { deadline.removeEventListener("abort",cancel); }
}

async function records(options,pin,guard) {
  const {session,pending} = profileKeys(options.profile,pin.sha256);
  async function record(name) {
    guard();
    const {generation,bytes} = unwrap(await options.storage.snapshot(name));
    const data = bytes.byteLength ? decode(bytes) : undefined;
    if (bytes.byteLength) requireThat(data?.sha256 === pin.sha256,"SESSION_BINDING");
    return {name,generation,data};
  }
  async function write(entry,data) {
    guard();
    const next = unwrap(await options.storage.update(entry.name,entry.generation,() => {
      guard();
      return data ? json({...data,sha256:pin.sha256}) : Buffer.alloc(0);
    }));
    entry.generation = next.generation;
    entry.data = data;
  }
  return {session:await record(session),pending:await record(pending),write};
}

async function bound(options,pin,guard) {
  const current = unwrap(await readPinnedProfile(options));
  guard();
  requireThat(current.sha256 === pin.sha256,"PROFILE_CHANGED");
}

function summary(profile,session,pair,remote = "notChecked") {
  return ready({name:profile.name,project:profile.policy.project,revision:profile.revision,version:profile.version,
    profileExpiresAt:profile.expiresAt,session,remote,...(pair && {userId:pair.userId,expiresAt:pair.expiresAt})});
}

function marker(profile,clock,receivedAt,fingerprint) {
  const skew = clock.skewMs;
  const lastIssueAt = receivedAt+lifetime;
  const limit = lastIssueAt+profile.identity.maxLifetimeSeconds*1000+skew;
  const proven = Number.isSafeInteger(skew) && skew >= 0 && Number.isSafeInteger(limit);
  return {lastIssueAt,fingerprint,...(proven && {skewMs:skew,expiresAt:limit})};
}

function possible(profile,pending,clock) {
  requireThat(typeof pending.fingerprint === "string" && /^[a-f0-9]{64}$/.test(pending.fingerprint) &&
    Number.isSafeInteger(pending.lastIssueAt) && pending.lastIssueAt > lifetime,"PENDING_INVALID");
  if (pending.expiresAt === undefined) return;
  const expected = marker(profile,pending,pending.lastIssueAt-lifetime,pending.fingerprint);
  requireThat(pending.expiresAt === expected.expiresAt,"PENDING_INVALID");
  const current = marker(profile,clock,pending.lastIssueAt-lifetime,pending.fingerprint);
  if (current.expiresAt) return Math.max(current.expiresAt,pending.expiresAt);
}

function uncertain(code,expiresAt) {
  return {status:"UNKNOWN",reasons:[{code,...(expiresAt && {expiresAt})}]};
}

function savedPair(profile,store) {
  const {data} = store.session;
  requireThat(["active","revoking"].includes(data.mode),"SESSION_INVALID");
  const pair = {...data,...validate(profile,data)};
  if (store.pending.data) {
    const spki = new X509Certificate(pair.cert).publicKey.export({type:"spki",format:"der"});
    requireThat(sha256(spki) === store.pending.data.fingerprint && data.mode === "revoking","SESSION_INVALID");
  }
  return pair;
}

// Если процесс остановился между записями, обе записи могут присутствовать
// только для одного ключа. В таком случае допускается только отзыв.
async function expire(options,pin,store) {
  const {session,pending,write} = store;
  const pair = session.data && savedPair(pin.profile,store);
  const end = pair ? pair.expiresAt : pending.data && possible(pin.profile,pending.data,options.clock);
  if (!end || !(options.clock.now() >= end)) return false;
  if (pending.data) await write(pending);
  if (pair) await write(session);
  return true;
}

async function revoke(options,pin,guard,pair,signal = null) {
  const currentPin = unwrap(await readRevocationProfile(options));
  guard();
  requireThat(currentPin.sha256 === pin.sha256,"PROFILE_CHANGED");
  currentAuthorities(currentPin.profile,options.clock.now());
  current(pair,options.clock);
  const {data} = await request(options,currentPin.profile,"/login/logout",{session:pair.session},pair,signal);
  requireThat(exact(data,["revoked"]) && data.revoked === true,"REVOCATION_FAILED");
}

async function invalidate(options,pin,guard,store,pair,signal) {
  const {session,pending,write} = store;
  if (session.data.mode !== "revoking") await write(session,{...session.data,mode:"revoking"});
  try {
    await revoke(options,pin,guard,pair,signal);
    if (pending.data) await write(pending);
    await write(session);
    return ready({revoked:true});
  } catch { return uncertain("REVOCATION_UNCONFIRMED",pair.expiresAt); }
}

async function connect(options,pin,guard,store,listener) {
  const {profile} = pin;
  const {key,csr,fingerprint} = credentials(profile.identity);
  const verifier = token();
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const timeout = AbortSignal.timeout(lifetime);
  const signal = options.signal ? AbortSignal.any([options.signal,timeout]) : timeout;
  const started = options.clock.monotonic();
  const {data:begin} = await request(options,profile,"/login/begin",{csr,challenge},undefined,signal);
  const received = options.clock.now();
  const pending = marker(profile,options.clock,received,fingerprint);
  authorize(profile.identity,challenge,begin);
  await bound(options,pin,guard);
  const code = await listener.wait(begin,options.browser,signal);
  const proof = {csr,state:begin.state,code,verifier};
  const signature = sign("sha256",loginBytes(profile,proof),key).toString("base64url");
  await bound(options,pin,guard);
  const timely = () => {
    const elapsed = options.clock.monotonic()-started;
    const now = options.clock.now();
    requireThat(!signal.aborted && elapsed >= 0 && elapsed < lifetime &&
      now >= received && now < pending.lastIssueAt,"LOGIN_TIMED_OUT");
  };
  timely();
  await store.write(store.pending,pending);
  try {
    await bound(options,pin,guard);
    timely();
  } catch (error) {
    // Здесь запрос ещё заведомо не отправлялся.
    await store.write(store.pending);
    throw error;
  }
  let pair,active;
  try {
    const {data} = await request(options,profile,"/login/confirm",{...proof,signature},undefined,signal);
    pair = {...data,key};
    requireThat(exact(data,["cert","userId","sourceId","session"]),"CERTIFICATE_INVALID");
    active = {...pair,...validate(profile,pair)};
    requireThat(!pending.expiresAt || active.expiresAt <= pending.expiresAt,"CERTIFICATE_INVALID");
  } catch {
    // Ответ с недостоверными реквизитами лишает нас подтверждения
    // верхней границы выдачи. До сверки оператором повтор запрещён.
    if (pair) {
      await store.write(store.pending,{lastIssueAt:pending.lastIssueAt,fingerprint});
      return uncertain("ISSUANCE_UNCONFIRMED");
    }
    return uncertain("ISSUANCE_UNCONFIRMED",pending.expiresAt);
  }

  // Ключ сначала пригоден только для отзыва. Даже при остановке в ходе
  // свежей проверки новый процесс никогда не примет эту пару за сеанс.
  try {
    await store.write(store.session,{...pair,mode:"revoking"});
    await store.write(store.pending);
    await bound(options,pin,guard);
    signal.throwIfAborted();
    const reasons = await verifyAccess(options,profile,active,signal);
    if (reasons.length) throw new IncompatibleList({status:"BLOCKED",reasons});
    await bound(options,pin,guard);
    current(active,options.clock);
    signal.throwIfAborted();
    await store.write(store.session,{...pair,mode:"active"});
    signal.throwIfAborted();
    await bound(options,pin,guard);
    current(active,options.clock);
    signal.throwIfAborted();
    return summary(profile,"active",active,"checked");
  } catch (error) {
    // Ошибка синхронизации после rename не исключает публикацию записи.
    // Перечитать поколение перед отменой и не снимать чужую блокировку.
    const uncertainResult = uncertain("REVOCATION_UNCONFIRMED",active.expiresAt);
    try {
      const latest = await records(options,pin,guard);
      if (latest.session.data) {
        const saved = savedPair(profile,latest);
        requireThat(active.audience === saved.audience,"SESSION_CHANGED");
        unwrap(await invalidate(options,pin,guard,latest,saved));
      } else {
        await revoke(options,pin,guard,active);
        if (latest.pending.data?.fingerprint === fingerprint) await latest.write(latest.pending);
      }
      return error instanceof IncompatibleList ? error.result : failure("LOGIN_NOT_SAVED");
    } catch { return uncertainResult; }
  }
}

/** @returns {Promise<RegistryClientResult<RegistryClientStatus>>} */
export function login(input,options) {
  return protect(async () => {
    options = {...options};
    requireThat(typeof options.verifyList === "function" && typeof options.transport?.request === "function" &&
      typeof options.transport?.withIdentity === "function" && typeof options.browser?.open === "function",
      "LOGIN_PROVIDER_REQUIRED");
    const installing = Reflect.ownKeys(input).length > 0;
    const expected = installing && input.sha256;
    if (installing) unwrap(await pinProfile(input,options));
    const selected = unwrap(await readPinnedProfile(options));
    if (installing) requireThat(selected.sha256 === expected,"PROFILE_CHANGED");
    return options.storage.exclusive(options.profile,guard => protect(async () => {
      await bound(options,selected,guard);
      const store = await records(options,selected,guard);
      await expire(options,selected,store);
      requireThat(!store.session.data && !store.pending.data,"LOGOUT_REQUIRED");
      const listener = await reserve(selected.profile.identity.redirectUri);
      try { return await connect(options,selected,guard,store,listener); }
      finally { listener.close(); }
    }));
  });
}

// Для пересекающихся вызовов до резервирования номера в хранилище
// учитываем также порядок старта в процессе. Закрытие P7 очищает память.
const requests = new WeakMap();
export function clearList({storage,profile,signal}) {
  const profiles = requests.get(storage);
  if (profiles?.get(profile)?.signal === signal) profiles?.delete(profile);
}

export function beginList({storage,profile,signal}) {
  let profiles = requests.get(storage);
  if (!profiles) requests.set(storage,profiles = new Map());
  const previous = profiles.get(profile);
  const ticket = {
    signal,cache:previous?.signal === signal ? previous?.cache : undefined,
    current:() => profiles.get(profile) === ticket,
    finish() { if (ticket.current() && (!ticket.cache || signal?.aborted)) profiles.delete(profile); },
  };
  profiles.set(profile,ticket);
  return ticket;
}

/** @returns {Promise<RegistryClientResult<RegistryClientLogout>>} */
export function logout(options) {
  return protect(async () => {
    options = {...options};
    requests.get(options.storage)?.delete(options.profile);
    const pin = unwrap(await readRevocationProfile(options));
    const selected = await records(options,pin,() => checkInstallation(import.meta.filename));
    return options.storage.exclusive(options.profile,guard => protect(async () => {
      const currentPin = unwrap(await readRevocationProfile(options));
      requireThat(pin.sha256 === currentPin.sha256,"PROFILE_CHANGED");
      const store = await records(options,pin,guard);
      requireThat(selected.session.generation === store.session.generation &&
        selected.pending.generation === store.pending.generation,"SESSION_CHANGED");
      if (await expire(options,pin,store)) return ready({expired:true,revoked:false});
      if (store.session.data) return invalidate(options,pin,guard,store,savedPair(pin.profile,store),options.signal);
      if (store.pending.data) return uncertain("ISSUANCE_UNCONFIRMED",possible(pin.profile,store.pending.data,options.clock));
      return ready({session:"absent",revoked:false});
    }));
  });
}

// Пустая запись хранит только монотонный номер GET. Его резервируют
// и list, и status --check, чтобы соседний процесс не вернул старую выдачу.
async function reserveRead({storage,signal},name,latest) {
  const guard = () => {
    if (signal?.aborted || latest && !latest()) throw new Refusal(failure("REQUEST_CHANGED","UNKNOWN"));
  };
  guard();
  const {generation} = unwrap(await storage.snapshot(name));
  guard();
  const next = await storage.update(name,generation,() => {
    guard();
    return Buffer.alloc(0);
  });
  if (next.reasons?.[0]?.code === "STATE_CHANGED") throw new Refusal(failure("REQUEST_CHANGED","UNKNOWN"));
  return unwrap(next).generation;
}

function read(options,allowAbsent,check,{latest,serial} = {}) {
  return protect(async () => {
    options = {...options};
    const {storage,signal} = options;
    // Отменяем только ожидания чтения. Уже начатый переход состояния
    // при выходе или отзыве должен завершиться под своей блокировкой.
    if (signal) options.storage = {
      snapshot:name => awaitProvider(signal,() => storage.snapshot(name)),
      update:(...args) => storage.update(...args),
      exclusive:(...args) => storage.exclusive(...args),
    };
    const pin = unwrap(await readPinnedProfile(options));
    const guard = () => { signal?.throwIfAborted(); checkInstallation(import.meta.filename); };
    const store = await records(options,pin,guard);
    const {session,pending} = store;
    const counter = sha256(JSON.stringify(["plans",options.profile,pin.sha256]));
    const verify = async lock => {
      await bound(options,pin,lock);
      if (serial !== undefined) {
        const snapshot = unwrap(await options.storage.snapshot(counter));
        requireThat(snapshot.generation === serial,"REQUEST_CHANGED");
      }
      const current = unwrap(await options.storage.snapshot(session.name));
      requireThat(current.generation === session.generation,"SESSION_CHANGED");
      currentProfile(pin.profile,options.clock);
    };
    // В момент выдачи номер и сеанс должны принадлежать одному снимку.
    // Блокировку отпускаем до GET и берём заново после сетевого ответа.
    const unchanged = async (reserve = false) => {
      if (!reserve && serial === undefined) return verify(guard);
      if (latest && !latest()) throw new Refusal(failure("REQUEST_CHANGED","UNKNOWN"));
      unwrap(await options.storage.exclusive(options.profile,lock => protect(async () => {
        await verify(lock);
        if (reserve) {
          serial = await reserveRead(options,counter,latest);
          await verify(lock);
        }
        return ready(true);
      })));
    };
    await unchanged();
    signal?.throwIfAborted();
    if (!session.data || pending.data || session.data.mode !== "active") {
      requireThat(allowAbsent && !check,"LOGIN_REQUIRED");
      const state = session.data ? "revoking" : pending.data ? "pending" : "absent";
      return summary(pin.profile,state);
    }
    const pair = savedPair(pin.profile,store);
    current(pair,options.clock);
    if (check || latest) {
      await unchanged(true);
      current(pair,options.clock);
    }
    if (check) {
      const reasons = await verifyAccess(options,pin.profile,pair);
      await unchanged();
      signal?.throwIfAborted();
      if (reasons.length) {
        checkSessionTime({profile:pin.profile,pair},options.clock);
        return {status:"BLOCKED",reasons};
      }
    }
    current(pair,options.clock);
    signal?.throwIfAborted();
    if (!allowAbsent) return ready({...pin,pair,generation:session.generation,...(serial && {serial})});
    return summary(pin.profile,"active",pair,check ? "checked" : "notChecked");
  });
}

// Внутренний снимок для P5. В публичный результат возвращаем только summary.
export const readSession = options => read(options,false,false);
export const readListSession = (options,request) => read(options,false,false,request);
/** @returns {Promise<RegistryClientResult<RegistryClientStatus>>} */
export function status({check = false},options) {
  if (check) requests.get(options.storage)?.delete(options.profile);
  return read(options,true,check);
}
