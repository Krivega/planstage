import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {cpSync,existsSync,mkdirSync,rmdirSync,unlinkSync,readFileSync,readdirSync,renameSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {call,ready} from "../helpers/core-public.mjs";
import {clones} from "../helpers/core-clones.mjs";
import {bin} from "../helpers/packed.mjs";

async function moved(t,withConsumer=false,bound=false) {
  const f=await clones(t,{registry:"local",exclusivity:"task"});
  const {request,root,id,unit,git,pkg,env}=f;
  if(withConsumer) {
    request.graph.units.push({id:"T-02",kind:"stage",dependsOn:[unit],paths:["src/b"],criterion:"Check"});
    f.put(f.path+"tasks.md",f.original+"- [ ] 1.2 Проверить результат API\r\n");
  }
  if(bound) {
    f.put(".openspec-store/store.yaml","version: 1\nid: team\n");
    f.put("openspec/config.yaml","schema: spec-driven\n");
    f.options.openSpec={store:{id:"team",path:root}};
    f.options.projectBinding.storeId="team";
    f.options.extensions=pkg.createExtensions({required:["guard"],modules:[
      {kind:"report",id:"guard",version:"1",apiVersion:1,capabilities:["summarize"],invoke:()=>({status:"READY"})}
    ]});
  }
  const open=()=>f.open();
  const api=open();
  const draft=await call(api,request);
  const {stamp:expected}=await call(api,{id,action:"activate",expected:draft.stamp});
  await call(api,{action:"claim",id,unit,expected});
  const begun=await call(api,{action:"begin",id,unit,expected});
  const done=await call(api,{action:"finish",id,unit,expected:begun.stamp});
  const history=ready(await api.read({action:"history",id}));
  git("add","openspec");
  git("-c","user.name=t","-c","user.email=t@example.org","commit","-qm","finished");
  const sibling=join(env.HOME,"sibling");
  git("worktree","add","--quiet","--detach",sibling);
  const dir=join(root,".git"),old=join(env.HOME,"old");
  renameSync(dir,old);
  cpSync(old,dir,{recursive:true});
  const name=readdirSync(dir).find(file=>/^planstage-core-[a-f0-9]{64}$/.test(file));
  const bytes=()=>[join(dir,name,"project.json"),join(dir,name,"clock"),join(dir,name+".registered")].map(p=>readFileSync(p));
  const original=bytes();
  const other=bound?open():pkg.createPlanStageCore({...f.clients[1],root:sibling});
  for(const client of [open(),other]) {
    const result=await client.read({action:"status",id});
    assert.equal(result.status,"UNKNOWN");
    assert.equal(result.reasons[0].code,"STATE_UNAVAILABLE");
  }
  return {...f,open,done,other,history,bytes,original};
}

test("Локальная перепривязка из установленного CLI сохраняет завершения в обоих деревьях",async t=>{
  const {root,env,id,unit,other,open,done,history,bytes,original}=await moved(t);
  const token="a".repeat(64);
  function run(args,input,session=token) {
    const child=spawnSync(process.execPath,[bin,"core","local-rebind",...args,"--json"],{
      cwd:root,env:{...env,PLANSTAGE_SESSION:session},encoding:"utf8",input:JSON.stringify(input),timeout:30000
    });
    assert.ok(child.stdout,child.stderr);
    assert.ok(!child.stdout.includes(token));
    const r=JSON.parse(child.stdout);
    if(r.help) {assert.equal(child.status,0);return r;}
    assert.equal(child.status,{READY:0,BLOCKED:1,UNKNOWN:2}[r.status]);
    return r;
  }
  assert.ok(run(["--help"],{}).help.includes("local-rebind"));
  const view=ready(run(["--preview"],{}));
  assert.ok(view.warning.includes("актуальность"));
  assert.equal(view.project,"store");
  assert.equal(view.store,"main");
  assert.deepEqual(view.plans,[{id,generation:1,revision:1,status:"active"}]);
  assert.match(view.digest,/^[0-9a-f]{64}$/);
  assert.equal(existsSync(view.backup),false);
  const apply={digest:view.digest,confirm:true};
  for(const invalid of [
    run(["--preview"],{},""),run(["--apply"],{digest:view.digest}),run(["--apply"],apply,"b".repeat(64)),
    run(["--preview"],{mode:"apply",...apply}),run([],apply),run(["--apply"],{...apply,root})
  ]) assert.notEqual(invalid.status,"READY");
  assert.deepEqual(bytes(),original);
  const result=ready(run(["--apply"],apply));
  assert.equal(result.backup,view.backup);
  assert.deepEqual(readFileSync(join(result.backup,"project.json")),original[0]);
  assert.deepEqual(bytes()[0],original[0]);
  assert.notDeepEqual(bytes()[2],original[2]);
  for(const client of [open(),other]) {
    const status=ready(await client.read({action:"status",id}));
    assert.deepEqual(status.stamp,done.stamp);
    assert.equal(status.progress[unit],"done");
    assert.deepEqual(ready(await client.read({action:"history",id})),history);
  }
  const closed=await call(open(),{action:"complete",id,expected:done.stamp});
  assert.deepEqual(ready(await other.read({action:"receipt",id})).receipt,closed.receipt);
  assert.notEqual(run(["--apply"],apply).status,"READY");
});

test("Публичная библиотека сверяет источник, локальный сеанс и конфигурацию заново",async t=>{
  const {root,pkg,options,bytes,original,request,open,done,id,unit}=await moved(t,true);
  const preview={mode:"preview"};
  const rebind=pkg.rebindLocalRegistry;
  assert.equal(typeof rebind,"function");
  const view=ready(rebind(options,preview));
  const apply={mode:"apply",digest:view.digest,confirm:true};
  for(const invalid of [{state:undefined},{source:{}},{registry:{}},{acceptedPolicy:{}},{shared:true},{identify:()=>options.actor},
    {actor:{...options.actor,revoked:true}},{actor:{...options.actor,expiresAt:"2000-01-01T00:00:00Z"}},{actor:undefined},{actor:{...options.actor,source:"gitlab"}},
    {actor:{...options.actor,session:"other"}},{project:"other"}]) {
    assert.notEqual(rebind({...options,...invalid},apply).status,"READY");
  }
  const inherited=session=>({...options,actor:Object.create({...options.actor,session})});
  assert.notEqual(rebind(inherited("session-1"),preview).status,"READY");
  for(const opt of [{identityServer:"server"},{identitySource:"local"}])
    assert.notEqual(rebind({...options,...opt},preview).status,"READY");
  const marker=join(root,".openspec-store");
  mkdirSync(marker);
  assert.notEqual(rebind(options,preview).status,"READY");
  const metadata=join(marker,"store.yaml"),yaml=join(root,"openspec/config.yaml");
  const saved=existsSync(yaml)?readFileSync(yaml):null;
  writeFileSync(yaml,"schema: spec-driven\n");
  writeFileSync(metadata,"version: 1\nid: main\n");
  const named={...options,openSpec:{store:{id:"main",path:root}},projectBinding:{...options.projectBinding,storeId:"main"}};
  assert.notEqual(rebind(named,preview).status,"READY");
  unlinkSync(metadata);
  if(saved) writeFileSync(yaml,saved);
  else unlinkSync(yaml);
  rmdirSync(marker);
  for(const name of ["config.yml","config.yaml"]) {
    const file=join(root,"openspec",name);
    const before=existsSync(file)?readFileSync(file):null;
    writeFileSync(file,"store: team\n");
    assert.notEqual(rebind(options,preview).status,"READY");
    if(before) writeFileSync(file,before);
    else unlinkSync(file);
  }
  const path=join(root,".planstage/core.yaml"),config=readFileSync(path,"utf8");
  writeFileSync(path,config+"\n");
  assert.notEqual(rebind({root,actor:options.actor},apply).status,"READY");
  writeFileSync(path,config);
  assert.deepEqual(bytes(),original);
  ready(rebind(options,apply));
  assert.equal(rebind(options,preview).status,"BLOCKED");
  const units=request.graph.units.map(u=>u.id===unit?u:{...u,criterion:"Check API"});
  const revised=await call(open(),{action:"revise",id,expected:done.stamp,graph:{units}});
  assert.equal(revised.stamp.revision,2);
  assert.equal(ready(await open().read({action:"status",id})).progress[unit],"done");
  const dir=join(root,".git"),old=join(root,".previous-git");
  renameSync(dir,old);
  cpSync(old,dir,{recursive:true});
  assert.equal(ready(rebind(options,preview)).plans[0].revision,2);
});

test("Перепривязка сохраняет выбранное хранилище и заново проверяет обязательные модули клиента",async t=>{
  const {root,pkg,options,bytes,original,open,id}=await moved(t,false,true);
  const {extensions}=options;
  const view=ready(pkg.rebindLocalRegistry(options,{mode:"preview"}));
  assert.equal(view.store,"team");
  const input={mode:"apply",digest:view.digest,confirm:true};
  const file=join(root,".openspec-store/store.yaml"),prior=readFileSync(file);
  writeFileSync(file,"version: 1\nid: other\n");
  assert.notEqual(pkg.rebindLocalRegistry(options,input).status,"READY");
  writeFileSync(file,prior);
  ready(extensions.disable("guard",extensions.disable("guard").digest));
  assert.equal(pkg.rebindLocalRegistry(options,input).reasons[0].code,"EXTENSION_REQUIRED");
  assert.deepEqual(bytes(),original);
  ready(extensions.enable("guard",extensions.enable("guard").digest));
  ready(pkg.rebindLocalRegistry(options,input));
  assert.equal(ready(await open().read({id,action:"status"})).stamp.store,"team");
});

test("Отказ при действующем резерве возвращает версию публичного ответа без журнала",async t=>{
  const {root,env,request,options,open,pkg,id,unit}=await clones(t,{registry:"local"});
  const api=open();
  const draft=await call(api,request);
  const {stamp:expected}=await call(api,{id,action:"activate",expected:draft.stamp});
  await call(api,{action:"claim",id,unit,expected});
  const dir=join(root,".git"),old=join(env.HOME,"old");
  renameSync(dir,old);
  cpSync(old,dir,{recursive:true});
  const refused=pkg.rebindLocalRegistry(options,{mode:"preview"});
  assert.equal(refused.reasons[0].code,"ACTIVE_RESERVATION");
  assert.equal(refused.version,1);
  assert.deepEqual(Object.keys(refused).sort(),["nextActions","reasons","status","version"]);
});
