import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { parseArgs } from "node:util";
import { copyCoreOptions, createPlanStageCore, setupRegistry, stateRefusal, transientSession } from "../application/core.mjs";
import { rebindLocalRegistry } from "../application/core-local-rebind.mjs";
import { recoverLocalFinish } from "../application/core-local-recover-finish.mjs";
import { finishWitnessFile, flatObject } from "../application/core-finish-witness.mjs";
import { createCoreClient } from "../application/core-client.mjs";
import { invalidInput, operationCatalog } from "../application/core-catalog.mjs";
import { installation, refusal } from "../application/installation.js";
import { digest, failure } from "../kernel/hash.mjs";
import { parseOptions, planHelp, runPlan } from "./plans.mjs";
import { managedHelp, runManaged } from "./managed.js";

const sessionHelp = "На один сеанс задайте PLANSTAGE_SESSION случайной строкой из 64 шестнадцатеричных цифр. " +
  "В новой оболочке или чате создайте другой ключ.";
const trustHelp = "Критерии, правила архива, наблюдения и разрешение на публикацию передаёт доверенный клиент через runCoreCli(argv, options). " +
  "Если подтверждений нет, операция недоступна. Не передавайте их в JSON.";
const operations = operationCatalog();
const commands = kind => operations.filter(op => op.kind === kind).map(op => op.id).join("|");
const rebindHelp = "planstage core local-rebind (--preview | --apply) --json (для применения передайте digest и confirm: true через JSON)";
const finishHelp = "planstage core local-recover-finish (--preview | --apply) --json\n" +
  "Укажите в PLANSTAGE_FINISH_WITNESS путь к закрытому файлу оператора вне Git. " +
  "Для просмотра передайте {}, для отказа по прерванному finish передайте digest из просмотра и " +
  "confirm, copiesStopped, originalFilesConfirmed со значением true. Затем отдельно выполните local-rebind.";
export const coreHelp = [
  rebindHelp,
  finishHelp,
  "planstage core validate --json — проверка структуры без сеанса, реестра и сети.",
  "planstage core registry-init|registry-bind --json (PLANSTAGE_REGISTRY_DIR)",
  "planstage core " + commands("read") + " [--json] < input.json",
  "planstage core " + commands("change") + " [--preview | --apply] [--json] < input.json",
  "planstage core recover [--json] < input.json",
  "Краткий ответ для core status и core attach доступен с --brief без --json.",
  "Список полей доступен через planstage core catalog --json. Передайте объект без action.",
  "По умолчанию выполняется просмотр. Для --apply добавьте к запросу operationId, digest и полученное confirmation.",
  sessionHelp,
  `export PLANSTAGE_SESSION="$(node -p 'require("node:crypto").randomBytes(32).toString("hex")')"`,
  trustHelp
];

// В проект и в ответ попадает только отпечаток сеанса. Личность от
// приложения проверяет библиотека, переменные окружения её не заменяют.
export function client(root, options = {}, defaults = {}) {
  // Передаём отказ приложению без копирования настроек и обращения к провайдерам.
  if (stateRefusal(options)) return options;
  options = copyCoreOptions(options);
  const token = process.env.PLANSTAGE_SESSION;
  if (token === undefined || options.identify || options.actor !== undefined || options.extensions?.provider("identity"))
    return { ...defaults, ...options, root };
  if (!/^[a-f0-9]{64}$/i.test(token)) throw Error(sessionHelp);
  const id = userInfo().username;
  const actor = { id, source: "local", workspace: digest(root), session: digest({id, root, token}) };
  return { ...defaults, ...options, actor, root };
}

// Только эти ошибки содержат безопасное описание входа. JSON.parse может раскрыть его фрагмент.
class InvalidCall extends Error {}

function readInput(parse = JSON.parse) {
  const raw = process.stdin.isTTY ? "" : readFileSync(0, "utf8").trim();
  let input;
  try { input = raw ? parse(raw) : {}; }
  catch { throw new InvalidCall("Не удалось разобрать JSON. Проверьте синтаксис входных данных."); }
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new InvalidCall("На входе ожидается объект JSON.");
  return input;
}

function formatBrief(result, status, preview, explanation) {
  const view = status ?? result;
  const phase = view.plan?.status ?? view.planStatus ?? (view.managed === false ? "не подключён" : undefined);
  const title = [result.status, view.id ?? result.id, preview ? "предпросмотр" : phase].filter(Boolean).join(" · ");
  const pending = view.pending?.map(({action,phase,operationId}) =>
    [action,phase,operationId].filter(Boolean).join(" ")).join(", ");
  const obstacle = view.reasons?.[0] ?? view.rules?.reasons?.[0] ?? view.scope?.admission?.reasons?.[0];
  const code = /^[A-Z][A-Z0-9_]*$/.test(obstacle?.code) ? obstacle.code : obstacle ? "UNKNOWN" : "нет";
  const failedRead = status && status.status !== "READY";
  const next = status?.status === "READY" && phase === "draft" && !pending ?
    "planstage core status" : view.nextActions?.[0];
  return [
    failedRead ? "attach: " + title : title,
    "Незавершённые операции: " + (pending || (view.pending ? "нет" : "—")),
    failedRead ? "status: " + status.status + " · " + code :
      "Препятствие: " + code + (explanation ? " · " + explanation : ""),
    "Далее: " + (next ?? "—")
  ].join("\n");
}

export async function runCore(root, args, json, options = {}) {
  const brief = args.includes("--brief");
  if (brief) args = args.toSpliced(args.indexOf("--brief"), 1);
  const [action = "list", mode] = args;
  const route = operations.find(op => op.id === action);
  const localHelp = action==="local-rebind" ? rebindHelp : action==="local-recover-finish" ? finishHelp : undefined;
  const isHelp = arg => ["--help", "-h"].includes(arg);
  const canBrief = ["status","attach"].includes(action);
  const denied = stateRefusal(options);
  if (denied) {
    console.log(brief && !json ? formatBrief(denied) : JSON.stringify({...denied,nextActions:[]}, null, json ? 0 : 2));
    return 1;
  }
  if (!brief && (args.length === 1 && isHelp(action) || args.length === 2 && (route || localHelp) && isHelp(mode))) {
    const help = localHelp ? [localHelp,sessionHelp].join("\n") : route ? [
      `planstage core ${route.id}${route.kind === "change" ? " [--preview | --apply]" : ""} [${canBrief ? "--brief | " : ""}--json] < input.json`,
      "Поля JSON без action (? означает необязательное поле)",
      ...route.parameters.map(p => p.name === "operationId" && p.when === "apply"
        ? "operationId (обязательно для --apply, необязательно для --preview)"
        : p.name + (p.required ? "" : "?") + (p.when ? " (для --apply)" : "")),
      "Общая справка — planstage core --help."
    ].join("\n") : coreHelp.join("\n");
    console.log(json ? JSON.stringify({help}) : help);
    return 0;
  }
  let result, status, explanation;
  try {
    options = copyCoreOptions(options);
    root ??= options.root;
    if (localHelp) {
      if (!json || brief || args.length!==2 || !["--preview","--apply"].includes(mode))
        throw new InvalidCall(localHelp);
      const finish=action==="local-recover-finish";
      const input=readInput(finish?flatObject:JSON.parse);
      if (Object.hasOwn(input,"mode")) throw new InvalidCall("Укажите режим только в командной строке.");
      const context=client(root,options);
      const request={...input,mode:mode.slice(2)};
      const result=finish ? await recoverLocalFinish({...context,
        finishWitness:finishWitnessFile(process.env.PLANSTAGE_FINISH_WITNESS,root,context.projectBinding?.store??context.openSpec?.store?.path)
      },request) : rebindLocalRegistry(context,request);
      console.log(JSON.stringify(result));
      return result.status==="READY"?0:result.status==="BLOCKED"?1:2;
    }
    if (action==="registry-init"||action==="registry-bind") {
      if (!json||brief||args.length!==1||options.source!==undefined)
        throw new InvalidCall("Используйте planstage core "+action+" --json без другого источника.");
      const opened=await setupRegistry(root,action.slice(9),options);
      try {
        console.log(JSON.stringify({version:1,status:opened.status,reasons:opened.reasons??[],nextActions:[]}));
        return opened.status==="READY"?0:opened.status==="BLOCKED"?1:2;
      } finally {opened.value?.close();}
    }
    if (!route) throw new InvalidCall("Неизвестная команда Core. Список команд — planstage core --help.");
    if (brief && (!canBrief || json || args.includes("--brief")))
      throw new InvalidCall("Используйте --brief один раз с core status или core attach без --json.");
    if (args.length > 2) throw new InvalidCall(`Лишние аргументы. См. planstage core ${action} --help.`);
    if (mode !== undefined && (route.kind !== "change" || !["--preview", "--apply"].includes(mode)))
      throw new InvalidCall(route.kind === "change" ? `Для ${action} выберите режим --preview или --apply.` :
        `Команда ${action} не принимает параметр режима. Запустите её без дополнительных аргументов.`);
    const input = readInput();
    if (route.kind !== "recovery" && Object.hasOwn(input,"action") && input.action !== action)
      throw new InvalidCall(`Поле action не совпадает с командой ${action}. Уберите action из JSON.`);
    const context = action === "validate" ? {...options,root} : {...client(root, options), [transientSession]:sessionHelp};
    const session = action !== "validate" && (context.actor || context.identify || context.extensions?.provider("identity"));
    // У одноразовой команды нет таймера. Для ухода сеанс обязателен,
    // а точка продолжения и очередь те же, что у долгоживущего клиента.
    const api = action === "history" || action === "release" && session ?
      createCoreClient({...context,activity:undefined,desktop:undefined}) : createPlanStageCore(context);
    try {
      if (route.kind === "read") result = await api.read({...input, action});
      else if (route.kind === "recovery") result = await api.recover(input);
      else {
        const method = mode === "--apply" ? "apply" : "preview";
        result = await api[method]({...input, action});
        // При повторе attach фаза могла измениться. Доступ к обеим операциям обеспечивает приложение.
        if (brief && action === "attach" && method === "apply" && result.status === "READY")
          status = await api.read({action:"status",id:input.id});
        if (action === "release" && result.nextActions?.includes("resumeLease"))
          result = {...result,nextActions:["release"],retryHint:"Повторите release --apply с прежним запросом в том же сеансе."};
      }
      // Показываем только пояснение местного валидатора, даже если провайдер вернул тот же код.
      if (brief && result.reasons?.[0]?.code === "INVALID_REQUEST") {
        const method = route.kind === "read" ? "read" : mode === "--apply" ? "apply" : "preview";
        explanation = invalidInput(method,{...input,action})?.reasons[0]?.message;
      }
    } finally { api.close?.(); }
  } catch (error) {
    const message = error instanceof InvalidCall || error?.message === sessionHelp ? error.message :
      "Проверьте параметры команды и JSON через planstage core --help.";
    explanation = message;
    result = {...failure("INVALID_CALL","UNKNOWN",message),nextActions:[]};
  }
  console.log(brief && !json ? formatBrief(result,status,action === "attach" && mode !== "--apply",explanation) :
    JSON.stringify(result, null, json ? 0 : 2));
  if (!json && result.status === "UNKNOWN" && result.reasons.some(reason =>
      ["CRITERION_REQUIRED","ARCHIVE_POLICY","PUBLICATION_UNAVAILABLE","PUBLICATION_IMPACT","POLICY_UNCONFIRMED"].includes(reason.code)))
    console.error(trustHelp);
  return ({READY:0,BLOCKED:1,UNKNOWN:2})[result.status] ?? 2;
}

export const createUsage = "planstage create --slug ID [--name TITLE] [--issue GOAL] [--schema-version 6] " +
  "[--schema ID | --preset ID] [--type ID] [--operation-id ID] [--dry-run | --digest SHA256] [--json]";

export async function runCreate(root, args, options) {
  const legacy = [...planHelp, ...managedHelp].filter(line => line.startsWith("planstage create "));
  const help = [createUsage, "В проекте OpenSpec выполните planstage init. По умолчанию create показывает черновик.",
    "Для записи повторите команду с --operation-id и --digest из просмотра. Прежние форматы требуют явной версии.",
    ...legacy].join("\n");
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) return { help };
  const selector = parseArgs({args, strict:false, options:{"schema-version":{type:"string",multiple:true}}});
  const versions = selector.values["schema-version"] ?? [];
  if (versions.length > 1) throw Error(help);
  const version = versions[0] ?? "6";
  if (version === "4") return runManaged(root, "create", args, options.provider);
  if (version === "2") {
    const state = installation(root);
    const denied = refusal(state);
    if (denied) return denied;
    if (state.kind !== "local-v2") throw Error("Версия 2 доступна только в локальном проекте v2");
    return runPlan(root, "create", args, options.provider);
  }
  const {values, positionals} = parseOptions(args, createUsage);
  const {name, slug, issue, schema, preset, type, "operation-id":operationId, digest:hash, "dry-run":dryRun} = values;
  if (version !== "6" || positionals.length || !slug || schema && preset ||
      Object.values(values).some(value => typeof value === "string" && (!value.trim() || /[\r\n\0]/.test(value))) ||
      hash && (dryRun || !operationId || !/^[a-f0-9]{64}$/.test(hash))) throw Error(help);
  const api = createPlanStageCore(client(root,options.core));
  const request = {action:"create", id:slug, ...(name && {title:name}), ...(issue && {goal:issue}),
    ...(schema && {schema}), ...(preset && {preset}), ...(type && {graph:{type}}), ...(operationId && {operationId})};
  return hash ? api.apply({...request,digest:hash}) : api.preview(request);
}
