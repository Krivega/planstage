import {validateProject} from "./core-validate.mjs";
import {configuredSqlite} from "../storage/core-sqlite.mjs";
import {externalResults} from "../kernel/decision/delivery.mjs";
import {runBinding} from "./core-result-run.mjs";
import {deliveryGuard} from "./core-delivery.mjs";
import {refusalOf} from "../kernel/refusal.mjs";
import {checkAuthority} from "../kernel/policy.mjs";
import {confirmCI,checkSavedCI,checkArchivePolicy} from "./core-ci.mjs";
import {migration,obsolete,policyMigration,priorRules} from "../kernel/migration.mjs";
import {randomUUID} from "node:crypto";
import {userInfo} from "node:os";
import {parse} from "yaml";
import {read} from "../storage/transactions.mjs";
import {hasSourceInstallation} from "../kernel/store.mjs";
import {installation} from "./installation.js";
import {configPath,invalidPolicy,readBoundProject,policyProof,singleObserver} from "../kernel/project.mjs";
import {createBoundStateClient,coreEvent} from "../kernel/revisions.mjs";
import {digest,sha256,failure,operationFingerprint} from "../kernel/hash.mjs";
import {selectWork} from "../kernel/context.mjs";
import {scopeIds} from "../kernel/decision/common.mjs";
import {checkingLease} from "../kernel/decision/registry.mjs";
import {holdsLease} from "../kernel/decision/authority.mjs";
import {confirmedChoice,previewClosure,previewCancelledArchive,applyCancellation,previewCancellation,withdrawClosure} from "../kernel/closure.mjs";
import {prepareChange,applyChange} from "./core-create.mjs";
import {prepareRevision,applyRevision} from "./core-revise.mjs";
import {checkActive,prepareBegin,applyBegin,prepareFinish,applyFinish,prepareProgress,applyProgress} from "./core-actions.mjs";
import {accessFor,latestObservation} from "./core-access.mjs";
import {connectProviders,coverageExecution,coveragePlan,runCoverage} from "./core-extension-results.mjs";
import {invalidInput,operationCatalog} from "./core-catalog.mjs";
import {readCore,unsupported,ready,valueOf,withWork} from "./core-read.mjs";

// Клиент одного вызова не сохранит локальный сеанс между просмотром и
// применением. Указание клиента не является параметром запроса Core.
export const transientSession = Symbol("transientSession");
export const leaseReplay = Symbol("leaseReplay");
export const beforeRelease = Symbol("beforeRelease");
export const sessionGuard = Symbol("sessionGuard");
export const sessionActor = Symbol("sessionActor");

const same=(a,b)=>digest(a)===digest(b);
const requestKey=({expected,operationId,digest,confirmedExpected})=>({expected:confirmedExpected??expected,operationId,digest});
const workActions=new Map([["begin",[prepareBegin,applyBegin]],["finish",[prepareFinish,applyFinish]],
  ["progress",[prepareProgress,applyProgress]]]);

// Класс приложения может хранить источник в прототипе или закрывать
// его от перечисления. Уже скопированные геттеры повторно не вызываем.
export function copyCoreOptions(options) {
  const copy={...options};
  for(const key of ["root","project","openSpec","projectBinding","source","shared","policy","policyAuthority",
    "acceptedPolicy","extensions","actor","identify","identitySource","identityServer","observe","observeMany",
    "deliverySource","localResult","reviewSource","publication","evidence","archiveFacts","area","proofs","revisionFacts",
    "outcomeFacts","workFacts","finishFacts","inputs","analysis","sources","requirementClients","workspaceClients",
    "now","resolveOutcome","stageIdle","workspace","inspectAttempt","confirmAttemptAbsent","runners","desktop",
    "activity","onPause","onVerification","validation",
    // Сохраняем также признаки устаревших входов для отказа при миграции.
    "coordination","facts","plan","beginReviews","migration","legacyAdmission","confirmOwner","resolveAssignee",
    "commitTransfer","registry"]) {
    if(!(key in options)) continue;
    const value=Object.hasOwn(copy,key)?copy[key]:options[key];
    copy[key]=typeof value==="function"?value.bind(options):value;
  }
  if("authorize" in options) copy.authorize=undefined;
  return copy;
}

export function stateRefusal(options) {
  if("state" in options) return failure("INVALID_STATE_CLIENT","BLOCKED","Передайте source вместо state.");
}

// Настройка реестра использует те же ограничения клиента, что и обычная
// операция, но не открывает локальное состояние при первом подключении.
export function setupRegistry(root,mode,options) {
  try {
    const raw=read(root,configPath);
    if(raw===null) return failure("PROJECT_MISSING","UNKNOWN");
    const projectBinding=options.projectBinding??{root,store:root,project:parse(raw,{maxAliasCount:0}).project,projectHash:sha256(raw)};
    if((options.project!==undefined&&options.project!==projectBinding.project)||
      (projectBinding.storeId??"main")!=="main") return failure("PROJECT_BINDING");
    const context={...options,root,projectBinding};
    const legacy=migration(context);
    if(legacy) return legacy;
    const config=readBoundProject(context,{root,store:options.openSpec?.store?.path??root,storeId:options.openSpec?.store?.id});
    if(config.status!=="READY") return config;
    const hash=policyProof(context,config.value);
    return checkAuthority(context,hash)??configuredSqlite(root,mode,context,{expectedHash:hash,ledgerHash:hash});
  } catch {return failure("SOURCE_UNCONFIRMED","UNKNOWN");}
}

// Без привязки от приложения доступен только простой локальный проект.
// Требования к доверенной политике и внешним определениям не угадываем.
export async function bind(options,input,method,makeState=createBoundStateClient,onClose,{localOnly=false}={}) {
  // Режим C6 задаёт внутренний вызывающий код. До обращения к расширениям,
  // удостоверению или источнику исключаем внешние варианты даже без YAML.
  if(localOnly && (!options.projectBinding || method!=="read" || input.action!=="list" || makeState!==createBoundStateClient ||
    ["shared","source","extensions","observe","observeMany","identify","policyAuthority","acceptedPolicy","now"]
      .some(key=>key in options))) return failure("LOCAL_REQUIRED");
  const refusalState=stateRefusal(options);
  if(refusalState) return refusalState;
  const legacy=migration(options)??options.extensions?.migration??migration(input)??policyMigration(input.graph?.settings,"graph.settings")??
    policyMigration(options.policy?.constraints,"policy.constraints");
  if(legacy) return legacy;
  const {root,project,shared,openSpec}=options;
  let {source}=options;
  const raw=read(root,configPath);
  let local;
  try {local=raw===null?null:parse(raw,{maxAliasCount:0});}
  catch {return failure("CONFIG_INVALID","BLOCKED","Проверьте "+configPath);}
  if(["migration","legacyAdmission","confirmOwner","resolveAssignee","commitTransfer","registry"].some(key=>options[key]!==undefined))
    return unsupported();
  const ordinary=method==="read"&&["list","status","explore","doctor"].includes(input.action);
  if(raw!==null&&local?.version!==4) return unsupported();
  if(!local) {
    if(read(root,".planstage/config.yaml")!==null||read(root,".planflow/config.yaml")!==null) return unsupported();
    if(ordinary&&!options.projectBinding) {
      if(source!==undefined||shared||hasSourceInstallation(root)) return failure("STATE_UNAVAILABLE","UNKNOWN");
      return ready(options);
    }
    if(["create","propose","attach"].includes(input.action)) {
      const prior=installation(root);
      if(prior.kind==="uncertain") return failure(prior.reason,"UNKNOWN");
    }
    return failure("PROJECT_MISSING","UNKNOWN","Инициализируйте проект PlanStage.");
  }
  if(options.policy!==undefined) {
    const invalid=invalidPolicy(options.policy);
    if(invalid) return invalid;
    options.policy=structuredClone(options.policy);
  }
  const projectBinding=options.projectBinding??{root,store:root,project:local.project,projectHash:sha256(raw)};
  if(project!==undefined&&project!==projectBinding.project) return failure("PROJECT_BINDING");
  const config=valueOf(readBoundProject({...options,projectBinding},{root,store:openSpec?.store?.path??root,storeId:openSpec?.store?.id}));
  if(localOnly && (config.coordination?.registry!=="local" || config.coordination.exclusivity!=="task"))
    return failure("LOCAL_REQUIRED");
  const policyHash=policyProof({...options,projectBinding},config);
  const refusal=checkAuthority(options,policyHash);
  if(refusal) return refusal;
  const changing=input.action==="policy";
  const accepted=changing&&options.acceptedPolicy;
  if(changing&&!accepted) return failure("POLICY_UNCONFIRMED","UNKNOWN","Укажите действующий отпечаток политики в доверенном клиенте.");
  if(config.extensions?.required?.some(id=>!options.extensions?.inspect(id)?.enabled))
    return failure("EXTENSION_REQUIRED","UNKNOWN");
  if(source===undefined&&(shared||config.coordination?.registry==="shared")&&onClose) {
    const opened=valueOf(await configuredSqlite(root,"open",{...options,projectBinding},
      {expectedHash:policyHash,ledgerHash:accepted?accepted.policyHash:policyHash}));
    onClose(opened.close);
    source=opened.source;
  }
  const state=makeState({root,project:config.project,store:projectBinding.storeId??"main",
    coordination:accepted?accepted.coordination:config.coordination,source,shared,policyHash:accepted?accepted.policyHash:policyHash});
  if((config.coordination?.registry==="shared"||shared)&&!state.shared) return failure("STATE_UNAVAILABLE","UNKNOWN");
  const policy=valueOf(await state.project());
  if(policy.policyHash!==(accepted?accepted.policyHash:policyHash)) return failure("POLICY_CHANGED");
  if(input.expected&&(input.expected.project!==config.project||input.expected.store!==(projectBinding.storeId??"main")))
    return failure("INVALID_BINDING");
  return ready({...options,state,config,projectBinding,policyHash,...(localOnly&&{localOnly,boundVersion:policy.version})});
}

// Асинхронный клиент повторно подтверждает доступ у каждой границы
// записи. Синхронные проверки файлов и оснований остаются под CAS.
function guarded(options,input,original) {
  const deliveries={},observation={};
  const {state}=options;
  async function check() {
    const current=await accessFor(original,input,input.action==="recover"?"recover":"apply",input.expected);
    if(current.status!=="READY") return current;
    for(const k of ["actor","revisionFacts","finishFacts","outcomeFacts","workFacts","evidence","archiveFacts","proofs"])
      if(!same([options[k]],[current.value[k]])) return failure("OBSERVATION_STALE");
    await deliveries.verify?.();
    observation.current=current.value;
    const paused=options[sessionGuard]?.();
    if(paused) return paused;
    const config=readBoundProject(options);
    if(config.status!=="READY") return config;
    if(policyProof(options,config.value)!==options.policyHash) return failure("POLICY_CHANGED");
    return checkAuthority(options,options.policyHash)??ready(true);
  }
  if(!state) return options;
  function protect(target,keys) {
    const out=Object.create(target);
    for(const key of keys) Object.defineProperty(out,key,{value:async(...args)=>{
      if(key==="start" && deliveries.lock) deliveries.startAttempted=false;
      const result=await check();
      if(result.status!=="READY") return result;
      // Последнее ожидание завершилось. До условного перехода в реестре
      // больше нет асинхронных обращений к поставщику прав.
      if(key==="transition"&&args[0].action==="release"&&options[beforeRelease]) {
        const [command,held,view]=args;
        const saved=options[beforeRelease](held,options.finishFacts,view);
        if(saved.status!=="READY") return saved;
        return target.transition(command);
      }
      if(deliveries.lock && ["start","writeFinish","commit"].includes(key))
        return deliveries.lock(()=>{
          if(key==="start") deliveries.startAttempted=true;
          return target[key](...args);
        });
      return target[key](...args);
    }});
    return out;
  }
  const client=protect(state,["confirmCI","saveSnapshot","start","writeFinish","progressClosure","commit","register","withdraw","finishCleanup"]);
  Object.defineProperty(client,"registry",{value:who=>protect(state.registry(who),["transition","defer","switchPolicy"])});
  return {...options,state:client,recheck:check,[deliveryGuard]:deliveries,[latestObservation]:observation};
}

function reply(result,extra={}) {
  const data=result.status==="READY"&&Object.hasOwn(result,"value")?result.value:result;
  const response={version:1,status:"READY",reasons:[],nextActions:[],...extra,...data};
  if(response.stamp) response.generation=response.stamp.generation;
  if(response.recovery) {
    response.recovery=requestKey(response.recovery);
    response.nextActions=["recover"];
  }
  return response;
}

async function lease(options,input,apply) {
  const {expected,unit,action,operationId}=input;
  const identity={actor:options.actor.id,session:options.actor.session,workspace:options.actor.workspace};
  const registry=options.state.registry(identity);
  if(apply) {
    const prior=await options.state.outcome(expected,operationId,"lease");
    if(prior.status==="READY") {
      const obsoleteRules=await priorRules(options.state,expected);
      if(obsoleteRules) return obsoleteRules;
      const row=prior.value.lease;
      if(prior.value.digest!==input.digest||!holdsLease(row,identity)||row.action!==action||
        row.unit!==unit||!same(row.expected,expected)) return failure("OPERATION_CONFLICT");
      return prior.value;
    }
    if(prior.reasons[0].code!=="OPERATION_NOT_FOUND") return prior;
    if(options[leaseReplay]) {
      options[leaseReplay].absent=true;
      // Повторное освобождение требует нового обзора занятости и новой
      // точки продолжения. Без прежнего результата снимаем только паузу.
      if(action==="release") return failure("OPERATION_NOT_FOUND");
    }
  }
  async function transition(view,held,verify,acceptance) {
    const command={action,unit,expected,operationId,session:identity.session,registryVersion:view.version,
      ...(acceptance?.length&&{localAcceptance:acceptance,projectVersion:view.projectVersion}),
      leaseGeneration:held?.leaseGeneration??0,...(held&&{leaseId:held.leaseId})};
    const hash=digest({command,owner:identity});
    if(!apply) return ready({operationId,digest:hash,expected,unit,lease:held,command});
    if(input.digest!==hash) return failure("STALE_PREVIEW");
    const extra=action==="release"&&options[beforeRelease]?[held,view]:verify?[verify]:[];
    return ready({stamp:expected,lease:valueOf(await registry.transition(command,...extra))});
  }
  if(action==="claim") return withWork(options,input,"claim",work=>{
    const choice=valueOf(selectWork(work.plan,options.actor,work.view.entries));
    if(!choice.canClaim) return failure("CLAIM_UNAVAILABLE");
    const accepted=work.plan.localAcceptance;
    const verify=()=>{
      if(options.localResult && !options.state.shared) work.check();
      checkActive(options,work.plan,work.choice);
      if(!same(accepted,work.plan.localAcceptance)) return failure("STALE_PREVIEW");
      return selectWork(work.plan,options.actor,work.view.entries);
    };
    const required=options.localResult && !options.state.shared || work.plan.effective.settings.review?.implementation?.required ||
      externalResults(work.plan).length>0;
    return transition(work.view,undefined,required?verify:undefined,accepted);
  });
  const stamp=valueOf(await options.state.read(expected));
  if(!same(stamp,expected)) return failure("STALE_REVISION");
  const view=valueOf(await registry.read());
  const held=view.entries.find(e=>e.expected.id===expected.id&&e.expected.generation===expected.generation&&
    e.scope.members.includes(unit)&&holdsLease(e,identity));
  if(!held) return failure("LEASE_REQUIRED");
  if(action==="release") {
    const active=[...options.finishFacts?.working??[],...options.finishFacts?.checking??[]];
    if(active.some(id=>held.scope.members.includes(id)) || checkingLease(view,held))
      return failure("WORK_IN_PROGRESS");
  }
  return transition(view,held);
}

async function workChange(options,input,apply) {
  const {action,confirmation,digest:hash,operationId,expected,unit,...rest}=input;
  const [prepare,commit]=workActions.get(action);
  const params={...rest,expected,unit,operationId};
  if(!apply) {
    const view=valueOf(await prepare(options,params));
    return ready({...view,confirmation:view});
  }
  // Сначала проверяем исторический исход под теми же полномочиями.
  // Совпадение ID запроса само по себе не подтверждает команду.
  const prior=await options.state.operation(requestKey(input));
  if(prior.status==="READY") {
    const obsoleteRules=await priorRules(options.state,expected);
    if(obsoleteRules) return obsoleteRules;
    const {phase,request,events,result,stamp}=prior.value;
    const event=events[0];
    const {digest:proof,...body}=confirmation??{};
    if(request.work?.action!==action || request.work.actor!==digest(options.actor) ||
      event.type!==(action==="progress"?"verify":action) || event.unit!==unit ||
      confirmation && (proof!==hash || digest(body)!==hash)) return failure("OPERATION_CONFLICT");
    valueOf(await options.state.read(expected));
    if(phase!=="done" || result.cleanupPending)
      return {...failure("RECOVERY_REQUIRED","UNKNOWN"),recovery:request};
    if(result.status!=="READY") return result;
    if(action==="begin") return ready({stamp,replayed:true,attempt:{...event.attempt,expected,operationId,actor:event.actor},canEdit:false});
    const {doneUnits,measurements,warnings,pending}=event;
    return ready({stamp,replayed:true,doneUnits,releaseLease:request.releaseLease,...releasedLease(request),
      ...(action==="finish" && {unit,measurements,warnings,pending})});
  }
  if(prior.reasons[0].code!=="OPERATION_NOT_FOUND") return prior;
  const view=confirmation??valueOf(await prepare(options,params));
  if(view.operationId!==operationId||view.digest!==hash||view.unit!==unit||!same(view.expected,expected))
    return failure("STALE_PREVIEW");
  return commit(options,view);
}

async function publication(options,input,apply) {
  const {expected,operationId,action}=input;
  const request=requestKey(input);
  const [preview,advance]=action==="complete"?[previewClosure,advanceClosure]:[previewCancelledArchive,advanceCancelledArchive];
  if(apply) {
    const prior=await advance(request,undefined,options);
    if(prior.reasons?.[0]?.code!=="OPERATION_NOT_FOUND") return prior;
  }
  const view=valueOf(await preview(options,expected,operationId));
  if(!apply) return ready({...view,...view.request});
  if(input.digest!==view.request.digest) return failure("STALE_PREVIEW");
  return advance(request,view.bundle,options);
}

async function withdraw(options,input,apply) {
  const {expected,operationId,originalDigest}=input;
  const request={expected,operationId,digest:originalDigest};
  const row=valueOf(await options.state.operation(request));
  if(!row.events[0].closure) return failure("OPERATION_CONFLICT");
  const choice=await confirmedChoice(options.state,row,request);
  const view={expected,operationId,originalAction:row.events[0].type,route:choice.route,reference:row.closure?.reference};
  const hash=digest({request,view,actor:options.actor});
  if(!apply) return ready({...view,digest:hash});
  if(input.digest!==hash) return failure("STALE_PREVIEW");
  return withdrawClosure(request,options);
}

async function verify(options,input,apply) {
  const {operationId,expected,mode="final",focus}=input;
  const caller=digest({actor:options.actor,mode,focus});
  let retry,current=expected;
  if(apply) {
    const prior=await options.state.operation(requestKey(input));
    if(prior.status==="READY") {
      const obsoleteRules=await priorRules(options.state,expected);
      if(obsoleteRules) return obsoleteRules;
      const {phase,events,request}=prior.value;
      if(events[0].type!=="verify" || request.verification?.caller!==caller) return failure("OPERATION_CONFLICT");
      current=valueOf(await options.state.read(expected));
      if(phase!=="done") return {...failure("OUTCOME_UNKNOWN","UNKNOWN"),recovery:request};
      const {pendingChecks}=request.verification.result;
      if(!pendingChecks?.length) {
        const {localResult,result}=request.verification;
        if(!localResult) return result;
        return withWork(options,{...input,expected:current},"verify",work=>{
          const snapshot=coveragePlan(work.outcome(),{...options,operationId,mode,focus});
          return same(localResult,runBinding(work,snapshot))?result:failure("STALE_PREVIEW");
        });
      }
      const registered=options.extensions?.provider("checks")?.runners;
      if(!pendingChecks.every(id=>Object.hasOwn(registered??{},id))) return {...request.verification.result,recovery:request};
      if(!same({...current,stateVersion:expected.stateVersion},expected)) return failure("STALE_REVISION");
      retry=prior.value;
    } else if(prior.reasons[0].code!=="OPERATION_NOT_FOUND") return prior;
  }
  return withWork(options,{...input,expected:current},"verify",async work=>{
    const params={...options,operationId,mode,focus,after:options.finishFacts?.observations??options.evidence??[]};
    const plan=work.outcome();
    const snapshot=coveragePlan(plan,params);
    const local=options.localResult && !options.state.shared && !work.publication && mode==="final";
    const binding=()=>local?runBinding(work,coveragePlan(work.outcome(),params)):undefined;
    const localResult=local?runBinding(work,snapshot):undefined;
    const hash=digest({operationId,expected,mode,focus,actor:options.actor,localResult,
      inputs:snapshot.facts.checkInputs,build:snapshot.facts.build,publication:work.publication});
    if(!apply) {
      const {selection,selected,decision}=await runCoverage(plan,{...params,mode:"plan",selectionMode:mode});
      if(!selection) return decision;
      return ready({operationId,expected,digest:hash,selection,selected,decision});
    }
    if(hash!==input.digest) return failure("STALE_PREVIEW");
    const {executable,decision:initial,selected}=coverageExecution(snapshot,params);
    if(!executable) return {observations:[],coverage:initial.report,status:initial.status,reasons:initial.reasons??[]};
    const confirmedInputs=digest(snapshot.facts.checkInputs);
    valueOf(await options.recheck());
    if(work.refresh) await work.refresh();
    else work.check();
    const record=mode==="final" && Object.values(snapshot.facts.checkInputs).some(check=>check.fresh);
    const units=Object.fromEntries(selected.map(row=>[row.id,[...scopeIds(snapshot.effective.graph,row.unit)]]));
    const request={...requestKey(input),projectVersion:work.view.projectVersion,
      verification:{caller,actor:digest(options.actor),fresh:record,units,
        ...(mode!=="final"&&{mode}),...(localResult&&{localResult}),...(retry&&{reconcile:operationFingerprint("plan",retry.request,retry.events)})}};
    const event=checks=>coreEvent(request,"verify",options.actor.id,{publication:work.publication,
      ...(checks&&{freshChecks:checks})});
    const currentInputs=()=>digest(coveragePlan(work.outcome(),params).facts.checkInputs);
    const guard=(expectedInputs=confirmedInputs,afterBinding=localResult)=>{
      try {
        work.check();
        return currentInputs()===expectedInputs && same([binding()],[afterBinding])?
          ready(true):failure("STALE_PREVIEW");
      } catch(error) {return refusalOf(error)??failure("CHECK_UNAVAILABLE","UNKNOWN");}
    };
    valueOf(guard());
    if(!retry) {
      const prepared={...request,verification:{...request.verification,prepared:true}};
      const saved=await options.state.start(prepared,[event()],guard);
      if(saved.status!=="READY") return saved.status==="UNKNOWN"?{...saved,recovery:request}:saved;
    }
    try {
      if(work.refresh) await work.refresh();
      valueOf(await options.state.start(request,[event()],guard));
      const previous=retry?.request.verification.result;
      const {decision,observations,pendingChecks=previous?.pendingChecks}=await runCoverage(
        {...work.outcome(),freshRun:undefined},params,confirmedInputs,previous);
      if(work.refresh) await work.refresh();
      const after=currentInputs(),afterBinding=binding();
      const result={observations,coverage:decision.value??decision.report,status:decision.status,reasons:decision.reasons??[]};
      // Если вход изменился при выполнении, сохраняем отрицательную
      // оценку и исходные наблюдения. Свежим такой запуск не считается.
      if(after!==confirmedInputs || !same([afterBinding],[localResult])) {
        result.inputsChanged=true;
        if(result.status==="READY") result.status="UNKNOWN";
        if(!result.reasons.some(r=>r.code==="INPUT_CHANGED"))
          result.reasons.push(...failure("INPUT_CHANGED","UNKNOWN").reasons);
      }
      if(pendingChecks?.length) {
        result.pendingChecks=pendingChecks;
        if(result.status==="READY") Object.assign(result,failure("OUTCOME_UNKNOWN","UNKNOWN"));
      }
      request.verification.result=JSON.parse(JSON.stringify(result));
      const checks=record?observations.filter(r=>!result.inputsChanged && r.fresh).map(r=>r.integrity):undefined;
      valueOf(await options.state.commit(request,[event(checks)],undefined,()=>guard(after,afterBinding)));
      return {...request.verification.result,...(result.pendingChecks && {recovery:request})};
    } catch(error) {
      return {...(refusalOf(error)??failure("OUTCOME_UNKNOWN","UNKNOWN")),recovery:request};
    }
  });
}

// YAML предлагает новые требования. До согласования действует прежняя
// привязка. Номер из первого просмотра нужен и после остановки выдач.
async function policyChange(options,input,apply) {
  const {state,actor,config,policyHash,acceptedPolicy}=options;
  const {expectedVersion:version,operationId}=input;
  const current=valueOf(await state.project());
  if(!current.version||policyHash===current.policyHash) return failure("POLICY_UNCHANGED");
  const conflict=await checkArchivePolicy(options,current.awaitingArchive);
  if(conflict) return conflict;
  const registry=state.registry({actor:actor.id,session:actor.session,workspace:actor.workspace});
  const command={version,operationId,policyHash,...(config.coordination&&{coordination:config.coordination})};
  const {pending,attempts,coordination}=valueOf(await registry.read());
  // Для отменённых и исключённых задач больше нет begin. Удалять их
  // остаток можно только при явном доказательстве отсутствия эффектов.
  const allowed=new Set();
  const confirm=row=>{
    if(!allowed.has(digest(row))) return;
    try {
      const result=options.confirmAttemptAbsent(structuredClone(row));
      const {absent,operationsConfirmed,proof}=result?.value??{};
      if(result?.status==="READY" && absent===true && operationsConfirmed===true &&
        typeof proof==="string" && /^[a-f0-9]{64}$/.test(proof)) return proof;
    } catch {}
  };
  if(options.confirmAttemptAbsent && coordination && (!config.coordination || config.coordination.exclusivity==="files")) {
    for(const row of attempts) {
      const {expected,id,unit}=row;
      const access=await accessFor(options,{id:expected.id,action:"history",unit},"read",expected);
      if(access.status!=="READY") return access;
      if(!same(actor,access.value.actor)) return failure("IDENTITY_CHANGED");
      const obsoleteRules=await priorRules(state,expected);
      if(obsoleteRules) return obsoleteRules;
      const attempt=digest(row);
      allowed.add(attempt);
      const proof=confirm(row);
      if(proof) (command.absent??=[]).push({id,expected,attempt,proof});
    }
  }
  if(pending?.request.absent) command.absent=pending.request.absent;
  const hash=digest({command,actor,acceptedPolicy,policyRevision:current.policyRevision,binding:options.projectBinding});
  if(!apply) {
    if(pending?!same(pending.request,command):current.version!==version) return failure("STALE_PROJECT");
    return ready({operationId,digest:hash,config,acceptedPolicy,command});
  }
  if(input.digest!==hash) return failure("STALE_PREVIEW");
  return registry.switchPolicy(command,confirm);
}

function change(options,input,apply) {
  const {action}=input;
  if(action==="confirm-ci") return confirmCI(options,input,apply);
  if(action==="policy") return policyChange(options,input,apply);
  if(["create","propose","attach","prepare-graph"].includes(action)) return (apply?applyChange:prepareChange)(options,input);
  if(["activate","revise"].includes(action)) return (apply?applyRevision:prepareRevision)(options,input);
  if(workActions.has(action)) return workChange(options,input,apply);
  if(["claim","renew","release"].includes(action)) return lease(options,input,apply);
  if(["complete","archive"].includes(action)) return publication(options,input,apply);
  if(action==="withdraw") return withdraw(options,input,apply);
  if(action==="verify") return verify(options,input,apply);
  if(action==="cancel"||action==="supersede")
    return apply?applyCancellation(input,options):previewCancellation(options,input,input.operationId);
  return failure("INVALID_REQUEST");
}

/**
 * @param {import("../kernel/types.js").CoreOptions} options
 * @returns {import("../kernel/types.js").PlanStageCore}
 */
export function createPlanStageCore(options) {
  return createCoreWithClient(options,createBoundStateClient);
}

export function createCoreWithClient(options,makeState) {
  const refusal=stateRefusal(options);
  if(refusal) {
    const reject=async()=>reply(structuredClone(refusal));
    return Object.freeze({read:reject,preview:reject,apply:reject,recover:reject});
  }
  const base=copyCoreOptions(options);
  const local={id:userInfo().username,source:"local",session:randomUUID(),workspace:digest(base.root)};
  async function invoke(method,raw) {
    let close;
    try {
      const legacy=migration(base)??migration(raw)??base.extensions?.migration;
      if(legacy) return reply(legacy);
      if(raw?.action==="accept") return reply(obsolete("action.accept"));
      const input=structuredClone(raw);
      if(method==="read"&&input&&input.action===undefined) input.action="list";
      const error=invalidInput(method,input);
      if(error) return reply(error);
      if(method==="recover") input.action="recover";
      if(method==="preview") input.operationId??=randomUUID();
      if(input.action==="catalog") return reply(ready({operations:operationCatalog()}));
      if(input.action==="validate") return reply(await validateProject(base));
      if(input.action==="evaluate") return invoke("preview",input.request);
      const connected=base.extensions?connectProviders(singleObserver(base)):base;
      const project=valueOf(await bind({...connected,actor:connected.actor??local},input,method,makeState,fn=>{close=fn}));
      // evaluate входит сюда как preview. При отсутствии сеанса сначала
      // возвращаем диагностику формата и привязки, не вызывая операцию.
      if(base[transientSession] && !connected.actor && !connected.identify &&
        (method==="preview"||method==="apply") && !["attach","create","propose","prepare-graph"].includes(input.action))
        return reply(failure("SESSION_REQUIRED","UNKNOWN",base[transientSession]));
      const refusal=await checkSavedCI(project,input);
      if(refusal) return reply(refusal);
      const client=valueOf(await accessFor(project,input,method,input.expected));
      if(base[sessionActor]&&!same(client.actor,base[sessionActor])) return reply(failure("IDENTITY_CHANGED","UNKNOWN"));
      if(method==="read") return reply(await readCore(client,input));
      const apply=method!=="preview";
      const context=apply?guarded(client,input,project):client;
      if(method==="recover") return reply(await reconcile(requestKey(input),context));
      const result=await change(context,input,apply);
      return reply(result,{action:input.action,id:input.id,operationId:input.operationId,...(apply&&{digest:input.digest})});
    } catch(error) {
      return reply(refusalOf(error)??failure("CORE_UNAVAILABLE","UNKNOWN","Не удалось подтвердить состояние проекта."));
    } finally {close?.();}
  }
  return Object.freeze({read:(input={})=>invoke("read",input),preview:input=>invoke("preview",input),
    apply:input=>invoke("apply",input),recover:input=>invoke("recover",input)});
}
import {externalProof,recoveryAccess,recoveryResult,releasedLease,verificationProof} from "../kernel/recovery.mjs";
import {recoverFinish} from "./core-actions.mjs";
import {advanceClosure,advanceCancelledArchive} from "../kernel/closure.mjs";

/**
 * @param {import("../kernel/types.js").Request} input
 * @param {import("../kernel/types.js").CoreOptions & {state:import("../kernel/types.js").StateClient}} options
 * @returns {Promise<import("../kernel/types.js").CoreOperationResult<import("../kernel/types.js").CoreResult>>}
 */
export async function reconcile(input,options) {
  try {
    const legacy=migration(options);
    if(legacy) return legacy;
    const {state}=options;
    const {expected,operationId,digest:fingerprint}=structuredClone(input);
    if(!expected || !operationId || !fingerprint) return failure("INVALID_REQUEST");
    if(!state) return failure("STATE_UNAVAILABLE","UNKNOWN");
    const key={expected,operationId,digest:fingerprint};
    const control=await state.project();
    if(control.status!=="READY") return control;
    const access=(unit,identity)=>recoveryAccess(options,expected,control.value.policyHash,unit,identity);
    const who=access();
    if(who.status!=="READY") return who;
    const found=await state.operation(key);
    if(found.status!=="READY") {
      const code=found.reasons?.[0]?.code;
      if(code==="OPERATION_CONFLICT" || code==="OPERATION_NOT_FOUND") {
        const message=code==="OPERATION_CONFLICT"?
          "Сверьте expected с журналом и digest с исходным запросом. Отпечаток события для recover не подходит.":
          "Сверьте operationId исходного запроса и поколение плана в expected. Исход не подтверждён.";
        return {...found,reasons:[{...found.reasons[0],message},...found.reasons.slice(1)]};
      }
      return found;
    }
    let row=found.value;
    const {unit,type}=row.events[0];
    if(["review","accept","approve"].includes(type)) return obsolete("event."+type);
    if(type!=="prepare") {
      const previous=await priorRules(state,expected);
      if(previous) return previous;
    }
    const verify=()=>access(unit,who.value);
    const allowed=verify();
    if(allowed.status!=="READY") return allowed;
    if(type==="verify" && row.request.verification) {
      const verification=row.request.verification;
      if(row.phase!=="done" || verification.result?.pendingChecks?.length && options.resolveOutcome) {
        const checkScope=()=>{
          for(const id of new Set(Object.values(verification.units).flat())) {
            const scoped=access(id,who.value);
            if(scoped.status!=="READY") return scoped;
          }
          return verify();
        };
        const permitted=checkScope();
        if(permitted.status!=="READY") return permitted;
        const proof=await verificationProof(row,options,who.value);
        if(proof.status!=="READY") return proof;
        const saved=await state.commit(row.request,row.events,proof.value,checkScope);
        if(saved.status!=="READY") return saved;
        const updated=await state.operation(key);
        if(updated.status!=="READY") return updated;
        row=updated.value;
        const checked=checkScope();
        if(checked.status!=="READY") return checked;
      }
      const {actor,result}=row.request.verification;
      const {status,reasons}=result;
      // Полный отчёт возвращаем только исходному сеансу.
      return ready({...(actor===digest(options.actor)&&result),status,reasons,stamp:row.stamp,operationId,digest:fingerprint});
    }
    if(row.phase!=="done" || ["complete","archive"].includes(type) && row.events[0].closure) {
      let result;
      if(["complete","archive"].includes(type) && row.events[0].closure) {
        result=await (type==="archive"?advanceCancelledArchive:advanceClosure)(key,undefined,options);
      } else if(row.phase==="pending" && type==="finish") {
        result=await recoverFinish(options,row,who.value,verify);
      } else {
        const proof=await externalProof(row,options,who.value);
        if(proof.status!=="READY") return proof;
        result=await state.commit(row.request,row.events,proof.value,verify);
      }
      if(result.status!=="READY" && !["EFFECT_REJECTED","CLOSURE_WITHDRAWN"].includes(result.reasons[0]?.code)) return result;
    }
    const done=await state.operation(key);
    if(done.status!=="READY") return done;
    if(done.value.phase!=="done") return failure("OUTCOME_UNKNOWN","UNKNOWN");
    let reply;
    try {reply=await state.finishCleanup(key,who.value,verify);}
    catch {reply=failure("STATE_UNAVAILABLE","UNKNOWN");}
    if(reply.status!=="READY")
      return done.value.result.cleanupPending?failure("CLEANUP_PENDING","UNKNOWN"):reply;
    const confirmed=verify();
    if(confirmed.status!=="READY") return confirmed;
    const result=recoveryResult(reply.value.result);
    return ready({...result,...(result.status==="READY"&&releasedLease(row.request))});
  } catch {return failure("OUTCOME_UNKNOWN","UNKNOWN");}
}
