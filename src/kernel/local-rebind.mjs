import {randomUUID} from "node:crypto";
import {mkdirSync,readdirSync,renameSync,unlinkSync} from "node:fs";
import {isDeepStrictEqual as same} from "node:util";
import {safe,stat} from "../config/roots.mjs";
import {durable,syncDirectory} from "../storage/git-files.mjs";
import {read} from "../storage/transactions.mjs";
import {digest,failure,sha256} from "./hash.mjs";
import {withRebindArea} from "./store.mjs";

const hash=value=>typeof value==="string" && /^[a-f0-9]{64}$/.test(value);

function owned(path,mode) {
  const info=stat(path);
  if(!info || process.getuid && (info.uid!==process.getuid() || mode && (info.mode&0o777)!==mode))
    throw Error("SOURCE_UNCONFIRMED");
  return info;
}

export function contents(base,name,privateCopy=false) {
  const info=owned(safe(base,name),privateCopy?0o600:undefined);
  if(!info.isFile() || info.nlink!==1) throw Error("SOURCE_UNCONFIRMED");
  const raw=read(base,name);
  if(!raw) throw Error("STATE_UNAVAILABLE");
  return raw;
}

// В закрытом каталоге сохраняем ровно исходные байты, включая пробелы JSON.
// Неполная временная копия после сбоя никогда не считается готовой.
export function original(backup) {
  if(!owned(backup,0o700).isDirectory() || readdirSync(backup).length!==3) throw Error("BACKUP_CONFLICT");
  return {registered:contents(backup,"registered",true),clock:contents(backup,"clock",true),
    "project.json":contents(backup,"project.json",true)};
}

export function preserve(directory,backup,files,guard) {
  if(stat(backup)) {syncDirectory(directory);return;}
  const temp=safe(directory,".backup-"+randomUUID());
  mkdirSync(temp,{mode:0o700});
  for(const [name,raw] of Object.entries(files)) durable(safe(temp,name),raw);
  syncDirectory(temp);
  guard();
  if(stat(backup)) throw Error("BACKUP_CONFLICT");
  renameSync(temp,backup);
  syncDirectory(directory);
}

export function publish(base,name,text,guard) {
  const filename=".rebind-"+randomUUID(),temp=safe(base,filename);
  durable(temp,text);
  try {
    guard();
    if(contents(base,filename,true)!==text) throw Error("STATE_UNAVAILABLE");
    renameSync(temp,safe(base,name));
    syncDirectory(base);
  } finally {if(stat(temp)) unlinkSync(temp);}
}

function rebind(root,scope,request,inspect,{base,name,identity},guard) {
  const {project,store,coordination,policyHash,session}=scope;
  const binding={project,store,storeId:scope.storeId,coordination,policyHash};
  const directory=safe(base,name),anchor=name+".registered";
  const current=()=>({registered:contents(base,anchor),clock:contents(base,name+"/clock"),
    "project.json":contents(base,name+"/project.json")});
  const apply=request.mode==="apply";
  const live=current();
  const done=live.registered===identity;
  const pending=/^rebind:([a-f0-9]{64}):([a-f0-9]{64})$/.exec(live.registered);
  if(done && !apply) return failure("REBIND_NOT_REQUIRED");
  if(!hash(live.registered) && !pending) return failure("RECOVERY_REQUIRED","UNKNOWN");
  const target=id=>safe(base,name+"/rebind-"+id);
  if(done && !stat(target(request.digest))) return failure("REBIND_NOT_REQUIRED");
  const prior=pending?.[1]??(done?request.digest:null);
  const old=prior?original(target(prior)):{...live};
  const {registered:previousIdentity,clock,"project.json":journal}=old;
  const {time:previousTime,checksum}=JSON.parse(clock);
  if(!hash(previousIdentity) || previousIdentity===identity || !Number.isSafeInteger(previousTime) || previousTime<0 ||
    checksum!==digest([previousIdentity,previousTime])) return failure("CLOCK_UNCONFIRMED","UNKNOWN");
  const now=Date.now();
  if(!Number.isSafeInteger(now) || now<previousTime) return failure("CLOCK_ROLLBACK","UNKNOWN");
  const envelope=JSON.parse(journal);
  if(!envelope?.state || envelope.checksum!==digest(envelope.state)) return failure("JOURNAL_CORRUPT","UNKNOWN");
  const history=inspect(envelope,binding,now);
  if(history.status!=="READY") return history;
  const {version,observed,plans}=history.value;
  if(!Number.isSafeInteger(observed) || observed<0 || observed>previousTime) return failure("CLOCK_UNCONFIRMED","UNKNOWN");
  // Не позволяем откату часов воскресить истёкший резерв до первого чтения.
  let time=previousTime;
  for(const {expiresAt} of envelope.state.registry?.entries??[]) {
    if(!Number.isSafeInteger(expiresAt) || expiresAt>now) return failure("CLOCK_UNCONFIRMED","UNKNOWN");
    time=Math.max(time,expiresAt);
  }
  const journalHash=sha256(journal);
  // Сеанс может истечь между заменами файлов. По намерению и копии
  // сверяем неизменные входы, для нового сеанса нужен новый просмотр.
  const snapshot=digest({root,binding,projectHash:scope.projectHash,storeHash:scope.storeHash,identity,previousIdentity,
    journalHash,clockHash:sha256(clock),time});
  const intent=key=>"rebind:"+key+":"+digest({key,snapshot});
  if(pending && live.registered!==intent(prior)) return failure("RECOVERY_REQUIRED","UNKNOWN");
  const id=digest({snapshot,session});
  if(apply && request.digest!==id) return failure("STALE_PREVIEW");
  const backup=target(id);
  const result={status:"READY",value:{digest:id,version,plans,backup,previousIdentity,identity,journalHash,time}};
  const next=JSON.stringify({time,checksum:digest([identity,time])});
  if(live["project.json"]!==journal || live.clock!==next && (done || live.clock!==clock))
    return failure("STATE_UNAVAILABLE","UNKNOWN");

  function verify() {
    if(scope.verify()!==true) throw Error("STALE_PREVIEW");
    guard();
    const instant=Date.now();
    if(!Number.isSafeInteger(instant) || instant<now || !same(current(),live)) throw Error("STALE_PREVIEW");
    if(prior && prior!==id && !same(original(target(prior)),old)) throw Error("BACKUP_CONFLICT");
  }
  function check() {
    verify();
    if(!same(original(target(id)),old)) throw Error("BACKUP_CONFLICT");
  }
  if(prior===id || stat(backup)) check();
  else verify();
  if(!apply) return result;
  // Прежний процесс мог прерваться сразу после rename, до fsync каталога.
  if(done || pending) {
    syncDirectory(base);
    syncDirectory(directory);
  }
  if(done) return result;
  if(prior!==id) {
    preserve(directory,backup,old,verify);
    // Намерение атомарно заменяет старую метку. Обычный клиент не откроет
    // незавершённый журнал даже если общий каталог Git снова переместят.
    publish(base,anchor,intent(id),check);
    live.registered=intent(id);
  }
  if(live.clock!==next) {
    publish(directory,"clock",next,check);
    live.clock=next;
  }
  publish(base,anchor,identity,check);
  live.registered=identity;
  check();
  return result;
}

export function localRebind(root,scope,request,inspect) {
  try {
    const apply=request?.mode==="apply";
    if(!apply && request?.mode!=="preview") return failure("INVALID_REQUEST");
    if(apply && (request.confirm!==true || !hash(request.digest))) return failure("CONFIRMATION_REQUIRED");
    if(scope.coordination?.registry==="shared" || scope.shared || scope.source!==undefined) return failure("LOCAL_REQUIRED");
    if(typeof scope.session!=="string" || !scope.session.trim()) return failure("SESSION_REQUIRED");
    return withRebindArea(root,scope,apply,(area,guard)=>rebind(root,scope,request,inspect,area,guard));
  } catch {
    return failure("STATE_UNAVAILABLE","UNKNOWN");
  }
}
