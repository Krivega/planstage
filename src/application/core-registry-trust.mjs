import { X509Certificate } from "node:crypto";
import https from "node:https";
import { digest, sha256 } from "../kernel/hash.mjs";
import { source, decode, parseProfile, policyValid } from "./core-registry-contract.mjs";
import { checkInstallation as checkPackage, readProfileFile } from "./core-registry-state.mjs";

/** @import { RegistryClientProfile, RegistryClientPolicy, RegistryClientResult } from "../kernel/registry-client-types.js" */

const checkInstallation = () => checkPackage(import.meta.filename);
const ready = value => ({status:"READY",value});
const failure = (code,status = "BLOCKED") => ({status,reasons:[{code}]});
const hash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const label = value => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,126}$/.test(value) &&
  !Object.hasOwn(Object.prototype,value);
const json = value => Buffer.from(JSON.stringify(value));
const catalog = "registry:catalog";
const localKey = ({project,store}) => digest(["policy",project,store]);
const profileKey = name => digest(["profile",name]);

class Refusal extends Error {
  constructor(result) { super(); this.result = result; }
}
function requireThat(ok,code) {
  if (!ok) throw new Refusal(failure(code));
}
function unwrap(result) {
  if (result.status !== "READY") throw new Refusal(result);
  return result.value;
}

async function protect(work) {
  try { checkInstallation(); } catch { return failure("INSTALLATION_PATH"); }
  try { return await work(); }
  catch (error) {
    return error instanceof Refusal ? error.result : failure("TRUST_UNAVAILABLE","UNKNOWN");
  }
}

// Поставщик может проигнорировать сигнал. Ограничиваем и само ожидание,
// чтобы в том числе освободить блокировку профиля и локальный порт.
export async function awaitProvider(signal,call,timeoutMs,acceptIssued = false) {
  const deadline = new AbortController();
  const abort = signal ? AbortSignal.any([signal,deadline.signal]) : deadline.signal;
  abort.throwIfAborted();
  const timer = timeoutMs && setTimeout(() => deadline.abort(),timeoutMs);
  const {promise,resolve} = Promise.withResolvers();
  let deferred;
  function cancel() {
    // Уже полученную в текущем такте пару можно отозвать. После отказа
    // остаётся только признак возможной выдачи, без фонового сохранения.
    if (acceptIssued) deferred = setImmediate(resolve);
    else resolve();
  }
  abort.addEventListener("abort",cancel,{once:true});
  try {
    const result = await Promise.race([call(abort),promise]);
    if (!acceptIssued || !result) abort.throwIfAborted();
    return result;
  } finally {
    clearTimeout(timer);
    clearImmediate(deferred);
    abort.removeEventListener("abort",cancel);
  }
}

// Этот поставщик передаётся явно. HTTPS для первого получения не использует
// транспорт сеанса, общий агент, пользовательскую пару ключей и редиректы.
export async function bootstrapHttps(from,cancel) {
  return protect(async () => {
    requireThat(source(from) && from.startsWith("https://"),"PROFILE_PIN");
    const timeout = AbortSignal.timeout(5000);
    const signal = cancel ? AbortSignal.any([cancel,timeout]) : timeout;
    const response = await new Promise((resolve,reject) => {
      https.get(from,{agent:false,rejectUnauthorized:true,signal},resolve).once("error",reject);
    });
    try {
      requireThat(response.statusCode === 200,"PROFILE_HTTP");
      const chunks = [];
      let size = 0;
      for await (const chunk of response) {
        size += chunk.length;
        requireThat(size <= 65536,"PROFILE_SIZE");
        chunks.push(chunk);
      }
      return ready(Buffer.concat(chunks,size));
    } finally { response.destroy(); }
  });
}

export function validPinInput(input,network,name) {
  const keys = ["from","sha256","replacePolicy",...(network ? ["replaceProfile"] : [])];
  try {
    return (!network || label(name)) && input && Object.getPrototypeOf(input) === Object.prototype &&
      Reflect.ownKeys(input).every(key => keys.includes(key) &&
        Object.hasOwn(Object.getOwnPropertyDescriptor(input,key),"value")) &&
      Object.hasOwn(input,"sha256") && Object.hasOwn(input,"from") && hash(input.sha256) && source(input.from) &&
      ["replaceProfile","replacePolicy"].every(key => !Object.hasOwn(input,key) || typeof input[key] === "boolean");
  } catch { return false; }
}

async function candidate(input,{bootstrap,clock,signal},name) {
  const {from,sha256:expected} = input;
  let bytes, verify;
  if (from.startsWith("/")) {
    try { ({bytes,verify} = readProfileFile(from)); }
    catch { throw new Refusal(failure("PROFILE_PATH")); }
  } else {
    requireThat(typeof bootstrap === "function","BOOTSTRAP_REQUIRED");
    bytes = unwrap(await awaitProvider(signal,abort => bootstrap(from,abort),5000));
    signal?.throwIfAborted();
  }
  requireThat(bytes instanceof Uint8Array && bytes.byteLength <= 65536,"PROFILE_SIZE");
  bytes = Buffer.from(bytes);
  requireThat(sha256(bytes) === expected,"PROFILE_DIGEST");
  let header;
  try { header = decode(bytes); }
  catch { throw new Refusal(failure("PROFILE_INVALID")); }
  const pin = {from,sha256:expected,name:name ?? header?.name,version:header?.version,revision:header?.revision};
  const value = unwrap(parseProfile(bytes,pin,clock.now()));
  return {pin,value,bytes,verify};
}

// Одна замена каталога публикует и профиль, и декларацию. В самом каталоге
// только хеши ключей и ссылок. Личное чтение не открывает сетевые данные.
// До замены новые неизменяемые объекты недоступны через каталог.
async function index(storage) {
  const {generation,bytes} = unwrap(await storage.snapshot(catalog));
  if (generation === 0) return {generation,entries:{}};
  const entries = decode(bytes);
  requireThat(entries && Object.getPrototypeOf(entries) === Object.prototype &&
    Object.entries(entries).every(([key,id]) => hash(key) && hash(id)),"CATALOG_INVALID");
  return {generation,entries};
}

async function blob(storage,id) {
  requireThat(hash(id),"CATALOG_INVALID");
  const {bytes} = unwrap(await storage.snapshot("registry:object:" + id));
  requireThat(sha256(bytes) === id,"OBJECT_INVALID");
  return bytes;
}

async function save(storage,bytes) {
  const id = sha256(bytes);
  const key = "registry:object:" + id;
  const previous = unwrap(await storage.snapshot(key));
  const saved = previous.generation ? previous : unwrap(await storage.update(key,0,() => bytes));
  requireThat(sha256(saved.bytes) === id,"OBJECT_INVALID");
  return id;
}

async function policyAt(storage,entries,pair) {
  const key = localKey(pair);
  if (!entries[key]) return;
  const policy = decode(await blob(storage,entries[key]));
  requireThat(policyValid(policy) && key === localKey(policy),"POLICY_INVALID");
  return policy;
}

async function pinAt(storage,entries,name) {
  const id = entries[profileKey(name)];
  if (!id) return;
  const pin = decode(await blob(storage,id));
  requireThat(pin?.name === name && pin.version === 1 && hash(pin.sha256) && source(pin.from) &&
    Number.isSafeInteger(pin.revision) && pin.revision > 0,"PROFILE_PIN");
  return pin;
}

async function unchanged(storage,generation) {
  requireThat(unwrap(await storage.snapshot(catalog)).generation === generation,"STATE_CHANGED");
}

export function readPolicy(pair,{storage:source,clock,signal},selected) {
  return protect(async () => {
    const storage = signal ? {snapshot:name => awaitProvider(signal,() => source.snapshot(name))} : source;
    const {entries,generation} = await index(storage);
    const value = await policyAt(storage,entries,pair);
    requireThat(value,"POLICY_MISSING");
    // У all сверяем обе декларации в одном снимке каталога. Истечение
    // сетевого подключения не отменяет локальные ограничения.
    if (selected !== undefined) {
      requireThat(label(selected),"PROFILE_PIN");
      const pin = await pinAt(storage,entries,selected);
      if (pin) {
        const profile = await installedProfile(storage,pin,clock);
        requireThat(digest(profile.policy) === digest(value),"POLICY_CONFLICT");
      }
    }
    await unchanged(storage,generation);
    return ready(value);
  });
}

// Для сверки декларации и отзыва. Не даёт права на обычный сетевой вызов.
async function installedProfile(storage,pin,clock) {
  const bytes = await blob(storage,pin.sha256);
  const {expiresAt,ca,clientCa} = decode(bytes);
  const end = pem => new X509Certificate(pem).validToDate.getTime();
  const at = Math.min(clock.now(),expiresAt-1,end(ca)-1,end(clientCa)-1);
  return unwrap(parseProfile(bytes,pin,at));
}

// Только для очистки и отзыва. Перепроверяем исходные байты на последней
// допустимой дате. Перед сетью вызывающий отдельно проверяет действительность
// прежних УЦ и пары. Изменение личной политики не отменяет право на выход.
export function readRevocationProfile({profile,storage,clock}) {
  return protect(async () => {
    requireThat(label(profile),"PROFILE_PIN");
    const {entries,generation} = await index(storage);
    const pin = await pinAt(storage,entries,profile);
    requireThat(pin,"PROFILE_MISSING");
    const value = await installedProfile(storage,pin,clock);
    await unchanged(storage,generation);
    return ready({profile:value,sha256:pin.sha256});
  });
}

export function readPinnedProfile({profile,storage,clock}) {
  return protect(async () => {
    requireThat(label(profile),"PROFILE_PIN");
    const {entries,generation} = await index(storage);
    const pin = await pinAt(storage,entries,profile);
    requireThat(pin,"PROFILE_MISSING");
    const bytes = await blob(storage,pin.sha256);
    const value = unwrap(parseProfile(bytes,pin,clock.now()));
    const policy = await policyAt(storage,entries,value.policy);
    requireThat(policy && digest(policy) === digest(value.policy),"POLICY_CONFLICT");
    await unchanged(storage,generation);
    return ready({profile:unwrap(parseProfile(bytes,pin,clock.now())),sha256:pin.sha256});
  });
}

export async function readProfile(options) {
  const result = await readPinnedProfile(options);
  return result.status === "READY" ? ready(result.value.profile) : result;
}

// P3 очищает соответствующую запись пустыми байтами только после отзыва
// или доказанного истечения. Непустую запись неизвестного формата не снимаем.
export function profileKeys(name,sha256) {
  const key = kind => digest([kind,name,sha256]);
  // Намерения P8 сохраняют блокировку независимо от имени и смены профиля.
  return {session:key("session"),pending:key("pending")};
}

async function loggedOut(storage,pin,check) {
  const {session,pending} = profileKeys(pin.name,pin.sha256);
  for (const key of [session,pending]) {
    check();
    const result = unwrap(await storage.snapshot(key));
    requireThat(result.bytes.byteLength === 0,"LOGOUT_REQUIRED");
  }
}

function summary(value,input,current,original) {
  const {ca,clientCa,...details} = value;
  const display = from => from.startsWith("/") ? "file" : from;
  return structuredClone({...details,source:display(input.from),sha256:input.sha256,
    caHash:sha256(ca),clientCaHash:sha256(clientCa),previousPolicy:current,
    ...(original && {previousSource:display(original.from),previousRevision:original.revision,
      previousSha256:original.sha256})});
}

async function install(input,options,network) {
  const {storage,clock,confirm} = options;
  const name = network ? options.profile : undefined;
  requireThat(validPinInput(input,network,name),"PROFILE_PIN");
  input = {...input};
  if (storage.checkPath) requireThat(storage.checkPath() === true,"STATE_PATH");
  const {pin,value,bytes,verify} = await candidate(input,options,name);
  const {entries,generation} = await index(storage);
  const current = await policyAt(storage,entries,value.policy);
  const previous = network && await pinAt(storage,entries,name);
  if (previous) await blob(storage,previous.sha256);
  const changePolicy = !current || digest(current) !== digest(value.policy);
  const changeProfile = network && (!previous || digest(previous) !== digest(pin));
  if (current && changePolicy) {
    requireThat(value.policy.revision > current.revision,"POLICY_REVISION");
    requireThat(input.replacePolicy,"POLICY_REPLACEMENT_REQUIRED");
  }
  if (previous && changeProfile) {
    requireThat(input.replaceProfile,"PROFILE_REPLACEMENT_REQUIRED");
    requireThat(pin.revision > previous.revision,"PROFILE_REVISION");
  } else requireThat(!input.replaceProfile,"PROFILE_REVISION");
  options.signal?.throwIfAborted();
  requireThat(typeof confirm === "function" && await awaitProvider(options.signal,
    signal => confirm(summary(value,input,current,previous),signal)) === true,"CONFIRMATION_REQUIRED");
  const commit = async guard => {
    const check = () => {
      guard?.();
      options.signal?.throwIfAborted();
      checkInstallation();
      verify?.();
      unwrap(parseProfile(bytes,pin,clock.now()));
    };
    await unchanged(storage,generation);
    if (previous && changeProfile) await loggedOut(storage,previous,check);
    check();
    if (changePolicy) entries[localKey(value.policy)] = await save(storage,json(value.policy));
    if (changeProfile) {
      await save(storage,bytes);
      entries[profileKey(name)] = await save(storage,json(pin));
    }
    check();
    if (changePolicy || changeProfile) {
      unwrap(await storage.update(catalog,generation,() => { check(); return json(entries); }));
    } else await unchanged(storage,generation);
    return ready(network ? value : value.policy);
  };
  if (!network) return commit();
  requireThat(typeof storage.exclusive === "function","PROFILE_LOCK_REQUIRED");
  return storage.exclusive(name,guard => protect(() => commit(guard)));
}

/** @returns {Promise<RegistryClientResult<RegistryClientPolicy>>} */
export function installPolicy(input,options) {
  return protect(() => install(input,options,false));
}

/** @returns {Promise<RegistryClientResult<RegistryClientProfile>>} */
export function pinProfile(input,options) {
  return protect(() => install(input,options,true));
}
