import {failure,digest} from "../kernel/hash.mjs";

// Один перечень для проверки JSON и отображения клиентами.
const step=["id","expected","unit"],plan=["id","expected"];
const draft=["id","graph?","schema?","preset?","title?","goal?"];
const reads={
  list:["query?"],explore:["query?"],catalog:[],validate:[],doctor:[],settings:["proposedOpenSpec?"],registry:["id"],status:["id"],history:["id"],receipt:["id","generation?"],
  "result-review":["id","unit"],checks:["id"],delivery:["id"],next:["id","unit?"],context:["id","unit?"],continue:["id"],compare:["id"],evaluate:["request"]
};
const changes={
  "confirm-ci":[...plan,"expectedVersion"],policy:["expectedVersion"],create:draft,propose:draft,attach:["id","graph?"],"prepare-graph":[...plan,"graph","replaceLegacySettings?"],
  activate:[...plan,"graph?"],revise:[...plan,"graph?","mapping?","exclusions?","replaceLegacySettings?"],
  claim:step,release:step,renew:step,begin:step,finish:step,progress:step,
  verify:[...plan,"mode?","focus?"],complete:plan,archive:plan,
  cancel:[...plan,"reason"],supersede:[...plan,"reason","replacement"],withdraw:[...plan,"originalDigest"]
};
const modes=["focused","affected","stage","full","final"];
const confirmations=new Set(["confirm-ci","begin","finish","progress"]);
const fields=(list)=>list.map(item=>{
  const name=item.replace(/\?$/,"");
  return {name,required:name===item,...(name==="mode"&&{values:modes})};
});
export function operationCatalog() {
  const result=[];
  function add(id,kind,parameters) {
    const inputs=parameters.map(p=>p.name);
    result.push({id,kind,inputs,parameters,modes:inputs.includes("mode")?[...modes]:[],available:true,
      capabilities:[],alternatives:[],reasons:[],nextActions:[]});
  }
  for(const [id,items] of Object.entries(reads)) add(id,"read",fields(items));
  for(const [id,items] of Object.entries(changes)) add(id,"change",[...fields(items),
    ...(["create","propose","attach","prepare-graph","activate","revise"].includes(id)?fields(["ciConfirmation?"]):[]),
    {name:"operationId",required:true,...(id!=="withdraw"&&{when:"apply"})},
    {name:"digest",required:true,when:"apply"},
    ...(confirmations.has(id)?[{name:"confirmation",required:id==="confirm-ci",when:"apply"}]:[])]);
  add("recover","recovery",fields(["expected","operationId","digest","ciConfirmation?"]));
  return structuredClone(result);
}

const record=value=>Boolean(value)&&typeof value==="object"&&!Array.isArray(value);
const string=s=>typeof s==="string"&&s.trim().length>0;
const positive=n=>Number.isSafeInteger(n)&&n>0;
const name=s=>string(s)&&/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s)&&s!=="archive";
const hash=s=>string(s)&&/^[a-f0-9]{64}$/.test(s);
function stamp(s) {
  return record(s)&&Object.keys(s).length===8&&name(s.id)&&string(s.project)&&string(s.store)&&hash(s.intent)&&
    [s.generation,s.revision,s.stateVersion,s.policyRevision].every(positive);
}
function plain(v) {
  if(v===null||typeof v!=="object") return typeof v!=="number"||Number.isFinite(v);
  if(Array.isArray(v)) return v.every(plain);
  return Object.getPrototypeOf(v)===Object.prototype && Object.entries(v).every(([k,item])=>
    !["__proto__","prototype","constructor"].includes(k)&&plain(item));
}
const checks={
  ciConfirmation:hash,expectedVersion:positive,expected:stamp,id:name,replacement:name,generation:positive,digest:hash,originalDigest:hash,
  operationId:s=>string(s)&&/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,160}$/.test(s),
  graph:record,replaceLegacySettings:value=>value===true,mapping:m=>record(m)&&Object.values(m).every(v=>Array.isArray(v)&&v.every(string)),
  exclusions:m=>record(m)&&Object.values(m).every(string),confirmation:record,
  subject:s=>record(s)&&Object.keys(s).length===2&&string(s.id)&&["plan","task","stage","group","requirement"].includes(s.kind),
  request:v=>!invalidInput("preview",v),query:s=>typeof s==="string",mode:s=>modes.includes(s)
};
// Незнакомый ключ может содержать закрытые данные.
const publicFields=new Set(["slug","action",...operationCatalog().flatMap(op=>op.inputs)]);
export function invalidInput(method,input) {
  const kind=method==="read"?"read":method==="recover"?"recovery":"change";
  const bad=failure("INVALID_REQUEST","BLOCKED",method==="recover"?
    "Проверьте expected (Stamp из журнала), operationId и digest исходного запроса. Для preparing проверьте retryHint.":
    "Проверьте операцию и поля запроса по каталогу Core.");
  if(!record(input)||!plain(input)) return bad;
  // Разрешаем передавать строку status.pending целиком. Её метаданные
  // не выбирают действие, оно всегда устанавливается по журналу.
  if(method==="recover" && ["pending","external"].includes(input.phase) && string(input.action)) {
    const {phase,action,stage,reference,...request}=input;
    if(stage!==undefined && !["waiting","writing","published"].includes(stage) ||
      reference!==undefined && !string(reference)) return bad;
    input=request;
  }
  const action=method==="recover"?"recover":input.action;
  const op=operationCatalog().find(o=>o.kind===kind&&o.id===action);
  if(!op) return bad;
  const parameters=op.parameters.filter(p=>!p.when||method==="apply"||p.name==="operationId");
  const missing=parameters.filter(p=>p.required&&(!p.when||method==="apply")&&!Object.hasOwn(input,p.name));
  const extra=new Set(),invalid=[];
  for(const [key,value] of Object.entries(input)) {
    if(key==="action"&&kind!=="recovery") continue;
    if(!parameters.some(p=>p.name===key)) extra.add(publicFields.has(key)?key:"неизвестное поле");
    else if(!(checks[key]??string)(value)) invalid.push(key);
  }
  const issues=[];
  if(missing.length) issues.push("Отсутствуют поля — "+missing.map(p=>p.name).join(", ")+".");
  if(extra.size) issues.push("Лишние поля — "+[...extra].join(", ")+".");
  if(invalid.length) issues.push("Проверьте значения полей "+invalid.join(", ")+".");
  if(input.expected&&input.id&&input.expected.id!==input.id) issues.push("expected.id и id должны совпадать.");
  if(issues.length) {
    const mode=kind==="change"?" --"+method:"";
    return failure("INVALID_REQUEST","BLOCKED",[`Команда ${op.id}${mode}.`,...issues,bad.reasons[0].message].join(" "));
  }
}

/**
 * @param {import("../kernel/types.js").CoreApplication} request
 * @param {import("../kernel/types.js").CoreReply} history
 * @returns {import("../kernel/types.js").CoreRecovery | undefined}
 */
export function coreRecoveryKey(request,history) {
  if(history?.status!=="READY" || !Array.isArray(history.pending) || history.pending.length ||
     !Array.isArray(history.events) || invalidInput("apply",request) || history.id!==request.id) return;
  const {action,id,operationId}=request;
  const matches=history.events.filter(event=>event?.operationId===operationId);
  if(matches.length!==1) return;
  const event=matches[0];
  if(event.subject!==id || event.expected?.id!==id || !stamp(event.expected)) return;
  const {digest:eventDigest,...details}=event;
  if(eventDigest!==digest(details)) return;
  if(action==="activate") {
    if(event.type!=="activate" || digest(request.expected)!==digest(event.expected)) return;
  } else if(!["attach","create","propose"].includes(action) || event.type!=="prepare" || event.action!==action) return;
  return {expected:structuredClone(event.expected),operationId,digest:request.digest};
}
