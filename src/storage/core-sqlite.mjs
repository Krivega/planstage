import {randomUUID} from "node:crypto";
import {closeSync,mkdirSync,openSync,readFileSync} from "node:fs";
import {dirname,join} from "node:path";
import {pathToFileURL} from "node:url";
import {stat} from "../config/roots.mjs";
import {checkRegistry} from "../kernel/decision/registry.mjs";
import {checkAuthority,policyProof} from "../kernel/policy.mjs";
import {migration} from "../kernel/migration.mjs";
import {configPath,parseProjectConfig,readBoundProject} from "../kernel/project.mjs";
import {read} from "./transactions.mjs";
import {digest,failure,sha256} from "../kernel/hash.mjs";
import {CoreRefusal,refusalOf} from "../kernel/refusal.mjs";
import {registerTransactionalSource} from "../kernel/source-binding.mjs";
import {installSources,sourceInstallation} from "../kernel/store.mjs";
import {syncDirectory} from "./git-files.mjs";
import {check,known,outside,privatePath,same,scope,separate,sqliteBinding} from "./core-sqlite-binding.mjs";
export {sqliteBinding};

const integer=n=>Number.isSafeInteger(n)&&n>=0;
const physical=file=>digest([privatePath(dirname(file),true),privatePath(file)]);
const roots=db=>db.prepare("SELECT root FROM workspaces").all().map(row=>row.root).sort();
function point(raw,observed,key) {
  known(integer(observed));
  if(raw===null) return {version:0,checksum:null,observed};
  const {state,checksum}=raw;
  known(state&&integer(state.version)&&state.version>0&&checksum===digest(state));
  check(state.project===key.project&&state.store===key.store);
  known((state.registry?.observed??0)<=observed);
  return {version:state.version,checksum,observed};
}
function ledger(db,key) {
  const rows=db.prepare("SELECT id,body,observed FROM ledger").all();
  known(rows.length===1&&rows[0].id===1);
  const {body,observed}=rows[0];
  known(typeof body==="string");
  const raw=JSON.parse(body);
  return {raw,point:point(raw,observed,key)};
}

function transaction(db,run) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result=run();
    db.exec("COMMIT");
    return result;
  } catch(error) {
    if(db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function resource(db,key,binding,instance) {
  const {id,project,store,address,generation}=key;
  function verify() {
    const row=structuredClone(binding.read());
    known(row&&!row.installing&&row.physical&&row.point&&Array.isArray(row.roots));
    check(Object.keys(key).every(k=>key[k]===row[k]));
    check(row.physical===instance&&physical(address)===instance);
    const ids=db.prepare("SELECT * FROM core_identity").all();
    check(same(ids,[{id,project,store,generation}])&&same(roots(db),row.roots));
    return row;
  }
  function inspect(recover=false,verifyPolicy=undefined) {
    const row=verify();
    const snapshot=ledger(db,key);
    known(snapshot.raw!==null||row.point.version===0);
    verifyPolicy?.(snapshot.raw?.state);
    if(row.pending) {
      known(recover);
      if(!same(snapshot.point,row.pending)) {
        check(same(snapshot.point,row.point));
        known(binding.reconcile?.(structuredClone(row))==="absent");
      }
      binding.confirm(snapshot.point);
      const confirmed=verify();
      known(!confirmed.pending&&same(confirmed.point,snapshot.point));
    } else check(same(snapshot.point,row.point));
    return snapshot;
  }
  let clock;
  function observeTime(now,floor) {
    if(!integer(now)||!integer(floor)||now<floor) return false;
    if(clock===undefined) return change(undefined,null,now);
    if(now<clock) return false;
    clock=now;
    return true;
  }
  // В одной транзакции prepare может наблюдать несколько значений часов.
  // Даже при исключении подтверждаем максимум до передачи ошибки вызывающему.
  function change(expected,prepare,time) {
    known(clock===undefined);
    let thrown,failed=false,target;
    const saved=transaction(db,()=>{
      const {point:previous}=inspect();
      if(prepare&&expected!==previous.checksum) return false;
      const timed=time===undefined;
      const now=timed?Date.now():time??previous.observed;
      if(!integer(now)||now<previous.observed) return false;
      let next=null,observed;
      clock=now;
      try {
        if(prepare) {
          const value=prepare(now);
          if(value!==null) {
            const candidate=JSON.parse(JSON.stringify(value));
            check(point(candidate,clock,key).version===previous.version+1);
            next=candidate;
          }
        }
      } catch(error) {
        failed=true;
        thrown=error;
      } finally {observed=clock;clock=undefined;}
      if(next===null&&observed===previous.observed) return true;
      target=next===null?{...previous,observed}:point(next,observed,key);
      known(same(inspect().point,previous));
      binding.intent(structuredClone(target));
      const row=verify();
      known(same(row.pending,target)&&same(row.point,previous));
      const update=next===null?
        db.prepare("UPDATE ledger SET observed=? WHERE id=1").run(observed):
        db.prepare("UPDATE ledger SET body=?,observed=? WHERE id=1").run(JSON.stringify(next),observed);
      check(update.changes===1);
      known(same(ledger(db,key).point,target)&&same(verify(),row));
      return true;
    });
    if(target) {
      known(same(verify().pending,target)&&same(ledger(db,key).point,target));
      binding.confirm(structuredClone(target));
      known(same(inspect().point,target));
    }
    if(failed) throw thrown;
    return saved;
  }
  const backend={
    read:()=>inspect().raw,
    time:()=>Date.now(),
    observeTime,
    compareAndSwapTimed:(expected,prepare)=>change(expected,prepare),
    compareAndSwap:(expected,value)=>change(expected,()=>value,null)
  };
  function directObservation(now,floor) {
    if(clock!==undefined) return observeTime(now,floor);
    known(typeof binding.exclusiveSync==="function");
    return binding.exclusiveSync(()=>observeTime(now,floor));
  }
  return {inspect,backend,directObservation};
}

function connection(db,key,binding,{backend,directObservation}) {
  const source=Object.freeze({
    ...backend,binding,caseSensitive:false,observeTime:directObservation,
    identity() {
      backend.read();
      return {...key,observed:binding.read().point.observed};
    },
    compareAndSwap:(...args)=>binding.exclusive(async()=>backend.compareAndSwap(...args)),
    compareAndSwapTimed:(...args)=>binding.exclusive(async()=>backend.compareAndSwapTimed(...args))
  });
  registerTransactionalSource(source,backend);
  return {source,close(){if(db.isOpen) db.close();}};
}

function checkBackup(proof,file,root) {
  check(Array.isArray(proof.roots));
  const backup=proof.backup;
  check(file!==backup);
  for(const path of [file,backup]) {
    check(!stat(path+"-wal")&&!stat(path+"-journal"));
    check(sha256(readFileSync(path))===proof.sha256);
  }
  check(proof.roots.includes(root));
}

// Ключ установки не подтверждает ни определения, ни их происхождение.
// Считываем каждый корень под блокировкой, до обращения к самой базе.
function projectForSqlite(root,context,expectedHash) {
  if(context===undefined) return {config:parseProjectConfig(root,read(root,configPath))};
  const host=context(root);
  const {projectBinding,policy,openSpec,extensions}=host??{};
  check(projectBinding,"PROJECT_UNCONFIRMED","UNKNOWN");
  const options={root,projectBinding,policy,openSpec,extensions};
  const legacy=migration(options)??extensions?.migration;
  if(legacy) throw new CoreRefusal(legacy);
  check((projectBinding.storeId??"main")==="main","PROJECT_BINDING");
  const config=readBoundProject(options,{root,store:openSpec?.store?.path??root,storeId:openSpec?.store?.id});
  if(config.status!=="READY") throw new CoreRefusal(config);
  const hash=policyProof(options,config.value);
  const refusal=checkAuthority(host,hash);
  if(refusal) throw new CoreRefusal(refusal);
  if(expectedHash!==undefined) check(hash===expectedHash,"POLICY_CHANGED");
  for(const id of config.value.extensions?.required??[])
    check(extensions?.inspect(id)?.enabled,"EXTENSION_REQUIRED","UNKNOWN");
  return {config:config.value,hash};
}

async function connect(directory,root,mode,binding,proof,context,policy) {
  let db;
  try {
    known(directory&&binding);
    const area=scope(root);
    if(mode==="adopt") proof=structuredClone(proof);
    outside(directory,root);
    separate(binding,directory,area);
    const address=join(directory,"registry.sqlite");
    const {DatabaseSync}=await import("node:sqlite");
    return await binding.exclusive(async()=>{
      check(same(scope(root),area));
      const projects=new Map();
      function verifyProject(path) {
        const project=projectForSqlite(path,context,policy?.expectedHash);
        check(project.config.project===area.project);
        projects.set(path,project);
      }
      function verifyPolicy(state) {
        if(!state||context===undefined) return;
        for(const {hash} of projects.values()) check(state.policyHash===(policy?policy.ledgerHash:hash),"POLICY_CHANGED");
      }
      verifyProject(root);
      const prior=structuredClone(binding.read());
      const creating=mode==="init"||mode==="adopt";
      if(creating) check(prior===null);
      else {
        known(prior&&!prior.installing&&prior.id&&integer(prior.generation)&&prior.generation>0);
        check(prior.address===address&&prior.project===area.project&&prior.store===area.store);
      }
      const key={...area,address,id:prior?.id??randomUUID(),generation:prior?.generation??1};
      const installed=sourceInstallation(root,check)(key,false);
      if(mode==="open"||prior?.roots.includes(root)) {
        check(prior.roots.includes(root));
        known(installed);
      }
      if(mode==="init") {
        check(!["","-wal","-shm","-journal"].some(suffix=>stat(address+suffix)));
        if(!stat(directory)) {mkdirSync(directory,{mode:0o700});syncDirectory(dirname(directory));}
      }
      privatePath(directory,true);
      function open() {
        const before=physical(address);
        if(prior) {known(prior.physical);check(before===prior.physical);}
        // mode=rw не создаёт пустой файл при удалении между проверкой и open.
        db=new DatabaseSync(pathToFileURL(address).href+"?mode=rw");
        db.exec("PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL");
        check(physical(address)===before);
        return before;
      }
      let instance,checkpoint={version:0,checksum:null,observed:0},workspaces=[root];
      if(mode==="adopt") {
        check(proof?.stopped===true&&typeof proof.backup==="string");
        privatePath(proof.backup);
        privatePath(address);
        checkBackup(proof,address,root);
        workspaces=[...proof.roots].sort();
        check(new Set(workspaces).size===workspaces.length);
        for(const path of workspaces) {
          outside(directory,path);
          outside(dirname(proof.backup),path);
          check(same(scope(path),area));
          if(path!==root) verifyProject(path);
        }
      }
      if(mode!=="init") {
        instance=open();
        if(mode==="adopt") {
          // Дополнительный обязательный столбец может пройти чтение, но
          // сорвать первый bind уже после закрепления установки.
          const definitions=db.prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name").all();
          const normalize=sql=>sql.toLowerCase().replace(/\s+/g," ").replace(/ *([(),]) */g,"$1").trim();
          check(same(definitions.map(row=>normalize(row.sql)),[
            "create table ledger(id integer primary key,body text not null,observed integer not null)",
            "create table workspaces(root text primary key)"
          ]));
          const snapshot=ledger(db,key);
          if(snapshot.raw!==null) {
            const {state}=snapshot.raw;
            known(state.format===1&&integer(state.policyRevision)&&/^[a-f0-9]{64}$/.test(state.policyHash));
            for(const name of ["data","snapshots","changes","registrations","plan","lease"])
              known(state[name]&&typeof state[name]==="object"&&!Array.isArray(state[name]));
            verifyPolicy(state);
            for(const {config} of projects.values()) checkRegistry(state,config.coordination,check);
          }
          checkpoint=snapshot.point;
          check(same(checkpoint,proof.point)&&same(workspaces,roots(db)));
        } else {
          // Подтверждение pending меняет доверенную запись установки.
          checkpoint=resource(db,key,binding,instance).inspect(true,verifyPolicy).point;
          if(prior.pending) {
            // После confirm меняются только точка и наличие намерения.
            prior.point=checkpoint;
            delete prior.pending;
            known(same(binding.read(),prior));
          }
          workspaces=[...new Set([...prior.roots,root])].sort();
        }
      }
      if(creating||!prior.roots.includes(root)) {
        known(typeof binding.install==="function");
        const record={...key,roots:workspaces,point:checkpoint};
        installSources(mode==="adopt"?workspaces:[root],key,check,()=>{
          const start={...record,installing:true};
          known(same(binding.read(),prior));
          binding.install(structuredClone(start));
          known(same(binding.read(),start));
          if(mode==="init") {
            closeSync(openSync(address,"wx",0o600));
            syncDirectory(directory);
            instance=open();
          }
          transaction(db,()=>{
            if(mode==="init") db.exec(`
              CREATE TABLE ledger(id INTEGER PRIMARY KEY CHECK(id=1),body TEXT NOT NULL,observed INTEGER NOT NULL);
              INSERT INTO ledger VALUES(1,'null',0);
              CREATE TABLE workspaces(root TEXT PRIMARY KEY);`);
            if(mode==="adopt") {
              checkBackup(proof,address,root);
              check(same(roots(db),workspaces));
            }
            if(creating) {
              db.exec("CREATE TABLE core_identity(id TEXT PRIMARY KEY,project TEXT,store TEXT,generation INTEGER)");
              db.prepare("INSERT INTO core_identity VALUES(?,?,?,?)").run(key.id,key.project,key.store,key.generation);
            }
            if(mode!=="adopt") db.prepare("INSERT INTO workspaces(root) VALUES(?)").run(root);
            check(same(ledger(db,key).point,checkpoint)&&same(roots(db),workspaces)&&physical(address)===instance);
          });
          known(same(binding.read(),start));
          binding.install({...record,physical:instance});
        });
      }
      const active=resource(db,key,binding,instance);
      active.backend.read();
      return {status:"READY",value:connection(db,key,binding,active)};
    });
  } catch(error) {
    if(db?.isOpen) db.close();
    return refusalOf(error)??failure("SOURCE_UNCONFIRMED","UNKNOWN");
  }
}

/**
 * @param {string} directory
 * @param {string} root
 * @param {"init"|"bind"|"open"} mode
 * @param {import("../kernel/types.js").TrustedBinding} binding
 * @param {import("../kernel/types.js").SqliteProjectContext} [context]
 * @returns {Promise<import("../kernel/types.js").CoreOperationResult<import("../kernel/types.js").SqliteConnection>>}
 */
export async function openSqliteSource(directory,root,mode,binding,context) {
  if(!["init","bind","open"].includes(mode)) return failure("INVALID_REQUEST");
  return connect(directory,root,mode,binding,undefined,context);
}

/**
 * @param {string} directory
 * @param {string} root
 * @param {import("../kernel/types.js").TrustedBinding} binding
 * @param {import("../kernel/types.js").SqliteAdoption} proof
 * @param {import("../kernel/types.js").SqliteProjectContext} [context]
 * @returns {Promise<import("../kernel/types.js").CoreOperationResult<import("../kernel/types.js").SqliteConnection>>}
 */
export async function adoptSqliteSource(directory,root,binding,proof,context) {
  return connect(directory,root,"adopt",binding,proof,context);
}

export async function configuredSqlite(root,mode,options,policy) {
  try {
    return await connect(process.env.PLANSTAGE_REGISTRY_DIR,root,mode,sqliteBinding(root),undefined,
      path=>path===root?options:undefined,policy);
  } catch {return failure("SOURCE_UNCONFIRMED","UNKNOWN");}
}
