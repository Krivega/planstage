import {localWait} from "./links.mjs";
import {requiredWork} from "./common.mjs";
import {withAncestors} from "./obligations.mjs";
import {dependencyMembers} from "./delivery.mjs";
import {headings,requirementsIn} from "../planning/specifications.mjs";

function checkUnits(plan,check) {
  const units=new Set(check.unit?[check.unit]:[]);
  for(const row of plan.graph.requirements??[]) if(row.checks?.includes(check.id))
    for(const id of row.units??[]) units.add(id);
  return units;
}

// Сравниваем и рамку документа. Изменение вводного текста, порядка
// или границ разделов нельзя приписать ближайшему известному заголовку.
function sections(plan,path,bytes) {
  if(!bytes) return;
  const text=Buffer.from(bytes).toString("utf8");
  if(!Buffer.from(text).equals(bytes)) return;
  const area=/^specs\/([^/]+)\/spec\.md$/.exec(path)?.[1];
  if(!area && path!=="verification.md") return;
  const blocks=new Map(),rest=[];
  let offset=0;
  const titles=headings(text).filter(h=>h.depth===2);
  for(const h of area?requirementsIn(text,{literal:true}):titles) {
    let subject;
    if(area) {
      const section=titles.find(row=>row.from<h.from && row.end>=h.end);
      const rows=plan.graph.requirements?.filter(r=>r.area===area && r.name===h.name);
      if(rows?.length!==1 || section?.title.toLowerCase()!==rows[0].operation.toLowerCase()+" requirements") return;
      subject="requirement:"+rows[0].id;
    } else {
      const [id,unit]=h.title.split("·").map(s=>s.trim());
      const check=plan.effective.obligations.checks.find(c=>c.id===id);
      if(!check) continue;
      const literal=text.slice(h.from,h.body).trim().replace(/^##\s+/,"").replace(/\s+#+$/,"");
      if(literal!==h.title) return;
      const owners=checkUnits(plan,check);
      if(!owners.size || unit!==undefined && !(check.unit?check.unit===unit:owners.has(unit))) return;
      subject="check:"+id;
    }
    if(blocks.has(subject)) return;
    blocks.set(subject,text.slice(h.from,h.end));
    rest.push(text.slice(offset,h.from),subject);
    offset=h.end;
  }
  rest.push(text.slice(offset));
  return {blocks,rest};
}

function otherLines(plan,path,bytes) {
  const lines=new Set(plan.tasks.filter(t=>t.sourcePath===path).map(t=>t.line));
  if(!lines.size || !bytes) return;
  return Buffer.from(bytes).toString("utf8").split("\n").filter((_,i)=>!lines.has(i+1)).join("\n");
}

// Снимок прежней редакции и кандидат могут отличаться от файлов в
// рабочем дереве. Оба адреса проверяем независимо до сравнения блоков.
export function materialSubjects(current,candidate,files,changed) {
  const subjects=new Set();
  for(const address of changed) {
    if(!address.startsWith("file:")) continue;
    const path=address.slice(5);
    const before=files?.before[path],after=files?.after[path];
    const lines=otherLines(current,path,before);
    if(lines!==undefined && lines===otherLines(candidate,path,after)) continue;
    const a=sections(current,path,before),b=sections(candidate,path,after);
    if(!a || !b || a.rest.length!==b.rest.length || a.rest.some((s,i)=>s!==b.rest[i])) return;
    for(const [id,block] of a.blocks) if(block!==b.blocks.get(id)) subjects.add(id);
  }
  return [...subjects];
}

export function reordered(current,candidate) {
  const different=(a,b)=>{
    const prior=new Set(a),next=new Set(b);
    const shared=a.filter(id=>next.has(id));
    return b.filter(id=>prior.has(id)).some((id,i)=>id!==shared[i]);
  };
  return different(current.graph.units.map(u=>u.id),candidate.graph.units.map(u=>u.id)) ||
    different(current.tasks.map(t=>t.unitId),candidate.tasks.map(t=>t.unitId));
}

const work=id=>/^(?:task|stage|group):/.test(id);

// Отдельно проходим от изменённых материалов к условиям работы.
// Двусторонние связи ревью между задачами и этапом здесь неприменимы.
export function changedConditions(changed,edges) {
  const conditions=new Set(changed);
  for(const id of conditions) if(!work(id))
    for(const [from,to] of edges) if(from===id) conditions.add(to);
  return conditions;
}

// Из снимка восстанавливается состав требований. Состав внешнего
// контракта клиент мог передать только при подготовке редакции.
function waitMembers(plan,ref) {
  if(work(ref.kind+":")) return [ref.id];
  if(ref.kind!=="requirement") return [];
  const matches=plan.graph.requirements?.filter(row=>row.id===ref.id);
  return matches?.length===1?matches[0].units??[]:[];
}

export function unknownImpact(plan,conditions) {
  const {preparation}=plan.graph;
  return plan.waits?.edges?.some(edge=>localWait(plan,edge) &&
      (!waitMembers(plan,edge.from).length || !waitMembers(plan,edge.to).length)) ||
    preparation?.decisions?.some(row=>conditions.has("decision:"+row.id) &&
      (!row.affects?.length || row.affects.some(ref=>["plan","document"].includes(ref.kind)))) ||
    preparation?.questions?.some(row=>conditions.has("question:"+row.id) && !row.units?.length) ||
    plan.effective.obligations.checks.some(c=>conditions.has("check:"+c.id) && !checkUnits(plan,c).size);
}

export function resultImpact(current,candidate,scope,history) {
  const plans=[current,candidate];
  const all=!scope.changed || scope.reasons.some(r=>["ACTIVATION","DRAFT","COMMON_TERMS","WORKSPACE_LINKS","IMPACT_UNKNOWN"].includes(r));
  const affected=changedConditions(scope.changed,[...scope.before??[],...scope.after??[]]);
  const direct=new Set(history.flatMap(row=>[row.from,row.to]));
  const units=new Set(),checks=new Set(),delivery=new Set();
  const parents=new Map(),children=new Map(),consumers=new Map();
  function add(map,from,to) {
    if(!map.has(from)) map.set(from,new Set());
    map.get(from).add(to);
  }
  for(const plan of plans) {
    const required=withAncestors(plan.graph,requiredWork(plan.graph).required.map(u=>u.id));
    for(const u of plan.graph.units) {
      if(all || affected.has(u.kind+":"+u.id)) direct.add(u.id);
      if(u.parent) {
        if(required.has(u.id)) add(parents,u.id,u.parent);
        add(children,u.parent,u.id);
      }
      for(const dep of u.dependsOn??[]) add(consumers,dep.id??dep,u.id);
    }
    for(const edge of plan.waits?.edges??[]) {
      const {from,to,condition}=edge;
      if(!localWait(plan,edge)) continue;
      const suppliers=new Set(waitMembers(plan,to));
      // Поставка подтверждает всю часть, в том числе соседние этапы группы.
      if(condition==="delivered")
        for(const id of dependencyMembers(plan,edge)) suppliers.add(id);
      for(const consumer of waitMembers(plan,from))
        for(const supplier of suppliers) add(consumers,supplier,consumer);
    }
    for(const c of plan.effective.obligations.checks) if(affected.has("check:"+c.id))
      for(const id of checkUnits(plan,c)) direct.add(id);
  }
  // Новый критерий этапа меняет условия его задач. Изменение задачи
  // затрагивает итог этапа и потребителей итога, но не соседние задачи.
  for(const id of direct) {
    for(const child of children.get(id)??[]) direct.add(child);
    const results=new Set([id]);
    for(const unit of results) {
      if(units.has(unit)) continue;
      units.add(unit);
      for(const parent of parents.get(unit)??[]) results.add(parent);
      for(const consumer of consumers.get(unit)??[]) direct.add(consumer);
    }
  }
  for(const plan of plans) {
    for(const c of plan.effective.obligations.checks) {
      const owners=checkUnits(plan,c);
      if(all || !owners.size || affected.has("check:"+c.id) || [...owners].some(id=>units.has(id))) checks.add(c.id);
    }
    for(const part of plan.parts??[]) if([...part.units??[],...part.results].some(id=>units.has(id))) delivery.add(part.id);
  }
  return {units:[...units],checks:[...checks],delivery:[...delivery],reviews:scope.subjects};
}
