import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { promisify } from "node:util";
import { createRegistryClient } from "../application/core-registry-client.mjs";
import { decode, label } from "../application/core-registry-contract.mjs";
import { operationInput } from "../application/core-registry-operations.mjs";
import { transport } from "../application/core-registry-https.mjs";
import { validListRequest, verifyList } from "../application/core-registry-list.mjs";
import * as local from "../application/core-registry-local.mjs";
import { openState } from "../application/core-registry-state.mjs";
import { bootstrapHttps, validPinInput } from "../application/core-registry-trust.mjs";

export const registryHelp = [
  "planstage registry install-policy --from SOURCE --sha256 HASH [--json]",
  "planstage registry login --profile NAME [--from SOURCE --sha256 HASH [--replace-profile]] [--json]",
  "planstage registry status --profile NAME [--check] [--json]",
  "planstage registry logout --profile NAME [--json]",
  "planstage registry list (--scope local | --scope shared|all --profile NAME) [--root PATH]",
  "  [--state STATE] [--archive] [--history] [--owner ID | --mine] [--json]",
  "  Для списка --root доступен только для local и all. Вход требует интерактивного терминала.",
  "planstage registry preview|apply --scope shared --profile NAME [--root PATH] --json < command.json",
  "planstage registry operation --scope shared --profile NAME --json < operation.json",
  "  Для apply передайте только отдельно одобренный объект value.approved.",
];

const parameters = {
  "install-policy":["from","sha256"],
  login:["profile","from","sha256","replace-profile"],
  logout:["profile"],
  status:["profile","check"],
  list:["profile","root","scope","state","archive","history","owner","mine"],
  preview:["profile","root","scope"],
  apply:["profile","root","scope"],
  operation:["profile","scope"],
};
const flags = new Set(["json","replace-profile","check","archive","history","mine"]);

function parse([action,...args]) {
  if (!Object.hasOwn(parameters,action)) return;
  const values = {};
  for (let i=0;i<args.length;i++) {
    const name = args[i].slice(2);
    if (!args[i].startsWith("--") || Object.hasOwn(values,name) ||
        name !== "json" && !parameters[action].includes(name)) return;
    if (flags.has(name)) values[name] = true;
    else {
      const value = args[++i];
      if (!value || value.startsWith("-") || !value.isWellFormed() || /\p{Cc}/u.test(value)) return;
      values[name] = value;
    }
  }
  const {json,root,profile,"replace-profile":replaceProfile,...input} = values;
  if (["preview","apply","operation"].includes(action)) {
    if (!json || !label(profile) || input.scope !== "shared" || root && !isAbsolute(root)) return;
    return {method:action,root,profile,json,stdin:true};
  } else if (action === "list") {
    if (!validListRequest(input,{root,profile})) return;
  } else {
    if (action !== "install-policy" && !label(profile)) return;
    if (replaceProfile) input.replaceProfile = true;
    if (action === "install-policy" || action === "login" && Object.keys(input).length) {
      if (!validPinInput(input,action === "login",profile)) return;
      // При замене показываем прежние и новые условия до подтверждения.
      if (action === "install-policy" || replaceProfile) input.replacePolicy = true;
    }
  }
  return {method:action === "install-policy" ? "installPolicy" : action,root,profile,input,json};
}

async function commandBody(stream,method) {
  const chunks = [];
  let length = 0;
  for await (const part of stream) {
    const bytes = Buffer.from(part);
    length += bytes.length;
    if (length > 1024*1024) throw Error();
    chunks.push(bytes);
  }
  return operationInput(method,decode(Buffer.concat(chunks,length)));
}

const interactive = io => !!(io.stdin?.isTTY && io.stderr?.isTTY);
async function confirm(io,summary,signal) {
  if (!interactive(io)) return false;
  const prompt = createInterface({input:io.stdin,output:io.stderr});
  try {
    io.stderr.write(JSON.stringify(summary,null,2)+"\n");
    const answer = await prompt.question("Подтвердить эти параметры? [да/нет] ",{signal});
    return answer.trim().toLowerCase() === "да";
  } finally { prompt.close(); }
}

async function open(url,signal) {
  const command = process.platform === "darwin" ? "/usr/bin/open" : "/usr/bin/xdg-open";
  const env = {PATH:"/usr/bin:/bin",HOME:homedir()};
  for (const key of ["DISPLAY","WAYLAND_DISPLAY","XDG_RUNTIME_DIR","XDG_CURRENT_DESKTOP","DBUS_SESSION_BUS_ADDRESS",
    "XAUTHORITY","LANG"]) if (process.env[key]) env[key] = process.env[key];
  await promisify(execFile)(command,[url],{cwd:"/",env,signal,timeout:10000});
}

const reasons = {
  INVALID_REQUEST:"Проверьте параметры с помощью planstage --help.",
  INTERACTIVE_REQUIRED:"Запустите вход в интерактивном терминале.",
  CONFIRMATION_REQUIRED:"Подтвердите параметры в терминале.",
  PROFILE_MISSING:"Закрепите профиль через registry login.",
  POLICY_MISSING:"Установите локальные правила через registry install-policy.",
  LOGIN_REQUIRED:"Выполните registry login.",
  LOGOUT_REQUIRED:"Сначала выполните registry logout.",
  REVOCATION_UNCONFIRMED:"Отзыв не подтверждён. Повторите registry logout.",
  ISSUANCE_UNCONFIRMED:"Выдача не подтверждена. Сверьте сеанс с оператором.",
  NO_CONNECTION:"Нет связи. Занятость неизвестна.",
  LIST_COMPLETENESS_UNCONFIRMED:"Служба не подтвердила полноту списка планов.",
  OPERATION_READ_V2_REQUIRED:"Служба не подтвердила поддержку чтения результатов операций по протоколу v2.",
  SERVICE_REVISION_UNCONFIRMED:"Ответ не подтверждает редакцию службы из профиля. Сверьте профиль с оператором.",
  ACCESS_DENIED:"Доступ запрещён. Уточните права у оператора.",
};
const date = ms => new Date(ms).toJSON() ?? ms+" мс Unix";
function explain(errors) {
  return errors.map(({code,expiresAt}) => code+" · "+(reasons[code] ?? "Проверьте настройки и доступ.")+
    (expiresAt ? " Срок до "+date(expiresAt) : "")+"\n").join("");
}

function section(name,part) {
  let text = (name === "local" ? "Личные" : "Общие")+" · "+part.status+" · "+part.readAt+"\n"+explain(part.reasons);
  if (part.stale) text += "Устаревшие данные на "+part.asOf+". Занятость неизвестна.\n";
  for (const {key,state,archived,leases,history,nextAction} of part.rows ?? []) {
    text += [key.project,key.store,key.sourceId,key.id,key.generation,state,archived ? "архив" : ""]
      .filter(Boolean).join(" · ")+"\n";
    for (const lease of leases) text += "  "+lease.unit+" · участник "+lease.owner+" до "+date(lease.expiresAt)+"\n";
    for (const event of history ?? []) text += "  "+event.type+" · "+event.actor+"\n";
    if (nextAction === "history") text += "  Посмотреть историю (--history)\n";
  }
  return text;
}

function format(result) {
  let text = result.status+"\n";
  if (result.shared) text = section("shared",result.shared)+text;
  if (result.local || result.shared) return text;
  if (result.reasons) return text+explain(result.reasons);
  const data = result.value;
  if (data.remote) {
    text += data.name+" · "+data.project+" · профиль v"+data.version+" · редакция "+data.revision+
      " до "+date(data.profileExpiresAt)+"\n";
    if (data.userId) text += "Участник "+data.userId+" · сеанс до "+date(data.expiresAt)+"\n";
    else text += "Сеанс "+({absent:"отсутствует",pending:"ожидает сверки",revoking:"ожидает отзыва"})[data.session]+"\n";
    if (data.remote === "notChecked") text += "Доступ на сервере не проверялся.\n";
    if (data.session === "active") return text+(data.remote === "checked" ?
      "Посмотреть планы через registry list.\n" : "Проверить доступ через registry status --check.\n");
    return text+(data.session === "absent" ? "Выполните registry login.\n" : "Выполните registry logout.\n");
  }
  if (data.project) return text+"Правила для "+data.project+" установлены. Выполните registry list --scope local.\n";
  return text+(data.revoked ? "Сеанс отозван." : data.expired ? "Сеанс истёк. Отзыв не подтверждён." :
    "Сеанс отсутствует.")+"\n";
}

/** @returns {Promise<number>} */
export async function runRegistry(argv,io = process,options = {}) {
  const write = chunk => io.stdout.write(chunk);
  const json = argv.includes("--json");
  let client,started = false;
  function finish(result) {
    if (json && started) {
      const {local,...rest} = result;
      write(","+JSON.stringify(rest).slice(1)+"\n");
    } else write(json ? JSON.stringify(result)+"\n" : format(result));
    return {READY:0,BLOCKED:1,UNKNOWN:2}[result.status];
  }
  const blocked = code => finish({status:"BLOCKED",reasons:[{code}]});
  try {
    const request = parse(argv);
    if (!request) return blocked("INVALID_REQUEST");
    const {method,root,profile} = request;
    let input = request.input;
    if (request.stdin) {
      try { input = await commandBody(io.stdin,method); }
      catch { return blocked("INVALID_REQUEST"); }
    }
    if (method === "login" && !interactive(io)) return blocked("INTERACTIVE_REQUIRED");
    const {signal} = options;
    if (method === "login" && json && !input.from &&
        !await confirm(io,{profile,action:"Открыть браузер для входа"},signal)) return blocked("CONFIRMATION_REQUIRED");
    client = createRegistryClient({
      root,signal,
      storage:options.storage ?? openState(join(homedir(),".planstage-registry")),
      clock:options.clock ?? {now:Date.now,monotonic:() => performance.now()},
      local:options.local ?? local,
      confirm:options.confirm ?? ((summary,abort) => confirm(io,summary,abort)),
      ...(input.from?.startsWith("https://") && {bootstrap:options.bootstrap ?? bootstrapHttps}),
      ...(profile && {profile,transport:options.transport ?? transport,browser:options.browser ?? {open},verifyList}),
      onLocal(part) {
        write(json ? '{"local":'+JSON.stringify(part) : section("local",part));
        started = true;
      },
    });
    const result = await (method === "logout" ? client.logout() : client[method](input));
    return finish(result);
  } catch { return finish({status:"UNKNOWN",reasons:[{code:"CLIENT_UNAVAILABLE"}]}); }
  finally { client?.close(); }
}
