import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import child from "node:child_process";
import {syncBuiltinESMExports} from "node:module";
import {join} from "node:path";
import {installedModule,temporaryProject} from "../helpers/openspec.mjs";

const {coveragePlan,runCoverage}=await installedModule("application/core-extension-results");
const {digest,sha256}=await installedModule("kernel/hash");

function fixture(t) {
  const {root,git,commit,env}=temporaryProject(t);
  const write=(path,data)=>fs.writeFileSync(join(root,path),data);
  write(".gitignore","hidden\n");
  write("a","first");
  write("b","second");
  write("hidden","ignored");
  git("add","a","b",".gitignore");
  commit("-qm","base");
  write("c","untracked");
  const conflict=()=>{
    const blob=git("rev-parse","HEAD:b");
    child.execFileSync("git",["update-index","--index-info"],{cwd:root,env,
      input:"0 "+blob+"\tb\n100644 "+blob+" 2\tb\n"});
  };
  const units=["a","b","hidden","c","all"].map(id=>({id,paths:id==="all"?[]:[id]}));
  const checks=units.map(({id})=>({id,type:"lint",unit:id}));
  const graph={units,settings:{checks:{policy:"explicit"}}};
  const stamp={project:"p",store:"main",id:"catalog",generation:1,policyRevision:1,
    revision:1,stateVersion:1,intent:digest(graph)};
  const plan={stamp,effective:{graph,obligations:{checks}},facts:{}};
  const runners=Object.fromEntries(checks.map(({id})=>[id,{version:"v1",run(){}}]));
  const read=(selection=checks)=>coveragePlan({...plan,effective:{graph,obligations:{checks:selection}}},
    {root,runners,actor:{id:"alice"}}).facts.checkInputs;
  return {root,read,git,commit,write,conflict,runners,checks,plan};
}

// Считаем реальные запуски Git или меняем рабочую копию сразу после чтения файла.
function observe(module,name,after,read) {
  const original=module[name];
  try {
    module[name]=(...args)=>{
      const result=original(...args);
      after(...args);
      return result;
    };
    syncBuiltinESMExports();
    return read();
  } finally {module[name]=original;syncBuiltinESMExports();}
}

test("Входы пяти проверок совпадают с одиночными при двух чтениях перечней Git",t=>{
  const {read,checks,conflict,write}=fixture(t);
  const singles=Object.assign({},...checks.map(check=>read([check])));
  let launches=0;
  const inputs=observe(child,"spawnSync",cmd=>{if(cmd==="git") launches++;},read);
  assert.deepEqual(inputs,singles);
  for(const [path,data] of [["a","first"],["b","second"],["hidden","ignored"],["c","untracked"]])
    assert.equal(inputs[path].result,digest({work:digest([[path,0,sha256(data)]]),sources:[]}));
  assert.ok(inputs.all.key);
  write("hidden","changed");
  const next=read();
  assert.notEqual(next.hidden.key,inputs.hidden.key);
  assert.equal(next.all.key,inputs.all.key);
  conflict();
  const blocked=read();
  assert.equal(blocked.b.key,undefined);
  assert.equal(blocked.all.key,undefined);
  assert.equal(blocked.a.key,inputs.a.key);
  assert.ok(launches>0 && launches<=12,"Git: "+launches);
});

test("Изменения HEAD, индекса или неотслеживаемых путей во время расчёта лишают группу ключей",t=>{
  const {read,root,git,commit,write}=fixture(t);
  for(const change of [()=>git("switch","-qc","branch"),()=>commit("-qm","new","--allow-empty"),()=>git("add","c"),()=>write("new","file")]) {
    let changed=false;
    const inputs=observe(fs,"readFileSync",path=>{
      if(!changed && path===join(root,"a")) {changed=true;change();}
    },read);
    assert.ok(changed);
    assert.ok(Object.values(inputs).every(input=>!input.key));
    assert.ok(Object.values(read()).every(input=>input.key));
  }
});

test("Геттер исполнителя не может скрыть временный конфликт в его области",t=>{
  const {read,git,runners,conflict}=fixture(t);
  let reads=0;
  Object.defineProperty(runners.b,"targets",{get(){reads++;conflict();}});
  Object.defineProperty(runners.hidden,"targets",{get(){git("reset","-q","HEAD","--","b");}});
  const inputs=read();
  assert.equal(reads,1);
  assert.equal(inputs.b.key,undefined);
  assert.ok(inputs.a.key && inputs.hidden.key && inputs.all.key);
});

test("Пересекающиеся области перечитывают байты даже при прежнем списке Git",t=>{
  const {root,read,write}=fixture(t);
  const before=read();
  const {atime,mtime}=fs.statSync(join(root,"a"));
  const inputs=observe(fs,"readFileSync",path=>{
    if(path===join(root,"a")) {write("a","other");fs.utimesSync(path,atime,mtime);}
  },read);
  assert.equal(inputs.a.key,before.a.key);
  assert.notEqual(inputs.all.key,before.all.key);
  assert.equal(inputs.all.key,read().all.key);
});

test("Один доступный исполнитель среди пяти не требует второй серии команд Git",t=>{
  const {read,runners}=fixture(t);
  for(const id of ["b","hidden","c"]) delete runners[id];
  runners.all.revoked=true;
  let launches=0;
  const inputs=observe(child,"spawnSync",cmd=>{if(cmd==="git") launches++;},read);
  assert.ok(inputs.a.key);
  assert.equal(inputs.all.key,undefined);
  assert.ok(launches>0 && launches<=6,"Git: "+launches);
});

test("Конфликт, возникший в первом обработчике, блокирует запуск второго",async t=>{
  const {root,plan,runners,conflict}=fixture(t);
  const started=[];
  for(const [id,runner] of Object.entries(runners)) runner.run=()=>{
    started.push(id);
    if(id==="a") conflict();
    return {passed:true,complete:true,observed:"OK"};
  };
  const {decision}=await runCoverage(plan,{root,runners,actor:{id:"alice"},operationId:"test"});
  assert.deepEqual(started,["a","hidden","c"]);
  assert.notEqual(decision.status,"READY");
});

const safePointer=Boolean(fs.constants.O_NOFOLLOW && fs.constants.O_NONBLOCK);

test("Перенаправление .git отзывает общую сверку, без защитных флагов сверяем раздельно",t=>{
  const {root,read,write}=fixture(t);
  const marker=join(root,".git"),one=join(root,"one"),two=join(root,"two");
  fs.renameSync(marker,one);
  fs.cpSync(one,two,{recursive:true});
  write(".git","gitdir: one\n");
  let launches=0;
  const initial=observe(child,"spawnSync",cmd=>{if(cmd==="git") launches++;},read);
  assert.ok(Object.values(initial).every(input=>input.key));
  if(!safePointer) {
    assert.equal(launches,30);
    return;
  }
  let changed=false;
  const inputs=observe(fs,"readFileSync",path=>{
    if(!changed && path===join(root,"a")) {changed=true;write(".git","gitdir: two\n");}
  },read);
  assert.ok(changed);
  assert.ok(Object.values(inputs).every(input=>!input.key));
  assert.ok(Object.values(read()).every(input=>input.key));
});

test("Два доступных входа сохраняют раздельную проверку индекса",t=>{
  const {root,read,runners,conflict}=fixture(t);
  delete runners.c;
  runners.hidden.revoked=true;
  runners.all.targets=[];
  let changed=false;
  const inputs=observe(fs,"readFileSync",path=>{
    if(!changed && path===join(root,"a")) {changed=true;conflict();}
  },read);
  assert.ok(changed);
  assert.ok(inputs.a.key);
  assert.equal(inputs.b.key,undefined);
});

test("Отсутствие путей в результате сохраняет сверку всей копии",async t=>{
  const {root,write}=fixture(t);
  const {resultFingerprint,resultGroup}=await installedModule("application/core-workspace");
  const group=resultGroup();
  const expected=resultFingerprint(root,undefined,[]);
  assert.equal(group.fingerprint(root,undefined,[]),expected);
  write("b","changed");
  assert.notEqual(group.fingerprint(root,null,[]),expected);
  assert.ok(group.current());
});

test("Подмена указателя .git ссылкой при чтении не даёт отпечатка",
  {skip:!safePointer},async t=>{
  const {root,write}=fixture(t);
  const marker=join(root,".git"),backup=join(root,"pointer");
  fs.renameSync(marker,join(root,"data"));
  write(".git","gitdir: data\n");
  const {resultGroup}=await installedModule("application/core-workspace");
  const read=fs.readFileSync;
  let changed=false;
  try {
    fs.readFileSync=(path,...args)=>{
      if(path!==marker || changed) return read(path,...args);
      changed=true;
      fs.renameSync(marker,backup);
      fs.symlinkSync(backup,marker);
      try {return read(path,...args);}
      finally {fs.unlinkSync(marker);fs.renameSync(backup,marker);}
    };
    syncBuiltinESMExports();
    assert.throws(()=>resultGroup().fingerprint(root,["a"],[]));
    assert.ok(changed);
  } finally {fs.readFileSync=read;syncBuiltinESMExports();}
});
