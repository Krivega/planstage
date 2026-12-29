import {randomUUID} from "node:crypto";
import {lstatSync,realpathSync} from "node:fs";
import {userInfo} from "node:os";
import {isAbsolute} from "node:path";
import manifest from "../../package.json" with {type:"json"};
import {safe,stat} from "../config/roots.mjs";
import {checkRegistry,registryView} from "../kernel/decision/registry.mjs";
import {digest,failure} from "../kernel/hash.mjs";
import {readBoundProject,strictYaml} from "../kernel/project.mjs";
import {checkLocalHistory} from "../kernel/revisions.mjs";
import {CoreRefusal,refusalOf} from "../kernel/refusal.mjs";
import {localRevisionSource} from "../kernel/store.mjs";
import {gitIdentity} from "../storage/git-files.mjs";
import {read} from "../storage/transactions.mjs";
import {bind} from "./core.mjs";
import {readAccess} from "./core-access.mjs";
import {checkSavedCI} from "./core-ci.mjs";
import {invalidInput} from "./core-catalog.mjs";
import {readCore,valueOf} from "./core-read.mjs";
import {policyValid} from "./core-registry-contract.mjs";

const list={action:"list"};
const text=value=>typeof value==="string" && value.trim().length>0;
const same=(a,b)=>digest(a)===digest(b);

function check(condition,code="LOCAL_INCOMPLETE",status="UNKNOWN") {
  if(!condition) throw new CoreRefusal(failure(code,status));
}

function physical(path) {
  const {dev,ino,birthtimeNs}=lstatSync(path,{bigint:true});
  return digest([path,String(dev),String(ino),String(birthtimeNs)]);
}

export function checkout(root) {
  check(isAbsolute(root) && realpathSync(root)===root,"PROJECT_BINDING","BLOCKED");
  const {top,dir,common}=gitIdentity(root);
  check(top===root,"PROJECT_BINDING","BLOCKED");
  return {sourceId:physical(common),root:physical(root),git:physical(dir)};
}

// Декларация не задаёт путь внешнего хранилища. Даже при совпадении
// имени нельзя следовать указателю ветки или читать соседнюю копию.
function storeInputs(root) {
  check(!stat(safe(root,".openspec-store")),"OPENSPEC_BINDING","BLOCKED");
  const configs=["openspec/config.yaml","openspec/config.yml"].map(path=>read(root,path));
  for(const raw of configs) if(raw!==null) {
    const data=strictYaml(raw);
    check(data && typeof data==="object" && !Array.isArray(data) && data.store===undefined,
      "OPENSPEC_BINDING","BLOCKED");
  }
  return digest(configs);
}

function checkPolicy({config,policyHash,projectBinding},policy) {
  check(policy.store===(projectBinding.storeId??"main") && policy.settingsVersion===config.version &&
    policyHash===policy.policyHash,"POLICY_CHANGED","BLOCKED");
  const {strategy,dependency,stageDependency,server,target}=policy.delivery;
  const {defaults,constraints}=config;
  const execution=constraints?.execution;
  const stage=strategy==="stage"?execution?.byDeliveryStrategy?.stage:undefined;
  check(defaults?.delivery?.strategy===strategy && defaults.execution?.dependency===dependency &&
    (constraints?.delivery?.strategy??strategy)===strategy &&
    [defaults.delivery,constraints?.delivery].every(row=>row?.server===server && row?.target===target) &&
    (execution?.dependency??stage?.dependency??"done")===dependency &&
    (execution?.stageDependency??stage?.stageDependency??"done")===stageDependency,"POLICY_CHANGED","BLOCKED");
}

function snapshot(source) {
  const entry=source.readVerified(check);
  check(entry,"LOCAL_REGISTRY_MISSING");
  return entry;
}

function verifyJournal(state,client) {
  const {projectBinding}=client;
  check(state.format===1 && state.project===projectBinding.project && state.store===(projectBinding.storeId??"main")
    && state.policyHash===client.policyHash,"JOURNAL_CORRUPT");
  checkRegistry(state,client.config.coordination,check);
  try {checkLocalHistory(state,projectBinding.storeId);}
  catch {check(false,"JOURNAL_CORRUPT");}
}

async function projectRow(client,state,sourceId,{id,stamp,status,archived}) {
  const {project,store,generation}=stamp;
  const record=state.changes[id];
  check(record && same(stamp,{...record.stamp,policyRevision:state.policyRevision}) && record.status===status &&
    !invalidInput("preview",{action:"complete",id,expected:stamp}) &&
    ["active","draft","preparing","completed","cancelled","superseded"].includes(status));
  const history=valueOf(await readCore(client,{id,action:"history"}));
  check(same(history.stamp,stamp) && history.planStatus===status);
  if(!archived) {
    const input={id,action:"registry"};
    const refusal=await checkSavedCI(client,input);
    if(refusal) throw new CoreRefusal(refusal);
    valueOf(await readAccess(client,input,stamp));
  }
  const events=history.events.map(({type,subject,actor,digest:checksum,...rest})=>{
    check(text(type) && subject===id && text(actor) && checksum===digest({type,subject,actor,...rest}),"JOURNAL_CORRUPT");
    return {type,subject,actor};
  });
  return {key:{kind:"local",project,store,sourceId,id,generation},stamp,state:status,archived,
    history:events,leases:[],nextAction:"history"};
}

// Обычное registry().read() обновляет clock. Здесь проверяем ту же
// границу и фильтруем истёкшие выдачи на проверенном снимке без записи.
function addLeases(source,state,rows) {
  const now=source.time();
  check(source.checkTime(now,state.registry.observed),"CLOCK_ROLLBACK");
  const byId=new Map(rows.map(row=>[row.key.id,row]));
  for(const {expected,unit,actor,expiresAt} of registryView(state,now,check).entries) {
    const row=byId.get(expected.id);
    check(row && !row.archived && row.state==="active" && text(unit) && text(actor) &&
      ["project","store","generation"].every(key=>row.key[key]===expected[key]) &&
      expected.stateVersion<=row.stamp.stateVersion,"REGISTRY_INCOMPLETE");
    row.leases.push({unit,owner:actor,expiresAt});
  }
  return new Date(now).toISOString();
}

async function observe(root,policy,id) {
  check(policyValid(policy),"POLICY_MISSING");
  policy=structuredClone(policy);
  check(policy.coreVersions.includes(manifest.version),"CORE_VERSION","BLOCKED");
  const {project,projectHash,store}=policy;
  const identity=checkout(root);
  const inputs=storeInputs(root);
  const projectBinding={root,store:root,project,projectHash};
  const actor={id:userInfo().username,source:"local",session:randomUUID(),workspace:identity.root};
  const source=localRevisionSource(root,{project,store});
  for(let attempt=0;;attempt++) {
    const client=valueOf(await bind({root,actor,projectBinding},list,"read",undefined,undefined,{localOnly:true}));
    checkPolicy(client,policy);
    valueOf(await readAccess(client,list));
    const before=snapshot(source);
    const {state}=before;
    if(client.boundVersion!==state.version) {
      if(id===undefined && attempt===0) continue;
      check(false,"STALE_PROJECT");
    }
    verifyJournal(state,client);
    let rows,conflict,readAt,failed;
    try {
      const catalog=valueOf(await readCore(client,list));
      rows=[];
      for(const row of [...catalog.plans,...catalog.history])
        rows.push(await projectRow(client,state,identity.sourceId,row));
      check(rows.length===Object.keys(state.changes).length);
      if(id!==undefined) {
        const {lastGeneration}=valueOf(await client.state.lookup({project,store,id}));
        check(lastGeneration===(state.changes[id]?.stamp.generation??0));
        valueOf(await readAccess(client,{id,action:"list"},state.changes[id]?.stamp));
        conflict=lastGeneration?"occupied":"free";
      }
      valueOf(await readAccess(client,list));
      readAt=addLeases(source,state,rows);
      check(same(identity,checkout(root)) && storeInputs(root)===inputs,"PROJECT_BINDING");
      valueOf(readBoundProject(client));
    } catch(error) {failed=error;}
    // Сверка после всех обращений к Git, часам и настройкам.
    const after=snapshot(source);
    if(after.state.version!==state.version) {
      if(id===undefined && attempt===0) continue;
      check(false,"STALE_PROJECT");
    }
    check(before.checksum===after.checksum,"JOURNAL_CORRUPT");
    if(failed) throw failed;
    return id===undefined?{status:"READY",readAt,reasons:[],rows}:conflict;
  }
}

export async function readLocal(root,policy) {
  try {return await observe(root,policy);}
  catch(error) {
    const refusal=refusalOf(error);
    return {status:refusal?.status??"UNKNOWN",readAt:new Date().toISOString(),
      reasons:[{code:refusal?.reasons[0]?.code??"LOCAL_INCOMPLETE"}]};
  }
}

export async function checkLocalId(root,policy,id) {
  if(invalidInput("read",{action:"history",id})) return "unknown";
  try {return await observe(root,policy,id);}
  catch {return "unknown";}
}
