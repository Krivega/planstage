import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {join} from "node:path";
import {syncBuiltinESMExports} from "node:module";
import {installedModule} from "../helpers/openspec.mjs";
import {call,catalog,ready,snapshot} from "../helpers/core-public.mjs";

import {temp,manifest} from "../helpers/packed.mjs";
import {profile,hash} from "../helpers/registry-client.mjs";
const {localRevisionSource}=await installedModule("kernel/store");
const {createStateClient}=await installedModule("kernel/revisions");
const {digest}=await installedModule("kernel/hash");

const {readLocal,checkLocalId}=await installedModule("application/core-registry-local");

const {bind}=await installedModule("application/core");
const {readCore}=await installedModule("application/core-read");
const {refusalOf}=await installedModule("kernel/refusal");
const list={action:"list"};
const mode={localOnly:true};
const config={
  coordination:{registry:"local",exclusivity:"task"},
  defaults:{execution:{dependency:"delivered"},checks:{policy:"explicit"},
    delivery:{strategy:"stage",provider:"gitlab",target:"trunk",server:"git.north.example"}},
  constraints:{execution:{byDeliveryStrategy:{stage:{dependency:"delivered",stageDependency:"delivered"}}},
    delivery:{target:"trunk",server:"git.north.example"}},
};

async function outcome(work) {
  try {return await work();}
  catch(error) {if(refusalOf(error)) return refusalOf(error);throw error;}
}

test("local only during config swap",async t=>{
  const {root,options,policy}=await fixture(t);
  const yaml=join(root,".planstage/core.yaml");
  const local=fs.readFileSync(yaml,"utf8");
  const shared=JSON.parse(local);
  shared.coordination.registry="shared";
  const {readFileSync,writeFileSync}=fs;
  let swapped=false;
  fs.readFileSync=(path,...args)=>{
    const bytes=readFileSync(path,...args);
    if(!swapped && path===yaml) {
      swapped=true;
      writeFileSync(yaml,JSON.stringify(shared));
    }
    return bytes;
  };
  let openSqlite=0,network=0,writes=0;
  // configuredSqlite берёт адрес до открытия базы, даже когда установка отсутствует.
  const env=process.env;
  process.env=new Proxy(env,{get(target,key) {
    if(key==="PLANSTAGE_REGISTRY_DIR") {openSqlite++;return;}
    return target[key];
  }});
  fs.writeFileSync=(...args)=>{writes++;return writeFileSync(...args);};
  syncBuiltinESMExports();
  try {
    const section=await readLocal(root,policy);
    assert.ok(swapped);
    assert.equal(section.reasons[0].code,"PROJECT_CHANGED");
    const run=extra=>outcome(()=>bind({root,actor:options.actor,projectBinding:options.projectBinding,...extra},
      list,"read",undefined,()=>{},mode));
    const result=await run({projectBinding:{...options.projectBinding,projectHash:hash(JSON.stringify(shared))}});
    assert.equal(result.reasons[0].code,"LOCAL_REQUIRED");
    writeFileSync(yaml,local);
    for(const extra of [{source:{read(){network++;}}},{observe(){network++;}},{identify(){network++;}},
      {extensions:{get migration(){network++;}}},{shared:true}])
      assert.equal((await run(extra)).reasons[0].code,"LOCAL_REQUIRED");
    assert.deepEqual([openSqlite,network,writes],[0,0,0]);
  } finally {
    Object.assign(fs,{readFileSync,writeFileSync});
    syncBuiltinESMExports();
    process.env=env;
  }
});

test("unobservable id",async t=>{
  const {root,policy,options,api,open,request,id}=await fixture(t);
  await call(api,request);
  const observe=scope=>scope.id===id?{status:"BLOCKED"}:{};
  const ordinary=ready(await open({observe}).read(list));
  assert.deepEqual(ordinary.plans,[]);
  assert.equal(ordinary.setup,undefined);
  const bound=ready(await bind(options,list,"read",undefined,undefined,mode)).value;
  const result=await outcome(()=>readCore({...bound,observe},list));
  assert.equal(result.status,"UNKNOWN");
  assert.doesNotMatch(JSON.stringify(result),/add-catalog|count/);

  // В личном пути наблюдатель недопустим. Воспроизводим потерю
  // удостоверения только на проверке записи, сохраняя доступ к проекту.
  const {readdirSync}=fs;
  let deny=false,denied=0;
  fs.readdirSync=(path,...args)=>{
    if(path===join(root,"openspec/changes")) deny=true;
    return readdirSync(path,...args);
  };
  syncBuiltinESMExports();
  const clone=globalThis.structuredClone;
  t.mock.method(globalThis,"structuredClone",(value,...args)=>{
    if(deny && value?.source==="local") {
      deny=false;
      denied++;
      return {...clone(value),revoked:true};
    }
    return clone(value,...args);
  });
  try {
    const section=await readLocal(root,policy);
    assert.equal(section.status,"UNKNOWN");
    assert.equal(section.rows,undefined);
    assert.doesNotMatch(JSON.stringify(section),/add-catalog|count/);
    const conflict=await checkLocalId(root,policy,id);
    assert.equal(conflict,"unknown");
    assert.equal(await checkLocalId(root,policy,"other"),"unknown");
    assert.equal(denied,3);
  } finally {fs.readdirSync=readdirSync;syncBuiltinESMExports();}
});

async function fixture(t) {
  const f=await catalog(t,config);
  const {root,options,api}=f;
  const policy={...profile("north").policy,project:"store",store:"main",coreVersions:[manifest.version],
    projectHash:options.projectBinding.projectHash,policyHash:ready(await api.read({action:"settings"})).policy.policyHash};
  const {project,store,policyHash}=policy;
  const state=createStateClient({root,project,store,policyHash,coordination:config.coordination});
  return {...f,policy,source:localRevisionSource(root,{project,store}),state};
}

test("Отсутствие журнала, подтверждённая пустота и неподключённый документ различаются",async t=>{
  const {root,policy,state,id}=await fixture(t);
  const before=snapshot(root);
  const absent=await readLocal(root,policy);
  assert.equal(absent.status,"UNKNOWN");
  assert.equal(absent.reasons[0].code,"LOCAL_REGISTRY_MISSING");
  assert.equal(await checkLocalId(root,policy,id),"unknown");
  assert.deepEqual(snapshot(root),before);
  ready(await state.setPolicy(0,policy.policyHash,{}));
  assert.deepEqual(ready(await readLocal(root,policy)).rows,[]);
  assert.equal(await checkLocalId(root,policy,id),"free");
  assert.equal(await checkLocalId(root,policy,"../x"),"unknown");
  fs.rmSync(join(root,"openspec"),{recursive:true});
  assert.equal((await readLocal(root,policy)).reasons[0].code,"OPENSPEC_ROOT_MISSING");
  assert.equal(await checkLocalId(root,policy,id),"unknown");
});

test("Настройки, привязка и обязательные ограничения сверяются с декларацией",async t=>{
  const {root,id,policy,state,put}=await fixture(t);
  ready(await state.setPolicy(0,policy.policyHash,{}));
  for(const candidate of [undefined,{...policy,project:"other"},{...policy,store:"other"},
    {...policy,policyHash:"0".repeat(64)},{...policy,projectHash:"0".repeat(64)},{...policy,coreVersions:["0.0.0"]},
    ...[{target:"other"},{server:"git.other.example"},{strategy:"plan"},{stageDependency:"done"}]
      .map(change=>({...policy,delivery:{...policy.delivery,...change}}))]) {
    const result=await readLocal(root,candidate);
    assert.notEqual(result.status,"READY");
    assert.equal(result.rows,undefined);
    assert.equal(await checkLocalId(root,candidate,id),"unknown");
  }
  const link=join(temp,"linked-root");
  fs.symlinkSync(root,link);
  for(const dir of [link,root+"/openspec",root+"/.","."])
    assert.notEqual((await readLocal(dir,policy)).status,"READY");
  put("openspec/config.yaml","store: elsewhere\n");
  assert.notEqual((await readLocal(root,policy)).status,"READY");
  put("openspec/config.yaml","schema: spec-driven\n");
  put(".planstage/core.yaml",JSON.stringify({version:4,project:"store",...config,language:"ru"}));
  assert.equal((await readLocal(root,policy)).reasons[0].code,"PROJECT_CHANGED");
});

test("Резерв и история подтверждаются без записи часов в обоих деревьях одного клона",async t=>{
  const {root,id,policy,git,api,unit,request,source}=await fixture(t);
  const draft=await call(api,request);
  const {stamp}=await call(api,{id,action:"activate",expected:draft.stamp});
  const {lease}=await call(api,{id,unit,action:"claim",expected:stamp});
  git("add",".planstage/core.yaml","openspec");
  git("-c","user.name=t","-c","user.email=t@example.org","commit","-qm","fixture");
  const peer=fs.realpathSync(fs.mkdtempSync(join(temp,"peer-")));
  git("worktree","add","--quiet","--detach",peer);
  const common=join(root,".git");
  const {dev,ino,birthtimeNs}=fs.lstatSync(common,{bigint:true});
  const sourceId=hash(JSON.stringify([common,String(dev),String(ino),String(birthtimeNs)]));
  const before=snapshot(common);
  for(const path of [root,peer]) {
    const section=ready(await readLocal(path,policy));
    assert.deepEqual(section.rows,[{
      key:{kind:"local",project:"store",store:"main",id,generation:1,sourceId},state:"active",stamp,
      archived:false,leases:[{unit,owner:"alice",expiresAt:lease.expiresAt}],
      history:["prepare","activate"].map(type=>({type,subject:id,actor:"alice"})),nextAction:"history",
    }]);
    assert.equal(await checkLocalId(path,policy,id),"occupied");
    assert.equal(await checkLocalId(path,policy,"new-id"),"free");
  }
  assert.deepEqual(snapshot(common),before);
  const saved=source.read();
  const changed=structuredClone(saved.state);
  changed.registry.entries[0].expected.intent="0".repeat(64);
  changed.registryDigest=digest(changed.registry);
  fs.writeFileSync(source.file,JSON.stringify({state:changed,checksum:digest(changed)}));
  assert.equal((await readLocal(root,policy)).status,"UNKNOWN");
  assert.equal(await checkLocalId(root,policy,id),"unknown");
  fs.writeFileSync(source.file,JSON.stringify(saved));
  t.mock.method(Date,"now",()=>lease.expiresAt);
  assert.deepEqual(ready(await readLocal(root,policy)).rows[0].leases,[]);
  const other=await fixture(t);
  assert.equal((await readLocal(other.root,policy)).status,"UNKNOWN");
  assert.equal(await checkLocalId(other.root,policy,id),"unknown");
});

test("Личный team- ID из архива остаётся занят, даже когда появился новый документ",async t=>{
  const {root,policy,path,open,request,put}=await fixture(t);
  const id="team-catalog";
  fs.renameSync(join(root,path),join(root,"openspec/changes",id));
  const api=open({archiveFacts:{required:false}});
  const draft=await call(api,{...request,id});
  const cancelled=await call(api,{action:"cancel",id,expected:draft.stamp,reason:"Отмена"});
  await call(api,{action:"archive",id,expected:cancelled.stamp});
  put("openspec/changes/"+id+"/tasks.md","- [ ] 1.1 New\n");
  const before=snapshot(root);
  const {rows}=ready(await readLocal(root,policy));
  assert.deepEqual(rows.map(row=>[row.key.id,row.key.generation,row.archived,row.state]),[[id,1,true,"cancelled"]]);
  assert.equal(await checkLocalId(root,policy,id),"occupied");
  assert.deepEqual(snapshot(root),before);
});

test("Смена версии повторяет весь список один раз и запрещает подтверждать отсутствие ID",async t=>{
  const {root,policy,source,state}=await fixture(t);
  ready(await state.setPolicy(0,policy.policyHash,{}));
  const readdir=fs.readdirSync;
  let changes=0,reads=0;
  fs.readdirSync=(path,...args)=>{
    if(path===join(root,"openspec/changes") && ++reads<=changes) {
      const row=source.read();
      row.state.version++;
      assert.ok(source.compareAndSwap(row.checksum,{state:row.state,checksum:digest(row.state)}));
    }
    return readdir(path,...args);
  };
  syncBuiltinESMExports();
  try {
    changes=1;
    ready(await readLocal(root,policy));
    assert.equal(reads,2);
    reads=0;
    assert.equal(await checkLocalId(root,policy,"new-id"),"unknown");
    reads=0;
    changes=3;
    const result=await readLocal(root,policy);
    assert.equal(reads,2);
    assert.equal(result.status,"UNKNOWN");
    assert.equal(result.reasons[0].code,"STALE_PROJECT");
    assert.equal(result.rows,undefined);
  } finally {fs.readdirSync=readdir;syncBuiltinESMExports();}
});

test("Повреждение журнала и осиротевшая регистрация не подтверждают свободный ID",async t=>{
  const {root,policy,id,api,request,source}=await fixture(t);
  await call(api,request);
  const row=source.read();
  delete row.state.changes[id];
  fs.writeFileSync(source.file,JSON.stringify(row));
  assert.equal((await readLocal(root,policy)).status,"UNKNOWN");
  row.checksum=digest(row.state);
  fs.writeFileSync(source.file,JSON.stringify(row));
  assert.equal(await checkLocalId(root,policy,id),"unknown");
  const result=await readLocal(root,policy);
  assert.equal(result.status,"UNKNOWN");
  assert.doesNotMatch(JSON.stringify(result),/add-catalog|count/);
});

test("Локальная привязка требует доверенный projectBinding",async t=>{
  const {root,options}=await fixture(t);
  const local=await bind({root,actor:options.actor},list,"read",undefined,undefined,mode);
  assert.notEqual(local.status,"READY");
});

test("Явное хранилище main нельзя выдать за локальный каталог",async t=>{
  const {root,options,open,request,policy,put,id}=await fixture(t);
  put(".openspec-store/store.yaml","version: 1\nid: main\n");
  const api=open({openSpec:{store:{id:"main",path:root}},projectBinding:{...options.projectBinding,storeId:"main"}});
  await call(api,request);
  fs.rmSync(join(root,".openspec-store"),{recursive:true});
  const section=await readLocal(root,policy);
  assert.notEqual(section.status,"READY");
  assert.equal(section.rows,undefined);
  assert.equal(await checkLocalId(root,policy,id),"unknown");
});

test("Сверка с журналами выявляет утрату события, замену, дубль и пропуск выдачи",async t=>{
  const {root,id,policy,api,unit,request,source}=await fixture(t);
  const draft=await call(api,request);
  const {stamp:expected}=await call(api,{id,action:"activate",expected:draft.stamp});
  await call(api,{id,unit,action:"claim",expected});
  const original=source.read().state.registry.entries[0];
  const {lease}=await call(api,{id,unit,action:"renew",expected});
  const before=source.read();
  const valid=ready(await readLocal(root,policy));
  assert.equal(valid.rows[0].leases[0].expiresAt,lease.expiresAt);
  for(const damage of [
    state=>state.changes[id].events.pop(),
    state=>state.registry.entries.splice(0),
    state=>state.registry.entries.push(state.registry.entries[0]),
    state=>state.registry.entries.splice(0,1,original),
  ]) {
    const state=structuredClone(before.state);
    damage(state);
    state.registryDigest=digest(state.registry);
    fs.writeFileSync(source.file,JSON.stringify({state,checksum:digest(state)}));
    assert.equal((await readLocal(root,policy)).status,"UNKNOWN");
    assert.equal(await checkLocalId(root,policy,id),"unknown");
  }
  fs.writeFileSync(source.file,JSON.stringify(before));
  await call(api,{id,unit,action:"release",expected});
  assert.deepEqual(ready(await readLocal(root,policy)).rows[0].leases,[]);
});

test("Смена версии при заключительной проверке настроек не подтверждает выдачу",async t=>{
  const {root,policy,state,source}=await fixture(t);
  ready(await state.setPolicy(0,policy.policyHash,{}));
  const {readFileSync}=fs;
  let changed=0;
  fs.readFileSync=(path,...args)=>{
    const value=readFileSync(path,...args);
    if(path===join(root,".planstage/core.yaml") && ++changed%4===0) {
      const row=source.read();
      row.state.version++;
      assert.ok(source.compareAndSwap(row.checksum,{state:row.state,checksum:digest(row.state)}));
    }
    return value;
  };
  syncBuiltinESMExports();
  try {
    assert.equal(await checkLocalId(root,policy,"new-id"),"unknown");
    assert.equal(changed,4);
  } finally {fs.readFileSync=readFileSync;syncBuiltinESMExports();}
});

test("Установленное намерение и подготовка видны без восстановления",async t=>{
  const {root,policy,state,id,source}=await fixture(t);
  const {snapshotEntries,coreEvent}=await installedModule("kernel/revisions");
  const expected=ready(await state.lookup({project:"store",store:"main",id})).value;
  const materials={before:{},after:{},choice:{}};
  const snapshot=ready(await state.saveSnapshot(materials)).value;
  const op={operationId:"registration",digest:digest("registration")};
  const files={snapshot,...snapshotEntries(materials)};
  const stamp=ready(await state.register({...op,expected,...files,intent:digest(id)})).value;
  assert.equal(ready(await readLocal(root,policy)).rows[0].state,"preparing");
  const prepare={...op,expected:stamp};
  const draft=ready(await state.commit(prepare,[coreEvent(prepare,"prepare","alice")])).value;
  const activate={expected:draft,operationId:"activation",digest:digest("activation"),effect:{...files,external:true}};
  ready(await state.start(activate,[coreEvent(activate,"activate","alice")]));
  const before=source.read();
  assert.equal(ready(await readLocal(root,policy)).rows[0].state,"draft");
  assert.equal(await checkLocalId(root,policy,id),"occupied");
  assert.deepEqual(source.read(),before);
  const damaged=structuredClone(before.state);
  damaged.changes={};
  damaged.registrations={};
  damaged.plan=Object.fromEntries(Object.entries(damaged.plan).filter(([,row])=>row.phase==="external"));
  fs.writeFileSync(source.file,JSON.stringify({state:damaged,checksum:digest(damaged)}));
  assert.equal((await readLocal(root,policy)).status,"UNKNOWN");
  assert.equal(await checkLocalId(root,policy,"other"),"unknown");
});

test("Отказ Core при проверке условий CI исключает выдачу резервов",async t=>{
  const {root,policy,api,request,id,open,put}=await fixture(t);
  const delivery={...config.defaults.delivery,jobs:["build"]};
  request.graph.settings={delivery};
  const {operationId,ci}=await api.preview(request);
  await call(api,{...request,operationId,ciConfirmation:ci.digest});
  const saved=ready(await api.read({action:"status",id}));
  const settings=structuredClone({version:4,project:"store",...config});
  settings.constraints.delivery.provider="gitlab";
  const raw=JSON.stringify(settings);
  put(".planstage/core.yaml",raw);
  const updated=open({projectBinding:undefined,acceptedPolicy:{policyHash:saved.policyHash,coordination:config.coordination}});
  await call(updated,{action:"policy",expectedVersion:saved.projectVersion});
  const fresh=open({projectBinding:undefined});
  const proof=ready(await fresh.read({action:"settings"})).policy;
  const refusal=await fresh.read({action:"registry",id});
  assert.equal(refusal.reasons[0].code,"CORE_POLICY_MIGRATION_REQUIRED");
  const current={...policy,projectHash:hash(raw),policyHash:proof.policyHash};
  const section=await readLocal(root,current);
  assert.notEqual(section.status,"READY");
  assert.equal(await checkLocalId(root,current,id),"unknown");
});
