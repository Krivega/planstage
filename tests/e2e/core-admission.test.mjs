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
