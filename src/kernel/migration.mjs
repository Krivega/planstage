import {CoreRefusal} from "./refusal.mjs";
import {failure} from "./hash.mjs";

// Проверяем только известные пути. allowed у измерения размера, authorized
// у доказательства и permissions у модуля имеют другой смысл.
const present=(value,key)=>value!=null && Reflect.has(Object(value),key);
export const obsolete=(path,access=false)=>failure(access?"CORE_ACCESS_MIGRATION_REQUIRED":"CORE_POLICY_MIGRATION_REQUIRED","BLOCKED",path);

export function migration(input) {
  for(const path of ["authorize","publication.authorize","actor.actions","actor.authorized",
    "policy.coordination.permissions","coordination.permissions","coordination.authorize",
    "facts.permissions","facts.allowed","workFacts.allowed","facts.workFacts.allowed"]) {
    const keys=path.split("."),key=keys.pop();
    const parent=keys.reduce((obj,name)=>obj?.[name],input);
    if(!present(parent,key)) continue;
    const ids=key==="allowed"?Object.keys(parent[key]??{}):[];
    const unit=ids.find(id=>parent[key][id]===false)??ids[0];
    return obsolete(unit?path+"."+unit:path,true);
  }
  for(const [name,value] of [["plan",input?.plan],["facts",input?.facts],["workFacts",input?.workFacts]])
    if(present(value,"beginReviews")) return obsolete(name+".beginReviews");
  if(present(input,"beginReviews")) return obsolete("beginReviews");
  for(const key of ["publish","stop"]) if(present(input?.publication,key)) return obsolete("publication."+key);
  for(const [name,value] of [["facts",input?.facts],["revisionFacts",input?.revisionFacts],
    ["outcomeFacts",input?.outcomeFacts]]) {
    for(const key of ["acceptances","approvals","reviews"]) if(present(value,key)) return obsolete(name+"."+key);
  }
  // Прежний policy.delivery нельзя принять за ограничения policy.constraints.delivery.
  const policy=policyMigration(input?.policy,"policy",false,false)??policyMigration(input?.policy?.constraints,"policy.constraints");
  if(policy) return policy;
  if(present(input?.policy,"review")) return obsolete("policy.review");
  for(const [name,rows] of [["evidence",input?.evidence],["facts.evidence",input?.facts?.evidence]]) {
    if(!Array.isArray(rows)) continue;
    const i=rows.findIndex(row=>["review","acceptance","approval"].includes(row?.kind));
    if(i>=0) return obsolete(name+"["+i+"].kind");
  }
}

export function policyMigration(settings,path="settings",saved=false,allowCI=true) {
  if(!settings) return;
  for(const field of ["actions","quorum","approvals"]) if(present(settings,field)) return obsolete(path+"."+field);
  for(const name of ["acceptance","review"]) {
    if(!present(settings,name)) continue;
    const rule=settings[name];
    // В beta.2 эти две нейтральные записи создавались автоматически.
    if(saved && rule?.mode===(name==="review"?"full":"none") && Object.keys(rule).length===1) continue;
    if(Array.isArray(rule?.rules)) {
      const index=rule.rules.findIndex(r=>present(r,"actions"));
      if(index>=0) return obsolete(path+"."+name+".rules["+index+"].actions");
    }
    const keys=["actions","quorum","approvals","groups","rules"];
    const key=keys.concat(name==="review"?["mode","minimum","sources","source"]:["plan","mode"]).find(k=>present(rule,k));
    if(name==="review" && !key) {
      if(saved && (!rule || typeof rule!=="object" || Array.isArray(rule) ||
        Object.keys(rule).some(k=>k!=="plan"&&k!=="implementation"))) return obsolete(path+".review");
      for(const kind of ["plan","implementation"]) {
        const part=rule?.[kind];
        if(present(part,"actions")) return obsolete(path+".review."+kind+".actions");
        if(["source","sources","quorum","groups","rules","approvals","subject","type","requireMerge"].some(k=>present(part,k)))
          return obsolete(path+".review."+kind);
      }
      continue;
    }
    return obsolete(path+"."+name+(key?"."+key:""));
  }
  for(const key of allowCI?["exactHead"]:["exactHead","jobs","workflow"])
    if(present(settings.delivery,key)) return obsolete(path+".delivery."+key);
  if(settings.complete?.require?.includes?.("review")) return obsolete(path+".complete.require");
}

export function checkMigration(result) {
  if(result) {
    const {code,message}=result.reasons[0];
    throw Object.assign(new CoreRefusal(result,message),{code});
  }
}

export function savedMigration(choice) {
  const {effective,scope}=choice??{};
  const settings=policyMigration(choice?.graph?.settings,"saved.settings",true)??
    policyMigration(effective?.graph?.settings,"saved.graph.settings",true)??
    policyMigration(effective?.settings,"saved.settings",true);
  if(settings) return settings;
  if(scope?.groups?.length || scope?.admission?.votes?.length) return obsolete("saved.scope.groups");
  const rules=effective?.obligations;
  if(rules?.acceptance?.length) return obsolete("saved.obligations.acceptance");
  if(rules?.complete?.includes("review")) return obsolete("saved.obligations.complete");
  for(const [i,{review}] of (rules?.review??[]).entries()){
    const issue=policyMigration({review},"saved.obligations.review["+i+"]",true);
    if(issue) return issue;
  }
}

// Только после явного выбора перехода. Остальные настройки сохраняем,
// включая ограничения размера, зависимости, цели и обязательные проверки.
export function replacementBase(graph) {
  const {review,acceptance,delivery,complete,...rest}=graph.settings;
  if(review && !policyMigration({review})) rest.review=review;
  const {exactHead,...route}=delivery;
  if(complete) rest.complete=complete.require?.includes("review")
    ? {...complete,require:complete.require.filter(key=>key!=="review")} : complete;
  return {...graph,settings:{...rest,delivery:route}};
}

// При повторе команда может вернуть ответ прямо из журнала, минуя
// activeWork. Сверяем действующую редакцию до обращения за эффектом.
export async function priorRules(state,expected) {
  const view=await state.inspect(expected);
  if(view.status!=="READY") return view;
  const event=view.value.events.findLast(e=>["activate","revise","prepare"].includes(e.type));
  if(!event?.snapshot) return;
  const saved=await state.snapshot(event.snapshot);
  return saved.status==="READY"?savedMigration(saved.value.choice):saved;
}
