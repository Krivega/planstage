import {executableUnits} from "../document.mjs";
import {digest,failure} from "../hash.mjs";
import {descendants,requiredWork} from "./common.mjs";
import {withAncestors} from "./obligations.mjs";

const text=value=>typeof value==="string" && value.trim()!=="" && value===value.trim();
const ready={status:"READY",reasons:[]};

// Источник принадлежит приложению. Из запроса пользователя принимаем
// только предмет работы. Сеанс, имя и флаг independent не доказывают авторство.
export function checkReport(source,target,known,saved) {
  function reject(code,status="BLOCKED") {
    return {...failure(code,status,target.subject),target};
  }
  if(typeof source!=="function") return reject("REVIEW_SOURCE_MISSING","UNKNOWN");
  let report;
  try { report=structuredClone(source({...target})); }
  catch { return reject("REVIEW_UNAVAILABLE","UNKNOWN"); }
  if(!report) return reject("REVIEW_MISSING","UNKNOWN");
  if(report.verified===false) return reject("REVIEW_UNVERIFIED");
  if(report.verified!==true) return reject("REVIEW_ORIGIN_UNKNOWN","UNKNOWN");
  if(Object.keys(target).some(key=>report[key]!==target[key])) return reject("REVIEW_STALE");
  if(report.revoked===true) return reject("REVIEW_REVOKED");
  if(report.revoked!==false) return reject("REVIEW_REVOCATION_UNKNOWN","UNKNOWN");
  const {reviewer,authors,remarks}=report;
  if(!["agent","chat"].includes(reviewer?.kind) || !text(reviewer.id))
    return reject("REVIEW_ORIGIN_UNKNOWN","UNKNOWN");
  if([known?.authors,saved?.authors,authors].some(list=>Array.isArray(list) && list.includes(reviewer.id)))
    return reject("REVIEW_SELF");
  if(report.authorsComplete!==true || !Array.isArray(authors) || !authors.length || !authors.every(text))
    return reject("REVIEW_AUTHORS_UNKNOWN","UNKNOWN");
  for(const proof of [known,saved]) {
    if(proof?.authorsComplete===true && (!Array.isArray(proof.authors) ||
      [...proof.authors,...authors].some(id=>!authors.includes(id)||!proof.authors.includes(id))))
      return reject("REVIEW_AUTHORS_UNKNOWN","UNKNOWN");
  }
  if(!Array.isArray(remarks) || remarks.some(r=>typeof r?.required!=="boolean"))
    return reject("REVIEW_REMARKS_UNKNOWN","UNKNOWN");
  if(remarks.some(r=>r.required && r.resolved!==true)) return reject("REVIEW_OPEN");
  return {...ready,target};
}

export function implementationReview(plan,id,source) {
  const {effective,stamp,results}=plan;
  const rule=effective.settings?.review?.implementation;
  if(!rule?.required) return ready;
  const {scope}=rule;
  if((scope==="plan")!==(id===undefined)) return ready;
  const {graph}=effective;
  const row=graph.units.find(u=>u.id===id);
  const layout=executableUnits(graph);
  if(layout.status!=="READY") return layout;
  const composite=id!==undefined && !layout.value.executable.has(id);
  if(scope==="unit" && composite || scope==="stage" && row?.kind==="task" && row.parent) return ready;
  // Обязательная задача может зависеть от необязательной. Включаем
  // все уже полученные результаты, не требуя выполнения остальных.
  const leaves=scope==="unit"?[row]:descendants(graph,id).filter(unit=>
    layout.value.executable.has(unit.id) &&
    (unit.id===id || unit.required!==false || Object.hasOwn(results??{},unit.id)));
  if(!leaves.length) return ready;
  const members=new Set();
  for(const leaf of leaves) {
    for(let unit=leaf;unit;unit=graph.units.find(u=>u.id===unit.parent)) {
      members.add(unit.id);
      if(unit.id===id) break;
    }
  }
  const subject=id??"plan";
  if(leaves.some(u=>!text(results?.[u.id]))) return failure("REVIEW_RESULT_UNKNOWN","UNKNOWN",subject);
  const {project,store,generation,revision}=stamp;
  const inputs=digest({intent:stamp.intent,units:graph.units.filter(u=>members.has(u.id)),
    checks:effective.obligations.checks.filter(c=>!c.unit||members.has(c.unit))});
  const result=digest({members:leaves.map(u=>[u.id,results[u.id]]),
    ...(plan.reviewImpact && {impact:plan.reviewImpact}),
    ...(scope==="plan" && {result:plan.facts?.result??digest(results)})});
  const target={project,store,id:stamp.id,generation,revision,kind:"implementation",scope,subject,inputs,result};
  return checkReport(source,target,scope==="plan"?plan.facts:undefined);
}

export function closingReviews(plan,source,ids,prepared=true) {
  const {effective,planReview,stamp}=plan;
  const reviews=[];
  if(effective.settings.review?.plan?.required || planReview) {
    if(!planReview || planReview.kind!=="plan" || planReview.scope!=="plan" || planReview.subject!=="plan" ||
      !["project","store","id","generation","revision"].every(k=>planReview[k]===stamp[k]) ||
      planReview.result!==stamp.intent || planReview.inputs!==plan.intentTarget || !/^[a-f0-9]{64}$/.test(planReview.inputs))
      return failure("REVIEW_PLAN_UNKNOWN","UNKNOWN");
    reviews.push(checkReport(source,planReview,plan.intentFacts,plan.planAuthors));
  }
  const rule=effective.settings?.review?.implementation;
  if(rule?.required && (rule.scope!=="plan" || prepared)) {
    if(rule.scope==="plan") reviews.push(implementationReview(plan,undefined,source));
    else for(const id of ids) reviews.push(implementationReview(plan,id,source));
  }
  const refused=reviews.find(r=>r.status==="BLOCKED")??reviews.find(r=>r.status==="UNKNOWN");
  return refused??{...ready,targets:reviews.map(r=>r.target).filter(Boolean)};
}

// Не меняем журнал и отметки. Недействительное доказательство снимает
// применимость результата у предков и всех потребителей done и delivered.
export function reviewBlocks(plan,pending,dependencies=new Map()) {
  const blocked=new Map();
  const rule=plan.effective.settings.review?.implementation;
  if((!rule?.required || rule.scope==="plan") && !dependencies.size) return blocked;
  const byId=new Map(plan.units.map(u=>[u.id,u]));
  // Необязательный промежуточный этап может содержать обязательный
  // результат. Необязательный лист по-прежнему не блокирует родителя.
  const required=withAncestors(plan,requiredWork(plan).required.map(row=>row.id));
  function add(row,decision) {
    for(let item=row;item&&!blocked.has(item.id);item=byId.get(item.parent)) {
      blocked.set(item.id,decision);
      if(item.required===false && !required.has(item.id)) break;
    }
  }
  for(const [id,decision] of dependencies) add(byId.get(id),decision);
  for(const {id,reasons} of pending) {
    const reason=reasons.find(r=>r.code.startsWith("REVIEW_"))??reasons[0];
    if(reason) add(byId.get(id),{status:reason.status??"UNKNOWN",reasons:[reason]});
  }
  for(const id of plan.stale??[]) add(byId.get(id),failure("PROGRESS_UNKNOWN","UNKNOWN",id));
  for(const [id,decision] of blocked) {
    for(const row of plan.units) {
      for(let item=row;item;item=byId.get(item.parent)) {
        if(item.dependsOn?.some(dep=>(dep.id??dep)===id)) {
          add(row,decision);
          break;
        }
      }
    }
  }
  return blocked;
}
