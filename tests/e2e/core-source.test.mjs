import test from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {mkdtempSync,realpathSync,readFileSync,writeFileSync,existsSync,rmSync,readdirSync,mkdirSync,renameSync} from "node:fs";
import {join} from "node:path";
import {temp} from "../helpers/packed.mjs";
import {catalog,ready,call} from "../helpers/core-public.mjs";

// Независимые процессы импортируют только корень установленного пакета.
// Два файла имитируют раздельные устойчивые записи установки и источника.
const worker=`
import {createPlanStageCore,runCoreCli} from "planstage";
import {readFileSync,writeFileSync,existsSync,mkdirSync,rmdirSync,renameSync} from "node:fs";
import {setTimeout as delay} from "node:timers/promises";
const root=process.cwd();
const {dir,mode,request,gate,stop,prototype,now=100}=JSON.parse(process.argv[1]);
const load=name=>JSON.parse(readFileSync(dir+"/"+name,"utf8"));
const save=(name,data)=>{
  writeFileSync(dir+"/"+name+".tmp",JSON.stringify(data));
  renameSync(dir+"/"+name+".tmp",dir+"/"+name);
};
const binding={
  async exclusive(run) {
    mkdirSync(dir+"/lock");
    try{return await run();}finally{rmdirSync(dir+"/lock");}
  },
  read:()=>load("trusted"),
  intent(pending){save("trusted",{...load("trusted"),pending});},
  confirm(point){
    const {pending,...row}=load("trusted");
    save("trusted",{...row,point});
  }
};
const source={
  binding,identity:()=>load("db").identity,read:()=>load("db").value,time:()=>now,
  observeTime(time) {
    const db=load("db");
    db.identity.observed=time;
    save("db",db);
    return true;
  },
  compareAndSwap(expected,value){
    const db=load("db");
    if((db.value?.checksum??null)!==expected) return false;
    if(stop==="before") throw Error("interrupted");
    if(db.value) save("previous",db);
    save("db",{...db,value});
    if(stop==="after") throw Error("interrupted");
    return true;
  },
  compareAndSwapTimed(expected,prepare){
    const value=prepare(now);
    return !value||this.compareAndSwap(expected,value);
  }
};
let arrived=false;
async function meet() {
  if(!gate||arrived) return;
  arrived=true;
  const peer=gate==="local"?"shared":"local";
  writeFileSync(dir+"/"+gate,"");
  for(let i=0;i<1000&&!existsSync(dir+"/"+peer);i++) await delay(10);
  if(!existsSync(dir+"/"+peer)) throw Error("barrier");
}
if(gate==="shared") await meet();
const options={root,actor:{id:"alice",session:"a",workspace:"one"},
  ...(mode!=="local"&&{source}),observe:async()=>{await meet();return {}}};
if(prototype) {
  delete options.source;
  Object.setPrototypeOf(options,{get source(){return source;}});
}
if(mode==="cli") process.exitCode=await runCoreCli([request.action,...(request.digest?["--apply"]:[]),"--json"],options);
else {
  const api=createPlanStageCore(options);
  const response=await (request.digest?api.apply(request):api.read(request));
  console.log(JSON.stringify(response));
}
`;
function fixture(roots) {
  const dir=realpathSync(mkdtempSync(join(temp,"installation-")));
  const save=(file,data)=>writeFileSync(join(dir,file),JSON.stringify(data));
  const read=file=>JSON.parse(readFileSync(join(dir,file),"utf8"));
  const identity={id:"source-id",address:dir,generation:1};
  save("trusted",{...identity,project:"store",store:"main",roots,
    point:{version:0,checksum:null,observed:0}});
  save("db",{identity:{...identity,observed:0},value:null});
  const run=(request={action:"settings"},flags={},cwd=roots[0])=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,["--input-type=module","-e",worker,JSON.stringify({dir,request,...flags})],
      {cwd,timeout:30000,env:{...process.env,XDG_STATE_HOME:join(dir,"host")}});
    let stdout="",stderr="";
    child.stdout.on("data",b=>stdout+=b);
    child.stderr.on("data",b=>stderr+=b);
    child.on("error",reject);
    child.on("close",code=>{
      try {
        const response=JSON.parse(stdout);
        assert.equal(code,flags.mode==="cli"?{READY:0,BLOCKED:1,UNKNOWN:2}[response.status]:0);
        resolve(response);
      } catch(error) {reject(Error(stderr+stdout,{cause:error}));}
    });
    const {action,...body}=request;
    child.stdin.end(JSON.stringify(body));
  });
  return {dir,run,read,save};
}
const local=root=>readdirSync(join(root,".git")).some(name=>/^planstage-core-\w+\.registered$/.test(name));

test("04. CLI и API сверяют источник после перезапуска без резервов и смены YAML",async t=>{
  const {root,request,api,put,id}=await catalog(t);
  const {dir,run,read,save}=fixture([root]);
  const {operationId,digest}=ready(await api.preview(request));
  const result=ready(await run({...request,operationId,digest},{mode:"cli"}));
  assert.equal(ready(await run({action:"history",id},{mode:"cli",prototype:true})).stamp.revision,result.stamp.revision);
  assert.equal(local(root),false);
  ready(await run(undefined,{prototype:true}));
  const previous=read("trusted").point;
  ready(await run({action:"registry",id},{now:700}));
  const db=read("db"),trusted=read("trusted");
  assert.deepEqual(trusted.point,{...previous,observed:700});
  assert.equal(trusted.point.version,db.value.state.version);
  for(const [key,value] of [["id","new"],["address",root],["generation",2],["observed",0]]) {
    save("db",{...db,identity:{...db.identity,[key]:value}});
    assert.equal((await run()).status,"BLOCKED",key);
  }
  save("db",db);
  const old=read("previous");
  assert.ok(old.value.state.version<trusted.point.version);
  save("db",{...old,identity:db.identity});
  assert.equal((await run()).status,"BLOCKED");
  save("db",db);
  for(const patch of [{project:"other"},{store:"other"},{roots:[]},{point:{...trusted.point,version:99}},
    {point:{...trusted.point,checksum:"a".repeat(64)}}]) {
    save("trusted",{...trusted,...patch});
    assert.equal((await run()).status,"BLOCKED");
  }
  save("trusted",trusted);
  rmSync(join(dir,"trusted"));
  assert.equal((await run()).status,"UNKNOWN");
  assert.equal((await run(undefined,{mode:"local"})).status,"UNKNOWN");
  rmSync(join(root,".planstage/core.yaml"));
  assert.equal((await run({action:"list"},{mode:"local"})).status,"UNKNOWN");
  put(".planstage/core.yaml","version: 4\nproject: renamed\n");
  assert.equal((await run(undefined,{mode:"local"})).status,"UNKNOWN");
  assert.equal(local(root),false);
});

for(const stop of ["before","after"]) test("04. Прерывание условной записи "+stop,async t=>{
  const {root,api,request}=await catalog(t);
  const {run,read}=fixture([root]);
  const {operationId,digest}=ready(await api.preview(request));
  assert.equal((await run({...request,operationId,digest},{stop})).status,"UNKNOWN");
  assert.ok(read("trusted").pending);
  assert.equal((await run()).status,stop==="before"?"UNKNOWN":"READY");
  assert.equal(Boolean(read("trusted").pending),stop==="before");
  assert.equal(local(root),false);
});

test("04. Первое локальное изменение и подключение в соседнем рабочем дереве исключают друг друга",async t=>{
  const {root,api,request,git}=await catalog(t);
  const other=join(realpathSync(temp),"peer");
  git("add",".planstage/core.yaml");
  git("-c","user.name=t","-c","user.email=t@example.org","commit","-qm","project");
  git("worktree","add","--quiet","--detach",other);
  const {run,read}=fixture([root,other]);
  const {operationId,digest}=ready(await api.preview(request));
  const results=await Promise.all([
    run({...request,operationId,digest},{mode:"local",gate:"local"}),
    run(undefined,{gate:"shared"},other)
  ]);
  assert.equal(results.filter(r=>r.status==="READY").length,1,JSON.stringify(results));
  const won=results[0].status==="READY";
  assert.equal(local(root),won);
  assert.equal((await run(undefined,{},other)).status,won?"BLOCKED":"READY");
  assert.equal((await run(undefined,{mode:"local"})).status,won?"READY":"UNKNOWN");
  assert.equal(read("db").value,null);
});

test("04. Ранее записанный локальный журнал исключает подключение общего источника",async t=>{
  const {root,api,request}=await catalog(t);
  await call(api,request);
  const {run}=fixture([root]);
  const result=await run();
  assert.equal(result.reasons[0].code,"LOCAL_HISTORY");
  assert.equal(local(root),true);
  assert.equal(readdirSync(join(root,".git")).some(name=>name.endsWith(".shared")),false);
});

test("04. Проект в другом подкаталоге клона сохраняет общую привязку в обоих направлениях",async t=>{
  for(const shared of [false,true]) {
    const {root,api,request}=await catalog(t);
    const nested=join(root,"nested");
    mkdirSync(join(nested,".planstage"),{recursive:true});
    writeFileSync(join(nested,".planstage/core.yaml"),"version: 4\nproject: store\n");
    const {run}=fixture([root,nested]);
    if(shared) {
      ready(await run());
      assert.equal((await run(undefined,{mode:"local"},nested)).status,"UNKNOWN");
      ready(await run(undefined,{},nested));
    } else {
      await call(api,request);
      assert.equal((await run(undefined,{},nested)).reasons[0].code,"LOCAL_HISTORY");
    }
  }
});

test("04. Исчезновение или появление каталога Git не открывает локальную замену",async t=>{
  for(const before of [true,false]) {
    const {root}=await catalog(t);
    const {dir,run}=fixture([root]);
    const git=join(root,".git"),backup=join(dir,"saved");
    if(!before) renameSync(git,backup);
    ready(await run());
    if(before) renameSync(git,backup);
    else renameSync(backup,git);
    assert.equal((await run(undefined,{mode:"local"})).status,"UNKNOWN");
  }
});

test("04. Версия и время проверяются и при незавершённом намерении",async t=>{
  const {root,request,api}=await catalog(t);
  const {run,read,save}=fixture([root]);
  const {operationId,digest}=ready(await api.preview(request));
  ready(await run({...request,operationId,digest}));
  const row=read("trusted");
  const point={...row.point,observed:500};
  save("trusted",{...row,point,pending:{...point,observed:600}});
  assert.equal((await run()).status,"BLOCKED");
  save("trusted",row);
  const db=read("db");
  save("db",{...db,value:null});
  assert.equal((await run()).status,"UNKNOWN");
});

test("04. Появление Git не скрывает историю локального проекта при подключении",async t=>{
  const {root,request,api}=await catalog(t);
  const {dir,run}=fixture([root]);
  renameSync(join(root,".git"),join(dir,"saved"));
  await call(api,request);
  renameSync(join(dir,"saved"),join(root,".git"));
  assert.equal((await run()).reasons[0].code,"LOCAL_HISTORY");
});

test("12. git init не скрывает активный резерв при чтении, просмотре и записи",async t=>{
  const {root,request,id,unit,api,open,git}=await catalog(t,{coordination:{registry:"local",exclusivity:"task"}});
  const {dir}=fixture([root]);
  renameSync(join(root,".git"),join(dir,"original"));
  const draft=await call(api,request);
  const {stamp:expected}=await call(api,{id,action:"activate",expected:draft.stamp});
  const {lease}=await call(api,{id,unit,action:"claim",expected});
  const renew={id,unit,expected,action:"renew"};
  const {operationId,digest}=ready(await api.preview(renew));
  const local=join(root,".planstage/local-core");
  const files=[local+".registered",join(local,"project.json"),join(local,"clock")];
  const before=files.map(path=>readFileSync(path));
  git("init","-q");
  for(const result of [await open().read({id,action:"status"}),await open().preview(request),
      await api.apply({...renew,operationId,digest})]) assert.equal(result.status,"UNKNOWN");
  assert.deepEqual(readdirSync(join(root,".git")).filter(n=>n.startsWith("planstage-core-")),[]);
  assert.deepEqual(files.map(path=>readFileSync(path)),before);
  renameSync(join(root,".git"),join(dir,"new-git"));
  assert.deepEqual(ready(await api.read({id,action:"registry"})).registry.entries,[lease]);
});

test("12. Унаследованный openSpec и скрытая привязка направляют запись в указанный store",async t=>{
  const {pkg,options,put,path,root,request}=await catalog(t);
  const external=await catalog(t);
  put("openspec/config.yaml","store: team\n");
  external.put(".openspec-store/store.yaml","version: 1\nid: team\n");
  const openSpec={store:{id:"team",path:external.root}};
  const projectBinding={...options.projectBinding,store:external.root,storeId:"team"};
  class Host {
    get root(){return root;}
    get openSpec(){return openSpec;}
    get project(){return "store";}
    get actor(){return options.actor;}
  }
  const host=Object.defineProperty(new Host(),"projectBinding",{value:projectBinding});
  const plain=pkg.createPlanStageCore({...options,projectBinding,openSpec});
  ready(await plain.preview(request));
  const client=pkg.createPlanStageCore(host);
  const draft=await call(client,request);
  assert.equal(draft.stamp.store,"team");
  assert.ok(existsSync(join(external.root,path,"stages.yaml")));
  assert.equal(existsSync(join(root,path,"stages.yaml")),false);
  ready(await client.read({action:"status",id:request.id}));
  external.put(".openspec-store/store.yaml","version: 1\nid: wrong\n");
  for(const api of [plain,client]) assert.notEqual((await api.read({action:"status",id:request.id})).status,"READY");
});
