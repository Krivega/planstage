import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {chmodSync,copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,renameSync,statSync,symlinkSync} from "node:fs";
import {join} from "node:path";
import {digest,sha256} from "../../src/kernel/hash.mjs";
import {temp} from "../helpers/packed.mjs";
import {call,catalog,ready} from "../helpers/core-public.mjs";

function revision(version) {
  const state={version,project:"store",store:"main"};
  return {state,checksum:digest(state)};
}
const first=revision(1),second=revision(2);
const status=(result,expected)=>assert.equal(result.status,expected,JSON.stringify(result.reasons));

async function setup(t) {
  const home=realpathSync(mkdtempSync(join(temp,"sqlite ")));
  const prior=process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME=join(home,"state");
  t.after(()=>{
    if(prior===undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME=prior;
  });
  const f=await catalog(t);
  const {pkg,root}=f;
  const directory=join(home,"registry"),file=join(directory,"registry.sqlite");
  const binding=pkg.sqliteBinding(root);
  const connect=(mode="open",client=binding,path=directory)=>pkg.openSqliteSource(path,root,mode,client);
  async function using(mode,run,client) {
    const {source,close}=ready(await connect(mode,client)).value;
    try {return await run(source);}
    finally {close();}
  }
  function sql(run) {
    const db=new DatabaseSync(file);
    try {return run(db);}
    finally {db.close();}
  }
  const ledger=()=>sql(db=>db.prepare("SELECT * FROM ledger").all().map(row=>({...row})));
  return {...f,directory,file,binding,connect,using,sql,ledger};
}

test("08. SQLite создаётся только явно вне проекта, закрытый источник недоступен",async t=>{
  const {connect,file,root,directory,binding}=await setup(t);
  status(await connect(),"UNKNOWN");
  assert.equal(existsSync(file),false);
  const nested=join(root,"registry");
  status(await connect("init",binding,nested),"BLOCKED");
  assert.equal(existsSync(join(nested,"registry.sqlite")),false);
  const {source,close}=ready(await connect("init")).value;
  try {
    assert.equal(source.caseSensitive,false);
    assert.equal(await source.read(),null);
    if(process.platform!=="win32") {
      assert.equal(statSync(directory).mode&0o777,0o700);
      assert.equal(statSync(file).mode&0o777,0o600);
    }
    assert.equal(await source.compareAndSwap(null,first),true);
    assert.equal(await source.compareAndSwap(null,second),false);
    assert.deepEqual(await source.read(),first);
  } finally {close();}
  await assert.rejects(async()=>source.read());
  status(await connect("init"),"BLOCKED");
});

test("08. Отказ и исключение prepare продвигают только время, откат переживает перезапуск",async t=>{
  const {using,ledger,binding}=await setup(t);
  let now=Date.now()+60_000;
  t.mock.method(Date,"now",()=>now);
  await using("init",async source=>{
    assert.equal(await source.compareAndSwap(null,first),true);
    now+=1000;
    assert.equal(source.time(),now);
    assert.equal(source.observeTime(now,0),true);
    assert.equal(source.identity().observed,now);
    now+=1000;
    assert.equal(await source.compareAndSwapTimed(first.checksum,time=>{
      assert.equal(time,now);
      return null;
    }),true);
  });
  function checkTime() {
    const [row]=ledger();
    assert.deepEqual(JSON.parse(row.body),first);
    assert.equal(row.observed,now);
    assert.deepEqual(binding.read().point,{version:1,checksum:first.checksum,observed:now});
    assert.equal(binding.read().pending,undefined);
  }
  checkTime();
  await using("open",async source=>{
    now+=1000;
    const failure=Error("prepare failed");
    await assert.rejects(async()=>source.compareAndSwapTimed(first.checksum,()=>{throw failure;}),e=>e===failure);
  });
  checkTime();
  const floor=now;
  now-=1000;
  await using("open",async source=>{
    let prepared=false,ok;
    try {ok=await source.compareAndSwapTimed(first.checksum,()=>{prepared=true;return second;});}
    catch {ok=false;}
    assert.equal(ok,false);
    assert.equal(prepared,false);
    assert.equal(source.identity().observed,floor);
    assert.deepEqual(await source.read(),first);
  });
  now=floor+1000;
  await using("open",async source=>{
    assert.equal(await source.compareAndSwapTimed(first.checksum,()=>second),true);
  });
  await using("open",async source=>assert.deepEqual(await source.read(),second));
});

for(const method of ["intent","confirm"]) test("08. Сбой записи при "+method+" оставляет проверяемое намерение",async t=>{
  const {binding,using,ledger,connect}=await setup(t);
  await using("init",async source=>assert.equal(await source.compareAndSwap(null,first),true));
  let interrupted=false;
  const broken={...binding,[method](point){
    if(method==="intent") binding.intent(point);
    interrupted=true;
    throw Error("interrupted");
  }};
  await using("open",async source=>{
    await assert.rejects(async()=>source.compareAndSwap(first.checksum,second));
  },broken);
  assert.equal(interrupted,true);
  assert.equal(binding.read().pending.checksum,second.checksum);
  const [row]=ledger();
  if(method==="intent") {
    assert.deepEqual(JSON.parse(row.body),first);
    status(await connect(),"UNKNOWN");
    assert.deepEqual(ledger(),[row]);
  } else {
    assert.deepEqual(JSON.parse(row.body),second);
    await using("open",async source=>assert.deepEqual(await source.read(),second));
    assert.equal(binding.read().pending,undefined);
    assert.equal(binding.read().point.checksum,second.checksum);
  }
});

test("08. Копия с тем же ID, чужая база и утрата подтверждения различаются",async t=>{
  const {connect,using,directory,file,binding,sql}=await setup(t);
  await using("init",async source=>assert.equal(await source.compareAndSwap(null,first),true));
  const copy=directory+"-copy";
  mkdirSync(copy,{mode:0o700});
  copyFileSync(file,join(copy,"registry.sqlite"));
  status(await connect("bind",binding,copy),"BLOCKED");
  status(await connect("open",{...binding,read:()=>null}),"UNKNOWN");
  sql(db=>db.exec("UPDATE core_identity SET generation=generation+1"));
  status(await connect(),"BLOCKED");
  status(await connect("bind"),"BLOCKED");
});

test("08. Замена файла точной копией на прежнем пути обнаруживается до записи",async t=>{
  const {using,connect,file,ledger}=await setup(t);
  await using("init",async source=>assert.equal(await source.compareAndSwap(null,first),true));
  const rows=ledger();
  renameSync(file,file+".old");
  copyFileSync(file+".old",file);
  status(await connect(),"BLOCKED");
  assert.deepEqual(ledger(),rows);
});

test("08. Откат только времени не скрывается совпадающей версией",async t=>{
  const {using,sql,connect}=await setup(t);
  await using("init",async source=>{
    assert.equal(await source.compareAndSwap(null,first),true);
    assert.equal(source.observeTime(Date.now()+1000,0),true);
  });
  sql(db=>db.exec("UPDATE ledger SET observed=observed-1 WHERE id=1"));
  status(await connect(),"BLOCKED");
});

test("08. Откат корректной строки журнала на месте не сбрасывает контрольную точку",async t=>{
  const {using,ledger,sql,connect,binding}=await setup(t);
  await using("init",async source=>assert.equal(await source.compareAndSwap(null,first),true));
  const [prior]=ledger();
  await using("open",async source=>assert.equal(await source.compareAndSwap(first.checksum,second),true));
  sql(db=>db.prepare("UPDATE ledger SET body=?,observed=? WHERE id=1").run(prior.body,prior.observed));
  status(await connect(),"BLOCKED");
  assert.equal(binding.read().point.checksum,second.checksum);
  assert.deepEqual(ledger(),[prior]);
});

test("08. Сбой подтверждения init исключает повторное создание",async t=>{
  const {binding,connect}=await setup(t);
  const broken={...binding,install(record){
    if(!record.installing) throw Error("interrupted");
    binding.install(record);
  }};
  status(await connect("init",broken),"UNKNOWN");
  assert.equal(binding.read().installing,true);
  status(await connect(),"UNKNOWN");
  assert.ok(["UNKNOWN","BLOCKED"].includes((await connect("init")).status));
  assert.equal(binding.read().installing,true);
});

const registry={version:0,protection:1,sequence:0,observed:0,entries:[],attempts:[],changes:{},coordination:null};
const state={...first.state,format:1,policyRevision:1,policyHash:digest({policy:{version:4,project:"store"},store:"main"}),
  registry,registryDigest:digest(registry),data:{},snapshots:{},changes:{},registrations:{},plan:{},lease:{}};
const snapshot={state,checksum:digest(state)};
async function legacy(t,raw=snapshot) {
  const f=await setup(t);
  const {directory,sql,root,pkg,file,binding}=f;
  mkdirSync(directory,{mode:0o700});
  const point={version:raw?.state.version??0,checksum:raw?.checksum??null,observed:123456};
  sql(db=>{
    db.exec("CREATE TABLE ledger(id INTEGER PRIMARY KEY,body TEXT NOT NULL,observed INTEGER NOT NULL);"+
      "CREATE TABLE workspaces(root TEXT PRIMARY KEY)");
    db.prepare("INSERT INTO ledger VALUES(1,?,?)").run(JSON.stringify(raw),point.observed);
    db.prepare("INSERT INTO workspaces VALUES(?)").run(root);
  });
  chmodSync(file,0o600);
  const backup=directory+".backup";
  copyFileSync(file,backup);
  const proof={stopped:true,backup,sha256:sha256(readFileSync(backup)),point,roots:[root]};
  const adopt=changes=>pkg.adoptSqliteSource(directory,root,binding,{...proof,...changes});
  return {...f,proof,adopt};
}

test("08. Принятие старой базы требует остановки, подтверждённой копии, корней и точки",async t=>{
  const {connect,using,adopt,proof,file,ledger,binding,sql,root,open:core}=await legacy(t);
  const before=readFileSync(file),rows=ledger();
  for(const mode of ["open","bind","init"])
    assert.ok(["UNKNOWN","BLOCKED"].includes((await connect(mode)).status));
  for(const changes of [{stopped:false},{sha256:"0".repeat(64)},{roots:[]},
    {point:{...proof.point,observed:0}},{backup:file}]) {
    const result=await adopt(changes);
    assert.ok(["BLOCKED","UNKNOWN"].includes(result.status),JSON.stringify(changes));
    assert.deepEqual(readFileSync(file),before);
  }
  ready(await adopt()).value?.close?.();
  assert.deepEqual(ledger(),rows);
  assert.deepEqual(binding.read().point,proof.point);
  assert.deepEqual(sql(db=>db.prepare("SELECT root FROM workspaces").all().map(row=>row.root)),[root]);
  await using("open",async source=>{
    assert.deepEqual(await source.read(),snapshot);
    ready(await core({source}).read({action:"list"}));
  });
  assert.equal(sha256(readFileSync(proof.backup)),proof.sha256);
});

test("08. Принятие не переносит существующий локальный журнал",async t=>{
  const {api,request,id,adopt,file}=await legacy(t);
  const before=readFileSync(file);
  const {stamp}=await call(api,request);
  status(await adopt(),"BLOCKED");
  assert.deepEqual(readFileSync(file),before);
  assert.deepEqual(ready(await api.read({action:"status",id})).stamp,stamp);
});

test("08. Старая пустая база сохраняет JSON null при продвижении времени",async t=>{
  const {adopt,using,ledger}=await legacy(t,null);
  ready(await adopt()).value.close();
  await using("open",source=>assert.equal(source.observeTime(123457,0),true));
  await using("open",async source=>assert.equal(await source.read(),null));
  assert.deepEqual(ledger(),[{id:1,body:"null",observed:123457}]);
});

test("08. Принятие неполного состояния исключено до записи признаков",async t=>{
  const {adopt,file,api,request}=await legacy(t,first);
  const bytes=readFileSync(file);
  assert.notEqual((await adopt()).status,"READY");
  assert.deepEqual(readFileSync(file),bytes);
  await call(api,request);
});

test("08. Прямое наблюдение не обходит блокировку установки",async t=>{
  const {using,binding}=await setup(t);
  await using("init",async source=>{
    await binding.exclusive(async()=>{
      assert.throws(()=>source.observeTime(123,0));
      assert.equal(binding.read().point.observed,0);
    });
    assert.equal(await source.compareAndSwapTimed(null,now=>{
      assert.equal(source.observeTime(now+1,now),true);
      return first;
    }),true);
  });
});

test("08. Подмена при подготовке не подтверждает запись открытого соединения",async t=>{
  const {using,connect,file,ledger}=await setup(t);
  await using("init",async source=>{
    await assert.rejects(async()=>source.compareAndSwapTimed(null,()=>{
      renameSync(file,file+".original");
      copyFileSync(file+".original",file);
      return first;
    }));
    await assert.rejects(async()=>source.read());
  });
  status(await connect(),"BLOCKED");
  assert.equal(ledger()[0].body,"null");
});

test("08. Проверки доступа действуют и после установки",{skip:process.platform==="win32"},async t=>{
  const {using,connect,file,directory}=await setup(t);
  await using("init",source=>source.read());
  chmodSync(directory,0o755);
  status(await connect(),"BLOCKED");
  chmodSync(directory,0o700);
  chmodSync(file,0o644);
  status(await connect(),"BLOCKED");
  chmodSync(file,0o600);
  renameSync(file,file+".old");
  symlinkSync(file+".old",file);
  status(await connect(),"BLOCKED");
});

test("08. Схема старой базы не должна препятствовать последующему bind",async t=>{
  const {sql,adopt,proof,file,api,request}=await legacy(t);
  sql(db=>db.exec("ALTER TABLE workspaces RENAME TO previous;"+
    "CREATE TABLE workspaces(root TEXT PRIMARY KEY, extra TEXT NOT NULL);"+
    "INSERT INTO workspaces SELECT root,'legacy' FROM previous; DROP TABLE previous"));
  copyFileSync(file,proof.backup);
  const bytes=readFileSync(file);
  const result=await adopt({sha256:sha256(bytes)});
  result.value?.close();
  status(result,"BLOCKED");
  assert.deepEqual(readFileSync(file),bytes);
  await call(api,request);
});
