import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {catalog,ready,call} from "../helpers/core-public.mjs";

const hash=value=>createHash("sha256").update(value).digest("hex");
const now="2026-12-17T10:00:00Z",observedAt="2026-12-17T09:00:00Z";
const current={authorized:true,revoked:false,complete:true,observedAt};
const subject={kind:"plan",id:"add-catalog"};
const status=(reply,want)=>assert.equal(reply.status,want,JSON.stringify(reply.reasons));
const stage=id=>({id,kind:"stage",criterion:"Works",paths:["src/"+id]});

// Проверяем публичные вычисления тем же форматом входа, что и у
// прикладного клиента. Не опираемся на приватное состояние PlanStage.
function fixture(pkg,settings={},units=[stage("A"),stage("B")]) {
  const {corePlanning,coreDecision}=pkg;
  const effective=ready(corePlanning.resolveSettings({version:4,project:"store"},undefined,{settings,units})).value;
  const stamp={project:"store",store:"main",id:subject.id,generation:1,policyRevision:1,revision:1,
    stateVersion:4,intent:hash(JSON.stringify(effective.graph))};
  const facts={authors:["alice"],authorsComplete:true,reviewsComplete:true,acceptancesComplete:true,
    result:hash("result"),criteria:Object.fromEntries(units.map(u=>[u.id,true])),
    targetHeads:{main:"a".repeat(40),stable:"b".repeat(40)}};
  const plan={stamp,effective,now,status:"active",facts,
    progress:Object.fromEntries(units.map(u=>[u.id,"done"])),results:Object.fromEntries(units.map(u=>[u.id,hash(u.id)]))};
  const target=coreDecision.outcomeTarget(plan,subject);
  const vote={...current,kind:"acceptance",type:"acceptance",decision:"approved",principal:"bob",
    source:"user",id:"bob",subject,target};
  const decide=(evidence,action="complete")=>coreDecision.evaluateOutcome(plan,evidence,action);
  return {plan,vote,target,decide};
}

test("R15 C10 C19. GitHub и GitLab проверяют обе цели, исходный коммит и фактическую поставку",async t=>{
  const {pkg}=await catalog(t);
  const {deliveryParts,bindParts}=pkg.coreDecision;
  for(const provider of ["gitlab","github"]) {
    const delivery={strategy:"stage",target:"main",targets:[{id:"stable",required:true}],provider,server:"forge.example",
      };
    const {plan,decide}=fixture(pkg,{delivery});
    const parts=bindParts(plan,ready(deliveryParts(plan.effective.graph)).value);
    const rows=parts.flatMap(p=>p.targets.map(target=>{
      const output=plan.facts.targetHeads[target];
      const id=p.id+"-"+target;
      return {...current,kind:"delivery",id,part:p.id,position:p.position,from:p.from,units:p.units,results:p.results,
        basis:p.basis,author:"alice",authorVerified:true,input:hash(id).slice(0,40),output,integrated:true,reachable:true,
        preserved:true,source:provider,server:delivery.server,target,jobsComplete:true,jobs:[{name:"tests",revision:output,passed:true}]};
    }));
    assert.equal(rows.length,4);
    const [first,...others]=rows;

    const approved=ready(decide(rows,"complete"));
    assert.deepEqual(approved.basis.deliveries.map(r=>r.id),rows.map(r=>r.id));
    assert.deepEqual(ready(decide(rows.toReversed(),"complete")).basis,approved.basis);
    const other=rows.find(row=>row.part!==first.part&&row.target===first.target);
    for(const [name,patch,want="BLOCKED"] of [
      ["другая ветка",{target:"topic"},"UNKNOWN"],["другой сервер",{server:"wrong"}],
      ["та же заявка",{id:other.id}],["тот же коммит",{input:other.input}],
      ["не подтверждён автор",{authorVerified:false}],["нет автора",{author:undefined},"UNKNOWN"],
      ["нет исходного коммита",{input:""},"UNKNOWN"],["отмена",{reverted:true}],["отзыв",{revoked:true}],
      ["подмена",{replaced:true}],["не выполнено слияние",{integrated:false}],["нет в ветке",{reachable:false}],
      ["изменение утрачено",{preserved:false}],["неверный результат",{results:[]}],["чужой этап",{units:[]}],
      ["чужое основание",{basis:hash("another")}],["устаревшая вершина",{output:first.input}],
      ["просрочено",{expiresAt:now},"UNKNOWN"],["нет доступа",{unavailable:true},"UNKNOWN"],
      ["неполный ответ",{complete:false},"UNKNOWN"],["недостоверное время",{observedAt:"bad"},"UNKNOWN"],
    ]) await t.test(provider+" · "+name,()=>{
      for(const action of ["complete"]) status(decide([{...first,...patch},...others],action),want);
    });
    status(decide([first,first,...others]),"UNKNOWN");
    status(decide(rows.filter(row=>row.target==="main")),"UNKNOWN");
    status(decide([{...first,reverted:true},...others.slice(1)]),"BLOCKED");
  }
});

test("C04 C10 C19. Условия выпуска и развёртывания относятся к одному результату и действуют до закрытия",async t=>{
  const {pkg}=await catalog(t);
  for(const action of ["complete"]) {
    const {plan,decide,target}=fixture(pkg,{complete:{require:["release","deployment"]}});
    const release={...current,target,id:"v3",kind:"release",passed:true,version:"3",source:"external"};
    const deployment={...release,kind:"deployment",id:"prod-3",environment:"production"};
    const admitted=ready(decide([release,deployment],action));
    assert.deepEqual(admitted.basis.controls.map(r=>r.version),["3","3"]);
    assert.equal(admitted.basis.controls.find(c=>c.kind==="deployment").environment,"production");
    plan.receipt={basis:admitted.basis};
    status(decide([release],action),"UNKNOWN");
    status(decide([deployment],action),"UNKNOWN");
    status(decide([release,{...deployment,environment:undefined}],action),"UNKNOWN");
    status(decide([release,{...deployment,version:"2"}],action),"BLOCKED");
    for(const [item,other] of [[release,deployment],[deployment,release]]) {
      for(const [name,patch,want="UNKNOWN"] of [
        ["нет версии",{version:""}],["другой результат",{target:hash("older")}],["нет ID",{id:undefined}],
        ["отозвано",{revoked:true},"BLOCKED"],["право не подтверждено",{authorized:undefined}],
        ["запрет",{authorized:false},"BLOCKED"],["недоступно",{unavailable:true}],
        ["отменено",{reverted:true},"BLOCKED"],["заменено",{replaced:true},"BLOCKED"],
        ["устарело",{stale:true},"BLOCKED"],["запись неактивна",{superseded:true}],
        ["отказ",{passed:false},"BLOCKED"],["статус неизвестен",{passed:undefined}],
        ["неполное подтверждение",{complete:false}],["нет срока наблюдения",{observedAt:undefined}],
        ["будущая дата",{observedAt:"2026-12-18T10:00:00Z"}],["срок истёк",{expiresAt:now}],
        ["чужой источник",{source:"untrusted"},"BLOCKED"],["агент без отчёта",{source:"agent"}],
        ["нет журнала",{source:"artifact",checksum:hash("source")}]
      ]) await t.test([action,item.kind,name].join(" · "),()=>{
        const decision=decide([other,{...item,...patch}],action);
        status(decision,want);
        assert.equal(decision.basis,undefined);
      });
      const log="private build log";
      plan.facts.logs={[item.id]:log};
      const proof={...item,source:"artifact",checksum:hash(log)};
      const outcome=ready(decide([other,proof],action));
      assert.ok(!JSON.stringify(outcome).includes(log));
      plan.facts.logs[item.id]+="changed";
      status(decide([other,proof],action),"BLOCKED");
      delete plan.facts.logs;
    }
  }
});

test("B04 C08. Приёмка группы и родителя не заменяет критерии, листовую работу и независимое решение",async t=>{
  const {pkg}=await catalog(t);
  const group={kind:"group",id:"G",criterion:"Whole"};
  const units=[group,{...stage("A"),parent:"G"},{...stage("B"),parent:"G"},stage("C")];
  const {plan,decide,vote}=fixture(pkg,{},units);
  plan.subject={kind:"group",id:"G"};
  const groupVote={...vote,subject:plan.subject,target:pkg.coreDecision.outcomeTarget(plan,plan.subject)};
  for(const patch of [{kind:"task",id:"plan"},{kind:"stage",id:"G"},{kind:"plan",id:"G"},{kind:"group",id:"A"}])
    status(decide([{...groupVote,subject:patch}]),"BLOCKED");
  status(decide([groupVote]),"BLOCKED");
  assert.deepEqual(ready(decide([])).basis.results.sort(),["A","B","C","G"]);
  for(const id of ["A","B","C","G"]) for(const change of ["progress","criteria","stale","blocked"])
    await t.test(id+" · "+change,()=>{
      const snapshot=structuredClone(plan);
      if(change==="progress") snapshot.progress[id]="pending";
      else if(change==="criteria") snapshot.facts.criteria[id]=false;
      else snapshot.facts[change]=[id];
      const expected=change==="stale"?"UNKNOWN":"BLOCKED";
      status(pkg.coreDecision.evaluateOutcome(snapshot,[],"complete"),expected);
    });
});
