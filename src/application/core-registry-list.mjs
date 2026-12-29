import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { types } from "node:util";
import { validId } from "../kernel/document.mjs";
import { digest, sha256 } from "../kernel/hash.mjs";
import { configPath, parseProjectHeader } from "../kernel/project.mjs";
import { read } from "../storage/transactions.mjs";
import { decode } from "./core-registry-contract.mjs";
import { connectionLost } from "./core-registry-https.mjs";
import { beginList, readListSession } from "./core-registry-login.mjs";
export { clearList } from "./core-registry-login.mjs";
import { awaitProvider, readPolicy } from "./core-registry-trust.mjs";

/** @import { RegistryClientSection, RegistryClientList } from "../kernel/registry-client-types.js" */

const limits = Object.freeze({timeoutMs:5000,maxBytes:8*1024*1024});
const states = ["draft","active","preparing","completed","cancelled","superseded"];
const positive = value => Number.isSafeInteger(value) && value > 0;
const text = value => typeof value === "string" && value.trim() && !/\p{Cc}/u.test(value) && value.isWellFormed();
const matches = (value,pattern) => typeof value === "string" && pattern.test(value);
const instant = clock => new Date(clock.now()).toISOString();
const unavailable = (clock,code,status = "UNKNOWN") =>
  ({status,reasons:[{code}],readAt:instant(clock),occupancy:"UNKNOWN"});

function fields(value,required,optional = []) {
  return value && Object.getPrototypeOf(value) === Object.prototype &&
    required.every(key => Object.hasOwn(value,key)) &&
    Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

function publicationValid(value) {
  const shape = (...extra) => fields(value,["unit","operationId","author","state",...extra]);
  return text(value?.unit) && positive(value.author) &&
    matches(value.operationId,/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/) &&
    (value.state === "unknown" && shape() ||
      value.state === "pending" && shape("message") && text(value.message) ||
      value.state === "confirmed" && shape("publisher","head") && positive(value.publisher) &&
        matches(value.head,/^[a-f0-9]{40}$/));
}

function stampValid(stamp,key) {
  return fields(stamp,["project","store","id","generation","revision","policyRevision","intent","stateVersion"]) &&
    ["project","store","id","generation"].every(field => stamp[field] === key[field]) &&
    [stamp.revision,stamp.policyRevision,stamp.stateVersion].every(positive) &&
    matches(stamp.intent,/^[a-f0-9]{64}$/);
}

function validRows(rows,policy,shared) {
  if (!Array.isArray(rows)) return false;
  const seen = new Set();
  const ownerValid = value => text(value) && (shared?.conventions.owner !== "decimal" ||
    positive(Number(value)) && String(Number(value)) === value);
  let source = shared?.sourceId;
  for (const row of rows) {
    if (!fields(row,["key","state","archived","leases","nextAction"],["stamp","publication","history"])) return false;
    const {key,leases,history,stamp,state,archived,publication} = row;
    if (!fields(key,["project","store","kind","sourceId","id","generation"])) return false;
    const {project,store,kind,sourceId,id,generation} = key;
    source ??= sourceId;
    const full = JSON.stringify([project,store,kind,sourceId,id,generation]);
    if (seen.has(full) || project !== policy.project || store !== policy.store || !text(sourceId) ||
        sourceId !== source || kind !== (shared ? "shared" : "local") || !positive(generation) ||
        !matches(id,/^[a-z0-9]+(?:-[a-z0-9]+)*$/) || id === "archive" || !validId(id) ||
        !id.startsWith(shared?.conventions.prefix ?? "") || !states.includes(state) ||
        typeof archived !== "boolean" || row.nextAction !== "history") return false;
    // Фильтр архива не должен скрыть открытую привязку или обойти проверку stamp.
    if (archived && !["completed","cancelled","superseded"].includes(state)) return false;
    seen.add(full);
    if (!Array.isArray(leases) || leases.some(item => !fields(item,["unit","owner","expiresAt"]) ||
        !text(item.unit) || !ownerValid(item.owner) || !positive(item.expiresAt))) return false;
    if (leases.length && (state !== "active" || archived ||
        new Set(leases.map(lease => lease.unit)).size !== leases.length)) return false;
    if ((shared || history !== undefined) && (!Array.isArray(history) || history.some(event =>
        !fields(event,["type","subject","actor"]) || !text(event.type) || event.subject !== id || !text(event.actor))))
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

function readRows(bytes,profile,audience) {
  if (!types.isUint8Array(bytes)) return;
  const field = name => Reflect.get(Object.getPrototypeOf(Uint8Array.prototype),name,bytes);
  const size = field("byteLength");
  if (size > limits.maxBytes) return;
  const data = decode(new Uint8Array(field("buffer"),field("byteOffset"),size));
  if (!fields(data,["status","reasons","rows","complete","sourceId","audience","serviceRevision","operationReadVersion"]) ||
      data.status !== "READY" || !Array.isArray(data.reasons) || data.reasons.length || data.complete !== true ||
      data.sourceId !== profile.sourceId || data.audience !== audience || data.operationReadVersion !== 2 ||
      data.serviceRevision !== profile.serviceRevision || !validRows(data.rows,profile.policy,profile)) return;
  return data.rows;
}

// Этот же проверяющий используется при входе и явном status --check.
export function verifyList(bytes,profile,audience) {
  try { return !!readRows(bytes,profile,audience); }
  catch { return false; }
}

/** @returns {Promise<RegistryClientSection>} */
export async function readShared(profile,session,transport) {
  const {pair,clock = Date,signal,verifyList:verify} = session;
  const monotonic = () => clock.monotonic?.() ?? performance.now();
  const started = monotonic();
  const deadline = new AbortController();
  const abort = signal ? AbortSignal.any([signal,deadline.signal]) : deadline.signal;
  const timer = setTimeout(() => deadline.abort(),limits.timeoutMs);
  // Поставщик может отменить сигнал и синхронно бросить исключение
  // до подписки Promise.race. Отмена лишь будит ожидание.
  const {promise,resolve} = Promise.withResolvers();
  const cancel = () => resolve();
  let pending = false;
  try {
    abort.throwIfAborted();
    abort.addEventListener("abort",cancel,{once:true});
    const copy = structuredClone(profile);
    const client = transport.withIdentity({cert:pair.cert,key:pair.key},copy);
    abort.throwIfAborted();
    pending = true;
    const response = await Promise.race([
      client.request(copy,"/v1/plans",undefined,limits,abort),promise,
    ]);
    abort.throwIfAborted();
    pending = false;
    const {statusCode,bytes} = response;
    if ([401,403].includes(statusCode)) return unavailable(clock,"ACCESS_DENIED","BLOCKED");
    if (statusCode !== 200) return unavailable(clock,"SERVICE_UNAVAILABLE");
    const rows = readRows(bytes,profile,pair.audience);
    if (!rows || (verify && verify !== verifyList &&
        await Promise.race([verify(bytes,structuredClone(profile),pair.audience),promise]) !== true))
      return unavailable(clock,"INVALID_RESPONSE");
    abort.throwIfAborted();
    const elapsed = monotonic()-started;
    if (!(elapsed >= 0 && elapsed < limits.timeoutMs)) return unavailable(clock,"LIST_TIMEOUT");
    return {status:"READY",readAt:instant(clock),rows,reasons:[]};
  } catch (error) {
    const offline = pending && !signal?.aborted && (deadline.signal.aborted || connectionLost(error));
    return unavailable(clock,offline ? "NO_CONNECTION" : "INVALID_RESPONSE");
  } finally {
    clearTimeout(timer);
    abort.removeEventListener("abort",cancel);
  }
}

export function visibleRouting(options) {
  return ["profile","root","transport","verifyList","browser"].every(key =>
    !(key in options) || Object.prototype.propertyIsEnumerable.call(options,key));
}

export function validListRequest(input,{root,profile,transport,verifyList,browser}) {
  if (!input || Object.getPrototypeOf(input) !== Object.prototype ||
      !Reflect.ownKeys(input).every(key => typeof key === "string" &&
        Object.prototype.propertyIsEnumerable.call(input,key) &&
        Object.hasOwn(Object.getOwnPropertyDescriptor(input,key),"value"))) return false;
  const {scope} = input;
  return ["local","shared","all"].includes(scope) &&
    (scope === "local" ? [profile,transport,verifyList,browser].every(x => x === undefined) :
      matches(profile,/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,126}$/) && !Object.hasOwn(Object.prototype,profile)) &&
    (root === undefined || scope !== "shared" && typeof root === "string" && isAbsolute(root)) &&
    !(input.mine && input.owner) && Reflect.ownKeys(input).every(key =>
      key === "scope" || (key === "state" ? states.includes(input.state) : key === "owner" ? text(input.owner) :
        ["mine","archive","history"].includes(key) && typeof input[key] === "boolean"));
}

function select(section,filter,userId) {
  if (!section.rows) return section;
  const owner = filter.mine && userId !== undefined ? String(userId) : filter.owner;
  const rows = [];
  for (const {history,leases,...row} of section.rows) {
    if (row.archived !== !!filter.archive || (filter.state ? row.state !== filter.state :
        !row.archived && !["active","draft"].includes(row.state))) continue;
    const matches = owner === undefined ? leases : leases.filter(lease => lease.owner === owner);
    if (owner !== undefined && !matches.length) continue;
    rows.push({...row,leases:matches,...(filter.history && history && {history})});
  }
  return {...section,rows};
}

async function personal(options) {
  const {clock,profile} = options;
  const fail = (code,status) => unavailable(clock,code,status);
  try {
    const root = options.root ?? process.cwd();
    if (root !== realpathSync(root)) return fail("PROJECT_BINDING","BLOCKED");
    // Будет открыто только основное локальное хранилище P4. Заголовок
    // выбирает кандидата, но не заменяет проверку привязки и хеша.
    const raw = read(root,configPath);
    const pair = {project:parseProjectHeader(raw).project,store:"main"};
    const before = await readPolicy(pair,options,profile);
    if (before.status !== "READY") return fail(before.reasons[0].code,before.status);
    const policy = before.value;
    if (sha256(raw) !== policy.projectHash) return fail("PROJECT_CHANGED","BLOCKED");
    const result = structuredClone(await awaitProvider(options.signal,
      signal => options.local.readLocal(root,structuredClone(policy),signal)));
    if (result.status !== "READY") return fail(result.reasons[0].code,result.status);
    if (result.reasons.length || !validRows(result.rows,policy)) return fail("LOCAL_INCOMPLETE");
    if (read(root,configPath) !== raw || root !== realpathSync(root)) return fail("PROJECT_CHANGED","BLOCKED");
    const after = await readPolicy(pair,options,profile);
    if (after.status !== "READY" || digest(after.value) !== digest(policy)) return fail("POLICY_CHANGED","BLOCKED");
    if (options.signal?.aborted) return fail("CANCELLED");
    return {status:"READY",readAt:result.readAt,reasons:[],rows:result.rows};
  } catch { return fail("LOCAL_UNAVAILABLE"); }
}

function binding({sha256,generation,pair}) {
  return digest([sha256,generation,pair.audience,pair.expiresAt]);
}

async function remote(options,ticket) {
  const {clock,transport,signal,verifyList} = options;
  const session = await readListSession(options,{latest:ticket.current});
  if (session.status !== "READY") {
    const code = session.reasons[0].code;
    delete ticket.cache;
    return {section:unavailable(clock,code,["PROFILE_MISSING","LOGIN_REQUIRED"].includes(code) ?
      "UNKNOWN" : session.status)};
  }
  if (!ticket.current() || signal?.aborted) return {section:unavailable(clock,"SESSION_CHANGED")};
  const {profile,pair,serial} = session.value;
  const key = binding(session.value);
  // Кеш разрешён только после непосредственно предшествующего чтения.
  // Даже ещё не законченный чужой запрос мог получить отказ в доступе.
  if (ticket.cache?.key !== key || ticket.cache.serial !== serial-1) delete ticket.cache;
  const section = await readShared(profile,{pair,clock,signal,verifyList},transport);
  if (section.status !== "READY" && section.reasons[0].code !== "NO_CONNECTION") delete ticket.cache;
  return {section,key,serial,userId:pair.userId};
}

async function deliver(pending,options,ticket,filter) {
  const {clock,signal} = options;
  const result = await pending;
  if (!result) {
    delete ticket.cache;
    return unavailable(clock,"SERVICE_UNAVAILABLE");
  }
  const {section,key,serial,userId} = result;
  if (!key) return section;
  const current = await readListSession(options,{serial});
  if (current.status !== "READY" || binding(current.value) !== key || !ticket.current() || signal?.aborted) {
    delete ticket.cache;
    return unavailable(clock,"SESSION_CHANGED");
  }
  if (section.status === "READY") {
    ticket.cache = {key,serial,rows:structuredClone(section.rows),asOf:section.readAt};
  } else if (section.reasons[0].code === "NO_CONNECTION" && ticket.cache?.key === key) {
    ticket.cache.serial = serial;
    const {rows,asOf} = ticket.cache;
    return select({...section,stale:true,asOf,rows:structuredClone(rows).map(({nextAction,...row}) => row)},
      filter,userId);
  }
  return select(section,filter,userId);
}

/**
 * При неверной грамматике нет запрошенного раздела.
 * @typedef {{status:"BLOCKED",partial:true,reasons:[{code:"INVALID_REQUEST"}]}} InvalidListRequest
 */
/** @returns {Promise<RegistryClientList | InvalidListRequest>} */
export async function list(input,options) {
  const invalid = {status:"BLOCKED",partial:true,reasons:[{code:"INVALID_REQUEST"}]};
  if (!visibleRouting(options)) return invalid;
  options = {...options};
  if (!validListRequest(input,options)) return invalid;
  input = {...input};
  const {scope} = input;
  const sections = {};
  const ticket = scope !== "local" && beginList(options);
  try {
    // Обработчик отказа нужен сразу. При отмене личной части до deliver
    // может не дойти, даже если общий ответ уже получен.
    const pending = ticket && remote(options,ticket).catch(() => undefined);
    if (scope !== "shared") {
      sections.local = select(await personal(options),input);
      if (options.onLocal && !options.signal?.aborted)
        await awaitProvider(options.signal,signal => options.onLocal(structuredClone(sections.local),signal));
    }
    if (pending) sections.shared = await deliver(pending,options,ticket,input);
    const values = Object.values(sections);
    const partial = values.some(section => section.status !== "READY");
    return {status:scope === "all" ? partial ? "UNKNOWN" : "READY" : values[0].status,
      partial,reasons:values.flatMap(section => section.reasons),...sections};
  } finally { if (ticket) ticket.finish(); }
}
