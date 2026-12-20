import {installedModule} from "../helpers/openspec.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {catalog,ready,snapshot,call} from "../helpers/core-public.mjs";

function blocked(result,path,access=false) {
  assert.equal(result.status,"BLOCKED",JSON.stringify(result.reasons));
  assert.equal(result.reasons[0].code,access?"CORE_ACCESS_MIGRATION_REQUIRED":"CORE_POLICY_MIGRATION_REQUIRED");
  assert.ok(result.reasons[0].message.endsWith(path),result.reasons[0].message);
}

test("01. Удалённые условия не становятся локальными настройками по умолчанию",async t=>{
  const {pkg,request,open,root}=await catalog(t);
  const project={version:4,project:"store"};
  const before=snapshot(root);
  for(const [settings,path] of [
    ...["none","automatic","manual","independent","agent","external","combined"].map(mode=>[{acceptance:{mode}},"acceptance.mode"]),
    [{acceptance:{approvals:[{sources:["gitlab"]}]}},"acceptance.approvals"],
    [{review:{rules:[{actions:[]}]}},"review.rules[0].actions"],
    [{review:{groups:[]}},"review.groups"],[{review:{plan:{quorum:2}}},"review.plan"],
    [{complete:{require:["review"]}},"complete.require"],
    [{delivery:{jobs:[]}},"delivery.jobs"],[{delivery:{workflow:{requireSuccessfulCI:false}}},"delivery.workflow"],
    [{delivery:{exactHead:false}},"delivery.exactHead"]
  ]) {
    const graph={...request.graph,settings};
    blocked(pkg.corePlanning.resolveSettings(project,undefined,graph),path);
    blocked(await open().preview({...request,graph}),path);
    blocked(pkg.corePlanning.resolveSettings({...project,defaults:settings},undefined,request.graph),path);
  }
  assert.deepEqual(snapshot(root),before);
});

test("01. Проект YAML и правила вызывающего приложения не обходят переход",async t=>{
  const constraints={review:{plan:{required:true,source:"user"}}};
  const {api,request}=await catalog(t,{constraints});
  blocked(await api.preview(request),"project.constraints.review.plan");
  const other=await catalog(t);
  blocked(await other.open({policy:{constraints}}).preview(other.request),"policy.constraints.review.plan");
  blocked(other.pkg.coreDecision.revisionAdmission({groups:[{}]},{}),"scope.groups");
  blocked(other.pkg.coreDecision.revisionAdmission({groups:[]},{reviews:[]}),"revisionFacts.reviews");
});

test("01. Повтор и восстановление проверяют устаревшие входы до обращения к источникам",async t=>{
  const {api,request,open,id,unit,root}=await catalog(t);
  const draft=await call(api,request);
  const {stamp:expected}=await call(api,{id,action:"activate",expected:draft.stamp});
  const input={id,action:"finish",unit,expected};
  const {operationId,digest,confirmation}=ready(await api.preview(input));
  const command={...input,operationId,digest,confirmation};
  ready(await api.apply(command));
  const before=snapshot(root);
  let calls=0;
  const callback=()=>{calls++;return true;};
  for(const [extra,path,access] of [
    [{authorize:callback},"authorize",true],[{publication:{authorize:callback}},"publication.authorize",true],
    [{workFacts:{allowed:{[unit]:false}}},"workFacts.allowed."+unit,true],
    [{facts:{permissions:false}},"facts.permissions",true],
    [{publication:{publish:callback}},"publication.publish"],[{publication:{stop:callback}},"publication.stop"],
    [{revisionFacts:{reviews:[]}},"revisionFacts.reviews"],[{evidence:[{kind:"acceptance"}]},"evidence[0].kind"]
  ]) {
    const old=open({...extra,identify:callback,observe:callback,resolveOutcome:callback});
    blocked(await old.apply(command),path,access);
    blocked(await old.recover({expected,operationId,digest}),path,access);
  }
  assert.equal(calls,0);
  assert.deepEqual(snapshot(root),before);
});

test("01. Запрет из наблюдения или удостоверения виден до выполнения действия",async t=>{
  const {request,options,open,pkg}=await catalog(t);
  class OldClient {
    authorize(){calls++;return false;}
    publish(){calls++;}
  }
  let calls=0;
  blocked(await open({publication:new OldClient()}).preview(request),"publication.authorize",true);
  blocked(pkg.coreDecision.decide({plan:{version:6},policy:{coordination:{permissions:[]}}}),"policy.coordination.permissions",true);
  assert.equal(pkg.coreDecision.decide({plan:{version:5}}).status,"BLOCKED");
  blocked(await open({identify:()=>({...options.actor,authorized:false}),observe:()=>{calls++;}}).preview(request),
    "actor.authorized",true);
  assert.equal(calls,0);
  for(const allowed of [{},[],false]) {
    blocked(await open({observe:()=>({facts:{allowed}})}).preview(request),"facts.allowed",true);
  }
  blocked(await open().preview({action:"accept"}),"action.accept");
});

test("03. Новое предложение CI связано с проектом, снимком, правилами и идентификатором",async t=>{
  const {pkg,request}=await catalog(t);
  const project={version:4,project:"store"};
  const delivery={strategy:"stage",provider:"gitlab",target:"main",jobs:["build"]};
  const resolve=(proposalId,confirmation,patch={},config=project)=>
    pkg.corePlanning.resolveSettings(config,undefined,{...request.graph,settings:{delivery:{...delivery,...patch}}},{},request.id,
      {proposalId,confirmation});
  const first=resolve("one");
  blocked(first,"delivery.jobs");
  const {digest}=first.ci;
  assert.equal(resolve("one",digest).status,"READY");
  for(const changed of [resolve("two",digest),resolve("one",digest,{target:"next"}),
    resolve("one",digest,{jobs:["lint"]}),resolve("one",digest,{workflow:{requireSuccessfulCI:true}}),
    resolve("one",digest,{}, {...project,constraints:{delivery:{target:"main"}}})]) {
    assert.equal(changed.status,"BLOCKED");
    assert.notEqual(changed.ci.digest,digest);
  }
});

test("03. Подтверждение предложения и отдельный переход при прежнем policyHash",async t=>{
  const {request,api,id,open,root}=await catalog(t);
  const delivery={strategy:"stage",provider:"gitlab",target:"main",jobs:["build"]};
  const attach={...request,graph:{...request.graph,settings:{delivery}}};
  const before=snapshot(root);
  const first=await api.preview(attach);
  blocked(first,"delivery.jobs");
  const proposal={...attach,operationId:first.operationId,ciConfirmation:first.ci.digest};
  blocked(await api.preview({...proposal,operationId:"other"}),"delivery.jobs");
  const preview=ready(await api.preview(proposal));
  const altered={...proposal,graph:{...request.graph,settings:{delivery:{...delivery,target:"next"}}}};
  blocked(await api.apply({...altered,digest:preview.digest}),"delivery.jobs");
  assert.deepEqual(snapshot(root),before);
  await call(api,proposal);
  const status=ready(await api.read({action:"status",id}));
  assert.equal(status.conditions,preview.conditions);
  assert.equal(status.policyHash,preview.policyHash);
  assert.equal(status.ci.revision,status.stamp.revision);
  const transition={action:"confirm-ci",id,expected:status.stamp,expectedVersion:status.projectVersion};
  const {digest,confirmation,operationId}=ready(await api.preview(transition));
  const apply={...transition,digest,confirmation,operationId};
  assert.equal((await api.apply({...apply,confirmation:{...confirmation,revision:8}})).status,"BLOCKED");
  const result=ready(await api.apply(apply));
  assert.equal(result.stamp.stateVersion,status.stamp.stateVersion+1);
  assert.equal(result.version,1);
  assert.equal(result.projectVersion,status.projectVersion+1);
  assert.equal(result.stamp.policyRevision,status.stamp.policyRevision);
  assert.deepEqual(ready(await api.apply(apply)),result);
  assert.equal((await api.preview(transition)).reasons[0].code,"STALE_REVISION");
  const trusted=open({acceptedPolicy:{policyHash:status.policyHash}});
  assert.equal((await trusted.preview({action:"policy",expectedVersion:result.projectVersion})).reasons[0].code,"POLICY_UNCHANGED");
});

test("03. Доверенная среда сверяет код, зависимости и правила до эффектов",async t=>{
  const {api,request,open,root}=await catalog(t);
  const before=snapshot(root);
  const {policyHash}=ready(await api.preview(request));
  const valid={policyHash,checkerVerified:true,dependenciesVerified:true};
  let proof;
  const external=open({policyAuthority:()=>proof});
  for(proof of [undefined,{...valid,checkerVerified:false},{...valid,dependenciesVerified:false}])
    assert.equal((await external.preview(request)).status,"UNKNOWN");
  proof={...valid,policyHash:"a".repeat(64)};
  assert.equal((await external.preview(request)).reasons[0].code,"POLICY_CHANGED");
  proof=valid;
  const {digest,operationId}=ready(await external.preview(request));
  proof=undefined;
  assert.equal((await external.apply({...request,digest,operationId})).status,"UNKNOWN");
  assert.deepEqual(snapshot(root),before);
});

test("03. Новые defaults меняют предложение, а обязательная политика требует перехода действующего плана",async t=>{
  const delivery={strategy:"stage",provider:"gitlab",target:"main",jobs:["build"]};
  const {request,api,id,open,put,root,unit,pkg}=await catalog(t,{defaults:{delivery}});
  const first=await api.preview(request);
  blocked(first,"delivery.jobs");
  const proposal={...request,operationId:first.operationId,ciConfirmation:first.ci.digest};
  const preview=ready(await api.preview(proposal));
  const rewrite=constraints=>put(".planstage/core.yaml",JSON.stringify({version:4,project:"store",
    defaults:{delivery:{...delivery,target:"next"}},constraints}));
  const next=open({projectBinding:undefined});
  rewrite();
  const changed=await next.apply({...proposal,digest:preview.digest});
  blocked(changed,"delivery.jobs");
  assert.equal(first.ci.policyHash,changed.ci.policyHash);
  assert.notEqual(first.ci.conditions,changed.ci.conditions);
  const desired={...request,graph:{...request.graph,settings:{delivery}}};
  const retry=await next.preview(desired);
  await call(next,{...desired,operationId:retry.operationId,ciConfirmation:retry.ci.digest});
  const saved=ready(await next.read({action:"status",id}));
  assert.equal(saved.effective.settings.delivery.target,"main");
  const config={version:4,project:"store",defaults:{delivery:{...delivery,target:"next"}}};
  const pure=pkg.corePlanning.resolveSettings(config,saved.effective.graph,{},undefined,id,{proposalId:"ci"});
  assert.equal(pure.ci.conditions,saved.conditions);
  assert.equal(pure.ci.policyHash,saved.policyHash);
  const edit=pkg.corePlanning.resolveSettings(config,saved.effective.graph,
    {units:[{id:unit,kind:"stage",paths:["src/b"],criterion:"Other"}]},undefined,id,
    {proposalId:"ci",confirmation:pure.ci.digest});
  blocked(edit,"delivery.jobs");
  assert.notEqual(edit.ci.conditions,saved.conditions);
  rewrite({delivery:{target:"main"}});
  const updated=open({projectBinding:undefined,acceptedPolicy:{policyHash:saved.policyHash}});
  await call(updated,{action:"policy",expectedVersion:saved.projectVersion});
  const stale=await updated.read({action:"status",id});
  blocked(stale,"delivery.jobs");
  blocked(await updated.preview({action:"activate",id,expected:stale.stamp}),"delivery.jobs");
  const before=snapshot(root);
  const transition={action:"confirm-ci",id,expected:stale.stamp,expectedVersion:stale.projectVersion};
  assert.equal((await updated.preview({...transition,expectedVersion:saved.projectVersion})).reasons[0].code,"STALE_PROJECT");
  assert.deepEqual(snapshot(root),before);
  await call(updated,transition);
  const confirmed=ready(await updated.read({action:"status",id}));
  assert.equal(confirmed.policyHash,stale.policyHash);
  assert.notEqual(confirmed.policyHash,saved.policyHash);
  rewrite({delivery:{jobs:["build","lint"]}});
  const stricter=open({projectBinding:undefined,acceptedPolicy:{policyHash:confirmed.policyHash}});
  await call(stricter,{action:"policy",expectedVersion:confirmed.projectVersion});
  const conflict=await stricter.read({action:"status",id});
  assert.equal(conflict.status,"BLOCKED");
  const revise={action:"revise",id,expected:conflict.stamp,graph:{settings:{delivery:{...delivery,jobs:["build","lint"]}}}};
  const correction=await stricter.preview(revise);
  blocked(correction,"delivery.jobs");
  await call(stricter,{...revise,operationId:correction.operationId,ciConfirmation:correction.ci.digest});
  const corrected=ready(await stricter.read({action:"status",id}));
  assert.equal(corrected.stamp.revision,conflict.stamp.revision+1);
  assert.deepEqual(corrected.effective.settings.delivery.jobs,["build","lint"]);
});

test("03. Новые требования не отрезают путь к архиву отменённого плана",async t=>{
  const {request,id,open}=await catalog(t);
  const api=open({archiveFacts:{required:false}});
  const delivery={strategy:"stage",provider:"gitlab",target:"main",jobs:["build"]};
  const attach={...request,graph:{...request.graph,settings:{delivery}}};
  const {operationId,ci}=await api.preview(attach);
  const {stamp}=await call(api,{...attach,operationId,ciConfirmation:ci.digest});
  const cancelled=await call(api,{action:"cancel",id,expected:stamp,reason:"Отмена"});
  const {policy:{policyHash,version}}=ready(await api.read({action:"settings"}));
  const proposed=open({acceptedPolicy:{policyHash},policy:{constraints:{delivery:{jobs:["lint"]}}}});
  const result=await proposed.preview({action:"policy",expectedVersion:version});
  assert.equal(result.reasons[0].code,"CANCELLATION_ARCHIVE_REQUIRED");
  await call(api,{action:"archive",id,expected:cancelled.stamp});
});

test("16. Смена политики и чтение отклоняют ошибочное правило клиента до записи в реестр",async t=>{
  const {request,api,open}=await catalog(t);
  await call(api,request);
  const {policy}=ready(await api.read({action:"settings"}));
  const invalid=open({acceptedPolicy:{policyHash:policy.policyHash},
    policy:{constraints:{execution:{byDeliveryStrategy:{stage:{}}}}}});
  for(const result of [await invalid.preview({action:"policy",expectedVersion:policy.version}),
    await invalid.read({action:"settings"})]){
    assert.equal(result.status,"BLOCKED");
    assert.equal(result.reasons[0].code,"INVALID_SETTINGS");
    assert.match(result.reasons[0].message,/client.constraints.execution.byDeliveryStrategy.stage/);
  }
  assert.deepEqual(ready(await api.read({action:"settings"})).policy,policy);
});

test("16. При подключении реестра сохраняется диагностика устаревших правил",async t=>{
  const {setupRegistry}=await installedModule("application/core");
  const {root,options}=await catalog(t);
  const policy={constraints:{review:{rules:[]}}};
  for(const mode of ["init","bind"]) blocked(setupRegistry(root,mode,{...options,policy}),"policy.constraints.review.rules");
});
