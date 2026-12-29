import { isAbsolute } from "node:path";
import { isDeepStrictEqual as same, types } from "node:util";
import { digest } from "../kernel/hash.mjs";
import { checkCheckout } from "./core-registry-checkout.mjs";
import { fields, proposed, snapshot, uuid, validateApproval, validateCommand, validIntent } from "./core-registry-commands.mjs";
import { decode, label } from "./core-registry-contract.mjs";
import { binding, check, evidenceFor, failure, json, load, permit, principal, protect, ready, received, reconciled, rememberFinish,
  save, sessionKey, unwrap, validatedDecision } from "./core-registry-intents.mjs";
import { readShared } from "./core-registry-list.mjs";
import { checkout } from "./core-registry-local.mjs";
import { checkSessionTime, readListSession, readSession } from "./core-registry-login.mjs";
import { validatePreview, validateReceipt } from "./core-registry-receipts.mjs";
import { operationKeys as keys } from "./core-registry-state.mjs";
import { awaitProvider } from "./core-registry-trust.mjs";

const MiB = 1024*1024;
const invalid = () => failure("INVALID_REQUEST");
const uncertain = () => failure("RECONCILIATION_REQUIRED","UNKNOWN");

export function operationInput(phase,input) {
  const value = snapshot(input);
  if (phase === "operation") {
    if (!fields(value,["operationId"]) || !uuid(value.operationId)) throw Error();
  } else {
    const command = phase === "apply" ? value.command : value;
    if (!fields(command,["action","key","subject",...(command?.action === "attach" ? [] : ["expected"])]) ||
        phase === "apply" && !proposed(value,command) || json(value).length > MiB) throw Error();
  }
  return value;
}

function limitsFor(phase,action) {
  const apply = phase === "apply";
  if (phase === "operation") return {timeoutMs:5000,maxBytes:13*MiB};
  const slow = ["verify","complete"].includes(action);
  const extended = apply && ["claim","begin","renew","release","finish"].includes(action);
  const large = apply && ["finish","recover"].includes(action);
  return {timeoutMs:slow ? 120000 : extended ? 10000 : 5000,
    maxBytes:(!apply && action === "complete" ? 32 : large ? 13 : 1)*MiB};
}

async function exchange(context) {
  const {options,session,phase,command,input,guard} = context;
  const {signal,transport,clock} = options;
  const read = phase === "operation";
  const limits = Object.freeze(limitsFor(phase,command.action));
  const path = read ? "/v2/operations/"+input.operationId : "/v1/"+phase;
  const payload = read ? undefined : json(input);
  const profile = structuredClone(session.profile);
  const {cert,key} = session.pair;
  let pending,start,elapsed = 0;
  context.elapsed = () => {
    const next = clock.monotonic()-start;
    check(Number.isFinite(next) && next >= elapsed,"CLOCK_ROLLBACK");
    return elapsed = next;
  };
  // Пока проверяли Git, соседний процесс мог выйти. Повторно читаем
  // сеанс под блокировкой профиля и удерживаем её лишь до вызова request.
  unwrap(await options.storage.exclusive(options.profile,lock => protect(async () => {
    await current(context);
    const request = transport.withIdentity({cert,key},profile);
    // Ожидание блокировки и чтение сеанса могли пережить смену дерева.
    if (!read) checkTree(context);
    lock();
    guard();
    checkSessionTime(session,clock);
    start = clock.monotonic();
    pending = awaitProvider(signal,abort => request.request(profile,path,payload,limits,abort),limits.timeoutMs);
    // Транспорт может отказать раньше освобождения блокировки.
    pending.catch(() => {});
    return ready(true);
  })));
  const {statusCode,bytes} = await pending;
  check(context.elapsed() < limits.timeoutMs,"REQUEST_TIMEOUT");
  check(types.isUint8Array(bytes));
  const field = name => Reflect.get(Object.getPrototypeOf(Uint8Array.prototype),name,bytes);
  const size = field("byteLength");
  check(size <= limits.maxBytes);
  const data = decode(new Uint8Array(field("buffer"),field("byteOffset"),size));
  check((statusCode === 200 && data.status === "READY") || (statusCode === 403 && data.status === "BLOCKED") ||
    (statusCode === 503 && data.status === "UNKNOWN"));
  check(statusCode !== 403,"ACCESS_DENIED","BLOCKED");
  return data;
}

async function current({options,session,guard},serial) {
  const fresh = unwrap(await readListSession(options,{serial}));
  check(sessionKey(session) === sessionKey(fresh),"SESSION_CHANGED");
  guard();
  options.signal.throwIfAborted();
}

function checkTree({root,command,tree}) {
  check(same(checkout(root),tree),"PROJECT_BINDING","BLOCKED");
  if (["begin","finish"].includes(command.action)) {
    const {head,...verified} = unwrap(checkCheckout(root,command));
    check(same(verified,tree),"PROJECT_BINDING","BLOCKED");
  }
}

async function preflight(context) {
  const {options,session,command,root,guard} = context;
  const {profile,pair} = session;
  const {clock,signal,verifyList,transport} = options;
  const {key,action,expected} = command;
  const reading = unwrap(await readListSession(options,{latest:() => !signal.aborted}));
  check(sessionKey(reading) === sessionKey(session),"SESSION_CHANGED");
  guard();
  const section = await readShared(profile,{pair,clock,signal,verifyList},transport);
  if (section.status !== "READY") {
    await current(context,reading.serial);
    unwrap({status:section.status,reasons:section.reasons});
  }
  const rows = section.rows.filter(row => row.key.id === key.id);
  const active = rows.filter(row => !row.archived);
  const last = rows.reduce((max,row) => Math.max(max,row.key.generation),0);
  if (action === "attach") {
    check(!active.length,"ID_CONFLICT","BLOCKED");
    session.lastGeneration = last;
  } else {
    check(active.length === 1 && key.generation === last && same(active[0].key,key) &&
      same(active[0].stamp,expected),"STAMP_CHANGED","BLOCKED");
  }
  const state = await awaitProvider(signal,abort =>
    options.local.checkLocalId(root,structuredClone(profile.policy),key.id,abort));
  check(state !== "occupied","ID_CONFLICT","BLOCKED");
  check(state === "free","LOCAL_INCOMPLETE");
  await current(context,reading.serial);
  checkTree(context);
}

async function preview(context) {
  const {session,command,options,tree,guard,journal,evidence} = context;
  const reply = await exchange(context);
  const approved = unwrap(validatePreview(reply,command,session));
  checkTree(context);
  await current(context);
  const record = {preview:reply,principal:principal(session),session:sessionKey(session),binding:binding(session),
    tree,revision:journal.generation,evidence,...(command.action === "attach" && {lastGeneration:session.lastGeneration})};
  await save(options,{name:keys.preview(approved.operationId),generation:0},record,guard);
  await current(context);
  const {project,store} = session.profile.policy;
  const {status,audience,reasons,...visible} = reply;
  return ready({project,store,...visible});
}

// Один номер поколения журнала привязывает просмотр к периоду без других
// намерений. Запись pending долговечна уже при входе в transport.request.
// В том числе отказ, отмена и смерть процесса не возвращают право отправки.
async function reserve(context) {
  const {journal,options,input,session,guard,command,saved} = context;
  check(saved.revision === journal.generation && !journal.data[input.operationId] &&
    saved.lastGeneration === session.lastGeneration,"PREVIEW_CHANGED","BLOCKED");
  const parent = command.subject.publication;
  if (parent) {
    const row = journal.data[parent.operationId];
    delete row.verification;
  }
  journal.data[input.operationId] = {state:"pending",principal:principal(session),approval:digest(input)};
  context.journal = await save(options,journal,journal.data,guard);
  context.reserved = true;
}

// Промежуточная запись сохраняет блокировку. При остановке процесса или
// отказе последней проверки откат не требуется. Только второй CAS может
// снять блокировку, под защитой от смены профиля и с проверкой в самом CAS.
async function settle(context,row,verify) {
  const {options,journal,guard,saved,session} = context;
  const id = saved.preview.approved.operationId;
  const previous = journal.data[id];
  if (same(row,previous)) return current(context);
  delete row.candidate;
  const prepared = await save(options,journal,{...journal.data,
    [id]:{...previous,candidate:digest(row)}},guard);
  unwrap(await options.storage.exclusive(options.profile,lock => protect(async () => {
    await current(context);
    const committed = await save(options,prepared,{...journal.data,[id]:row},() => {
      guard();
      lock();
      verify?.();
      checkSessionTime(session,options.clock);
      options.signal.throwIfAborted();
    });
    context.committed = committed.generation;
    return ready(true);
  })));
}

async function finish(context,receipt,verify) {
  const {options,session,journal,guard,saved} = context;
  const approved = saved.preview.approved;
  const row = journal.data[approved.operationId];
  check(row.state !== "noEffect");
  const next = received(row,receipt);
  await rememberFinish(options,session,approved,receipt,guard);
  await settle(context,next,verify);
}

async function apply(context) {
  const {options,session,input} = context;
  await reserve(context);
  await current(context);
  checkTree(context);
  const reply = await exchange(context);
  const receipt = unwrap(validateReceipt(reply,input,session,context.elapsed()));
  checkTree(context);
  const withinLease = () => {
    options.signal.throwIfAborted();
    const elapsed = context.elapsed();
    if (reply.canEdit) check(elapsed < reply.current.expiresAt-reply.current.now,"LEASE_EXPIRED");
  };
  withinLease();
  await finish(context,receipt,() => {
    checkTree(context);
    withinLease();
  });
  return ready({...receipt,canEdit:reply.canEdit === true});
}

async function reconcile(context,reply) {
  const {journal,saved,session} = context;
  const approved = saved.preview.approved;
  const row = journal.data[approved.operationId];
  const decision = validatedDecision(reply,approved,session);
  if (!decision) return;
  const published = decision.decision === "verificationRequired";
  await settle(context,reconciled(row,decision));
  return published ? {...uncertain(),partial:true,blocked:true,reconciliation:decision} :
    ready({canEdit:false,reconciliation:decision});
}

async function operation(context) {
  const {saved,session,journal} = context;
  const approved = saved.preview.approved;
  const {operationId,digest:checksum,command:{action}} = approved;
  const row = journal.data[operationId];
  check(row && row.approval === digest(approved) && same(row.principal,principal(session)),"INTENT_MISSING");
  await current(context);
  const reply = await exchange(context);
  await current(context);
  const {sourceId,audience} = session.pair;
  if (same(reply,{action,operationId,digest:checksum,sourceId,audience,status:"READY",visibility:"summary"}))
    return {...uncertain(),partial:true,blocked:true,summary:reply};
  const decision = await reconcile(context,reply);
  if (decision) return decision;
  // Новый вход не наследует даже формально правильный полный ответ.
  check(sessionKey(session) === saved.session,"SESSION_CHANGED");
  const receipt = unwrap(validateReceipt(reply,approved,session,context.elapsed()));
  await finish(context,receipt);
  return ready({canEdit:false,receipt:{...receipt,canEdit:false}});
}

async function locked(context,guard) {
  context.guard = guard;
  const {phase,options,session,command,input,saved,name} = context;
  const journal = context.journal = await load(options,name);
  if (!journal.generation) journal.data = {};
  if (phase === "operation") {
    Object.assign(session,saved.evidence,{binding:saved.binding,lastGeneration:saved.lastGeneration});
    return operation(context);
  }
  check(permit(journal,command,session),"RECONCILIATION_REQUIRED");
  const root = context.root = options.root ?? process.cwd();
  const tree = context.tree = checkout(root);
  const evidence = context.evidence = await evidenceFor(options,session,command);
  if (saved) {
    check(journal.generation === saved.revision && !journal.data[input.operationId],"PREVIEW_CHANGED","BLOCKED");
    check(same(tree,saved.tree) && same(saved.evidence,evidence),"PROJECT_BINDING","BLOCKED");
  }
  Object.assign(session,evidence,{binding:binding(session)});
  await preflight(context);
  return phase === "preview" ? preview(context) : apply(context);
}

// Пока поставщик освобождал блокировку после записи, уже мог пройти
// release. Повторно проверяем право, не изменяя доказанный исход.
async function canStillEdit(context,{expiresAt,now}) {
  const {options,session,name} = context;
  const {storage,clock,signal} = options;
  const inspect = guard => storage.exclusive(options.profile,lock => protect(async () => {
    check((await load(options,name)).generation === context.committed);
    await current({...context,guard});
    checkTree(context);
    guard();
    lock();
    return ready(true);
  }));
  try {
    unwrap(await awaitProvider(signal,() => storage.exclusive("intent:"+name,inspect)));
    checkSessionTime(session,clock);
    return context.elapsed() < expiresAt-now && !signal.aborted;
  } catch { return false; }
}

export async function transfer(phase,raw,options) {
  if (!label(options.profile) || !options.transport ||
      phase !== "operation" && options.root !== undefined && !isAbsolute(options.root)) return invalid();
  let input;
  try { input = operationInput(phase,raw); }
  catch { return invalid(); }
  const context = {phase,input,options};
  const result = await protect(async () => {
    const session = context.session = unwrap(await readSession(options));
    const {profile} = session;
    if (phase !== "preview") {
      const item = await load(options,keys.preview(input.operationId));
      check(item.generation === 1,"PREVIEW_MISSING");
      const saved = context.saved = item.data;
      check(same(principal(session),saved.principal),"SOURCE_CHANGED","BLOCKED");
      const approved = saved.preview.approved;
      check(approved.operationId === input.operationId && validIntent(approved,profile),"INVALID_INTENT");
      if (phase === "apply") {
        check(sessionKey(session) === saved.session,"SESSION_CHANGED","BLOCKED");
        unwrap(validateApproval(input,approved,profile));
      }
      context.command = approved.command;
    } else context.command = unwrap(validateCommand(input,profile));
    const name = context.name = keys.journal(profile.policy,context.command.key.id);
    // Блокировка плана не удерживает блокировку профиля во время сети.
    // Выход из соседнего процесса возможен до заключительной проверки.
    return awaitProvider(options.signal,() => options.storage.exclusive("intent:"+name,
      guard => protect(() => locked(context,guard))));
  });
  if (context.reserved && result.status !== "READY") return uncertain();
  if (result.value?.canEdit) result.value.canEdit = await canStillEdit(context,result.value.current);
  return result;
}
