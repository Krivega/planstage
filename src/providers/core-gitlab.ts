import {branch} from "../core/strategy.js";
import type {CoreOperationResult,DeliveryObservation,Stamp} from "../kernel/types.js";

export interface DeliveryObservationRequest {
  role:"plan"|"delivery"; stamp:Stamp; policyDigest:string;
  provider:string; server?:string; target:string; basis:string; part:string;
  units:string[]; results:string[]; from?:string; position?:number; materials?:string;
  now:string; jobs?:string[]; workflow?:{requireSuccessfulCI:boolean};
}

type Observed = {observation:DeliveryObservation; head:string};
export type DeliveryObservationReader =
  (request:DeliveryObservationRequest)=>Promise<CoreOperationResult<Observed> & {integrated?:Observed}>;

type Read<T> = T | undefined | Promise<T | undefined>;
interface Project {server:string; project:string}
interface Revision extends Project {input:string}
export type GitLabLink = Omit<DeliveryObservationRequest,"now"|"jobs"|"workflow"|"stamp"> & {
  stamp:Omit<Stamp,"stateVersion">; iid:number; source:string; input:string;
};
export interface GitLabMerge extends Revision {
  iid:number; source:string; target:string; state:string; complete:boolean;
  output?:string; head?:string; method?:"merge"|"fast-forward"|"squash"|"rebase";
  author?:string; reachable?:boolean; preserved?:boolean; contentVerified?:boolean;
  revoked?:boolean; reverted?:boolean; replaced?:boolean; stale?:boolean; materials?:string;
}
export interface GitLabPipeline extends Revision {
  id:number; status:string; complete:boolean;
}
export interface GitLabJob extends Revision {
  id:number; pipeline:number; name:string; status:string; retried:boolean;
}
export interface GitLabJobPage {
  page:number; total:number; next:number|null; rows:GitLabJob[];
}

/** Клиент установки нормализует ответы своего GitLab. link читает доверенную
 * привязку части к разрешённому MR. merge удостоверяет автора, результат и
 * сохранность на head. pipeline выбирает актуальный запуск для исходного SHA.
 * Для jobs необходимы все попытки, total — число записей во всех страницах. */
export interface GitLabObservationTransport extends Project {
  /** null — достоверно нет поставки, undefined — проверить не удалось. */
  link(request:DeliveryObservationRequest):Read<GitLabLink|null>;
  merge(link:GitLabLink):Read<GitLabMerge>;
  pipeline?(link:GitLabLink):Read<GitLabPipeline>;
  jobs?(pipeline:GitLabPipeline,page:number):Read<GitLabJobPage>;
}

const text=(v:unknown):v is string=>typeof v==="string" && !!v.trim();
const positive=(v:number)=>Number.isSafeInteger(v) && v>0;
const sha=(v:unknown):v is string=>text(v) && /^(?:[\da-f]{40}|[\da-f]{64})$/.test(v);
const short=(name:string)=>name.replace(/^refs\/heads\//,"");

class Refusal extends Error {
  constructor(readonly status:"BLOCKED"|"UNKNOWN",code:string) {super(code);}
}
function known(value:unknown,code="GITLAB_INCOMPLETE"):asserts value {
  if(!value) throw new Refusal("UNKNOWN",code);
}
function requireMatch(value:unknown,code="GITLAB_MISMATCH"):asserts value {
  if(!value) throw new Refusal("BLOCKED",code);
}
function equal(actual:unknown,expected:unknown) {
  known(actual!=null || expected===undefined);
  requireMatch(actual===expected);
}
function sameMembers(actual:string[],expected:string[]) {
  known(Array.isArray(actual) && actual.every(text));
  requireMatch(JSON.stringify([...actual].sort())===JSON.stringify([...expected].sort()));
}
function sameBranch(actual:string,expected:string) {
  known(text(actual));
  requireMatch(branch(short(actual)) && short(actual)===short(expected));
}

function checkLink(request:DeliveryObservationRequest,link:GitLabLink) {
  known(positive(link.iid) && sha(link.input) && text(link.source) && text(link.target));
  requireMatch(branch(short(link.source)) && short(link.source)!==short(link.target));
  sameBranch(link.target,request.target);
  if(request.from) sameBranch(link.source,request.from);
  for(const key of ["role","provider","policyDigest","basis","part","from","position","materials"] as const)
    equal(link[key],request[key]);
  for(const key of ["project","store","id","generation","revision","policyRevision","intent"] as const)
    equal(link.stamp[key],request.stamp[key]);
  sameMembers(link.units,request.units);
  sameMembers(link.results,request.results);
}

function checkRevision(row:Revision,scope:Project,input:string) {
  equal(row.server,scope.server);
  equal(row.project,scope.project);
  equal(row.input,input);
}

function rejectFailure(status:string) {
  if(["failed","canceled","cancelled","skipped","revoked"].includes(status))
    throw new Refusal("BLOCKED","CI_FAILED");
}
function success(status:string) {
  rejectFailure(status);
  known(status==="success","CI_PENDING");
  return true;
}

async function currentJobs(api:GitLabObservationTransport,pipeline:GitLabPipeline,names:string[]) {
  const attempts=new Map<number,GitLabJob>();
  let total:number|undefined;
  for(let page=1;;page++) {
    known(page<=100,"CI_INCOMPLETE");
    const result=structuredClone(await api.jobs?.(structuredClone(pipeline),page));
    known(result && result.page===page && Number.isSafeInteger(result.total) &&
      result.total>=0 && Array.isArray(result.rows),"CI_INCOMPLETE");
    total??=result.total;
    known(total===result.total,"CI_INCOMPLETE");
    for(const job of result.rows) {
      known(positive(job.id) && !attempts.has(job.id) && text(job.name) &&
        typeof job.retried==="boolean","CI_INCOMPLETE");
      checkRevision(job,pipeline,pipeline.input);
      equal(job.pipeline,pipeline.id);
      attempts.set(job.id,job);
    }
    if(result.next===null) {
      known(attempts.size===total,"CI_INCOMPLETE");
      break;
    }
    known(result.rows.length && result.next===page+1 && attempts.size<total,"CI_INCOMPLETE");
  }
  const rows=[...attempts.values()];
  const jobs:GitLabJob[]=[];
  let missing=false,ambiguous=false;
  for(const name of new Set(names)) {
    const history=rows.filter(job=>job.name===name);
    const current=history.filter(job=>!job.retried);
    if(!history.length) missing=true;
    else if(current.length!==1 || history.some(job=>job.id>current[0]!.id)) ambiguous=true;
    else jobs.push(current[0]!);
  }
  // Доказанный провал имеет приоритет над неопределённостью другого задания.
  for(const job of jobs) rejectFailure(job.status);
  requireMatch(!missing,"JOB_REQUIRED");
  known(!ambiguous,"CI_AMBIGUOUS");
  return jobs.map(({name,input,status})=>({name,revision:input,passed:success(status)}));
}

async function readCI(api:GitLabObservationTransport,scope:Project,link:GitLabLink,request:DeliveryObservationRequest) {
  const jobs=request.jobs??[], workflow=request.workflow?.requireSuccessfulCI;
  if(!jobs.length && !workflow) return {};
  const run=structuredClone(await api.pipeline?.(structuredClone(link)));
  known(run && positive(run.id),"CI_INCOMPLETE");
  checkRevision(run,scope,link.input);
  known(run.complete===true,"CI_INCOMPLETE");
  if(workflow) rejectFailure(run.status);
  const attempts=jobs.length?await currentJobs(api,run,jobs):undefined;
  return {
    ...(workflow && {pipeline:{revision:run.input,passed:success(run.status),complete:true}}),
    ...(attempts && {jobsComplete:true,jobs:attempts})
  };
}

/** Наблюдение слияния не требует одобрений и не выполняет запись. */
export function createGitLabObservations(api:GitLabObservationTransport):DeliveryObservationReader {
  const {server,project}=api;
  return async input=>{
    let integrated:Observed|undefined;
    try {
      const request=structuredClone(input);
      const {provider,stamp,now,basis,part,target,from,position,units,results,materials}=request;
      known(text(server) && text(project) && text(basis) && text(request.policyDigest) &&
        text(part) && text(target) && Number.isFinite(Date.parse(now)));
      requireMatch(provider==="gitlab" || provider==="mr");
      requireMatch(project===stamp.project && (request.server===undefined || server===request.server));
      known(text(stamp.id) && text(stamp.store) && text(stamp.intent) &&
        Number.isSafeInteger(stamp.generation) && Number.isSafeInteger(stamp.policyRevision) &&
        Number.isSafeInteger(stamp.revision) && ["plan","delivery"].includes(request.role));
      if(request.role==="plan") known(text(materials));
      const link=structuredClone(await api.link(structuredClone(request)));
      requireMatch(link!==null,"DELIVERY_MISSING");
      known(link);
      if(link.server!==undefined) equal(link.server,server);
      checkLink(request,link);
      const mr=structuredClone(await api.merge(structuredClone(link)));
      known(mr);
      const scope={server,project};
      checkRevision(mr,scope,link.input);
      equal(mr.iid,link.iid);
      sameBranch(mr.source,link.source);
      sameBranch(mr.target,target);
      if(mr.state!=="merged") {
        // При пересмотре included этот отказ служит свидетельством того,
        // что прежняя редакция ещё не опубликована.
        known((mr.state==="opened" || mr.state==="closed") && mr.complete===true &&
          mr.revoked===false && !mr.replaced && !mr.reverted && !mr.stale &&
          mr.output==null && mr.reachable!==true);
        throw new Refusal("BLOCKED","MR_NOT_MERGED");
      }
      requireMatch(!mr.reverted && !mr.replaced && !mr.stale && mr.revoked!==true,"DELIVERY_REVOKED");
      known(mr.complete===true && mr.revoked===false && sha(mr.head) && sha(mr.output) && text(mr.author));
      equal(mr.reachable,true);
      equal(mr.preserved,true);
      known(mr.method && ["merge","fast-forward","squash","rebase"].includes(mr.method));
      if(mr.method==="fast-forward") equal(mr.output,link.input);
      if(mr.method==="squash" || mr.method==="rebase") equal(mr.contentVerified,true);
      if(materials!==undefined) equal(mr.materials,materials);
      const observation:DeliveryObservation={
        kind:"delivery",id:String(link.iid),source:"gitlab",sourceBranch:link.source,server,project,author:mr.author,
        basis,part,target,from,position,units,results,materials,input:link.input,output:mr.output,
        observedAt:now,complete:true,revoked:false,authorized:true,authorVerified:true,
        integrated:true,reachable:true,preserved:true,preservedAt:mr.head,
        method:mr.method,contentVerified:mr.contentVerified
      };
      integrated={observation,head:mr.head};
      const ci=await readCI(api,scope,link,request);
      return {status:"READY",value:{observation:{...observation,...ci},head:mr.head}};
    } catch(error) {
      const {status,message}=error instanceof Refusal?error:new Refusal("UNKNOWN","GITLAB_UNAVAILABLE");
      return {status,reasons:[{code:message,message}],...(integrated && {integrated})};
    }
  };
}
