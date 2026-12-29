import test from "node:test";
import assert from "node:assert/strict";
import {Script} from "node:vm";
import {execFileSync,spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {join} from "node:path";
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,writeFileSync} from "node:fs";
import {bin,temp} from "../helpers/packed.mjs";
import {installedModule} from "../helpers/openspec.mjs";
import {hash,now,profile} from "../helpers/registry-client.mjs";
import {codeBlocks} from "../helpers/doc-examples.mjs";
import {catalog,ready,call,snapshot} from "../helpers/core-public.mjs";

function example(page,name,pkg) {
  const path="docs/core"+(page?"-"+page:"")+".ru.md";
  const blocks=codeBlocks(path,"js").filter(js=>js.includes("function "+name+"("));
  assert.equal(blocks.length,1,path+" · "+name);
  const source=blocks[0].replace(/^import (\{[^}]+\}) from 'planstage'/,"const $1 = planstage").replace("export ","");
  return new Script(source+"\n"+name,{filename:path}).runInNewContext({planstage:pkg},
    {contextCodeGeneration:{strings:false,wasm:false}});
}

const clientCommands=()=>codeBlocks("docs/core-clients.ru.md","sh");
const account=()=>realpathSync(mkdtempSync(join(temp,"account ")));

test("P9. Установка из руководства проверяет архив и lock до npm, затем байты установленного дерева",()=>{
  const install=clientCommands().find(block=>block.startsWith("set -eu"));
  assert.ok(install,"Нет примера установки");
  const cwd=account(),version="1.0.0";
  // Одноразовая поставка без сети. Сценарий установки не должен выполниться.
  mkdirSync(join(cwd,"package/bin"),{recursive:true});
  const pkg=JSON.stringify({name:"planstage",version,bin:{planstage:"bin/planstage.mjs"},scripts:{postinstall:"exit 1"},
    dependencies:{"test-dep":version},bundleDependencies:["test-dep"]});
  const dep=JSON.stringify({name:"test-dep",version});
  mkdirSync(join(cwd,"package/node_modules/test-dep"),{recursive:true});
  writeFileSync(join(cwd,"package/node_modules/test-dep/package.json"),dep);
  const cli="throw Error('premature launch')\n";
  writeFileSync(join(cwd,"package/package.json"),pkg);
  writeFileSync(join(cwd,"package/bin/planstage.mjs"),cli);
  execFileSync("tar",["-czf","planstage.tgz","package"],{cwd,env:{PATH:"/usr/bin:/bin",COPYFILE_DISABLE:"1"}});
  const archive=readFileSync(join(cwd,"planstage.tgz"));
  const lock=JSON.stringify({lockfileVersion:3,packages:{
    "":{dependencies:{planstage:"file:planstage.tgz"}},
    "node_modules/planstage":{version,resolved:"file:planstage.tgz",hasInstallScript:true,
      dependencies:{"test-dep":version},bundleDependencies:["test-dep"],
      integrity:"sha512-"+createHash("sha512").update(archive).digest("base64")},
    "node_modules/planstage/node_modules/test-dep":{version,inBundle:true},
  }});
  writeFileSync(join(cwd,"package-lock.json"),lock);
  const npm=process.env.npm_execpath ?? execFileSync("/bin/sh",["-c","command -v npm"],{encoding:"utf8"}).trim();
  let attempt=0;
  const run=(overrides,success=false)=>{
    const prefix=join(cwd,"client "+ ++attempt);
    const env={ACCOUNT:cwd,NODE:process.execPath,NPM_CLI:realpathSync(npm),PREFIX:prefix,VERSION:version,
      ARCHIVE_SHA256:hash(archive),LOCK_SHA256:hash(lock),TREE_SHA256:"0".repeat(64),...overrides};
    const result=spawnSync("/bin/sh",["-c",install],{cwd,env,encoding:"utf8",timeout:30000});
    assert.equal(result.signal,null);
    assert.equal(result.status===0,success,result.stderr);
    return join(prefix,"node_modules");
  };
  for(const field of ["ARCHIVE_SHA256","LOCK_SHA256"])
    assert.ok(!existsSync(run({[field]:"f".repeat(64)})));
  const tree=run({});
  const hidden=readFileSync(join(tree,".package-lock.json"));
  const expected=dependency=>hash(JSON.stringify([
    [".package-lock.json",hash(hidden)],["planstage",null],["planstage/bin",null],
    ["planstage/bin/planstage.mjs",hash(cli)],["planstage/node_modules",null],
    ["planstage/node_modules/test-dep",null],["planstage/node_modules/test-dep/package.json",hash(dependency)],
    ["planstage/package.json",hash(pkg)],
  ]));
  run({TREE_SHA256:expected(dep+" ")});
  const verified=run({TREE_SHA256:expected(dep)},true);
  assert.equal(readFileSync(join(verified,"planstage/bin/planstage.mjs"),"utf8"),cli);
});

test("P9. Доверенный запуск отвергает относительный путь к Node до выполнения файла клона",()=>{
  const launcher=clientCommands().find(block=>block.startsWith("registry()"));
  const cwd=account();
  writeFileSync(join(cwd,"node"),"#!/bin/sh\necho intercepted\n",{mode:0o700});
  const result=spawnSync("/bin/sh",["-c",launcher+"\nregistry status --profile north"],{cwd,encoding:"utf8",
    env:{NODE:"./node",ACCOUNT:cwd,PREFIX:realpathSync(temp)}});
  assert.equal(result.stdout,"");
  assert.equal(result.status,1);
});

test("P9. Доверенный пример API устанавливает только локальные правила, общий список без входа недоступен",async t=>{
  const {pkg}=await catalog(t);
  const install=example("clients","installLocalPolicy",pkg);
  const home=account(),from=join(home,"profile.json");
  const sourceFile=join(home,"install.mjs");
  writeFileSync(sourceFile,codeBlocks("docs/core-clients.ru.md","js").find(js=>js.includes("function installLocalPolicy(")));
  const check=spawnSync(process.execPath,[join(import.meta.dirname,"../../node_modules/typescript/bin/tsc"),
    "--allowJs","--checkJs","--noEmit","--strict","--module","NodeNext","--target","ES2023",sourceFile],
    {cwd:home,encoding:"utf8"});
  assert.equal(check.status,0,check.stdout+check.stderr);
  const value=profile("north"),bytes=JSON.stringify(value);
  writeFileSync(from,bytes,{mode:0o600});
  const {openState}=await installedModule("application/core-registry-state");
  let localCalls=0;
  const unexpected=async()=>{ localCalls++; throw Error("Чтение проекта при установке"); };
  const options={local:{readLocal:unexpected,checkLocalId:unexpected},clock:{now:()=>now,monotonic:()=>performance.now()},
    storage:openState(join(home,".planstage-registry")),confirm:()=>true};
  const source={from,sha256:hash(bytes)};
  assert.deepEqual(ready(await install(options,source)).value,value.policy);
  assert.equal(localCalls,0);
  const commands=clientCommands();
  const launcher=commands.find(block=>block.startsWith("registry()"));
  const list=commands.find(block=>block.startsWith("registry list --scope shared"));
  assert.ok(launcher && list,"Нет примера общего чтения");
  const result=spawnSync("/bin/sh",["-c",launcher+"\n"+list],{cwd:home,encoding:"utf8",
    env:{ACCOUNT:home,NODE:process.execPath,PREFIX:realpathSync(temp),PROFILE:"north"}});
  assert.equal(result.status,2,result.stderr);
  const response=JSON.parse(result.stdout);
  assert.equal(response.status,"UNKNOWN");
  assert.equal(response.shared.reasons[0].code,"PROFILE_MISSING");
  assert.equal(response.partial,true);
});

test("Просмотр навыка и подключения из справочника не создаёт файлов",async t=>{
  const {root,options,pkg,request}=await catalog(t);
  const before=snapshot(root);
  const skill=ready(example("clients","previewSkill",pkg)(root));
  assert.deepEqual(skill.files.map(row=>row.path),[".agents/skills/planstage/SKILL.md"]);
  const change=ready(await example("","previewChange",pkg)(options,request));
  assert.ok(change.diff.some(row=>row.path==="stages.yaml"));
  assert.deepEqual(snapshot(root),before);
});

test("N04 N14 просмотр схемы и условия поставки из руководства доступны клиенту",async t=>{
  const {options,request,pkg,id}=await catalog(t);
  const gitlab=example("configuration","gitLabClient",pkg)(options,{server:"git.example.invalid",project:"store"});
  ready(await gitlab.preview(request));
  const api=example("configuration","deliveryClient",pkg)(options,{main:{preservation:true}});
  const inspect=example("configuration","previewSchema",pkg);
  assert.deepEqual(ready(await inspect(api,"schema: spec-driven\n")).affected,[]);
  request.graph.settings={delivery:{strategy:"stage",provider:"git",target:"main"}};
  const draft=await call(api,request);
  await call(api,{id,action:"activate",expected:draft.stamp});
});

test("P19. Поиск из справочника видит активное изменение и сообщает о неполноте",async t=>{
  const {pkg,api,put}=await catalog(t);
  const search=example("planning","searchChanges",pkg);
  const found=ready(await search(api,"Catalog"));
  assert.equal(found.partial,false);
  assert.ok(found.items.length);
  put("openspec/changes/archive/old/design.md",Buffer.from([255]));
  const partial=ready(await search(api,"Catalog"));
  assert.equal(partial.partial,true);
  assert.ok(partial.unavailable.length);
});

test("R20. Источник правил, русские причины и следующее действие совпадают с CLI",async t=>{
  const {root,run,id,unit,request,pkg,api}=await catalog(t,{coordination:{registry:"local",exclusivity:"task"}});
  const session=example("clients","openSession",pkg)({root});
  t.after(()=>session.close());
  const compare=async(action,input,exit=0)=>{
    const fromApi=await session.read({action,...input});
    const cli=run(["core",action],exit,JSON.stringify(input));
    assert.deepEqual(cli.reasons,fromApi.reasons);
    assert.deepEqual(cli.nextActions,fromApi.nextActions);
    return {cli,fromApi};
  };
  const bad=await compare("context",{id,unit,mode:"full"},1);
  assert.match(bad.cli.reasons[0].message,/Проверьте операцию/);
  const {stamp}=await call(api,request);
  const {cli,fromApi}=await compare("status",{id});
  assert.equal(cli.binding.schema,"spec-driven");
  assert.deepEqual(cli.effective.sources,fromApi.effective.sources);
  assert.deepEqual(cli.effective.obligations.sources,fromApi.effective.obligations.sources);
  await call(api,{id,action:"activate",expected:stamp});
  assert.deepEqual((await compare("next",{id})).cli.nextActions,["claim"]);
  assert.equal(ready(await session.tools({tool:"desktop",mode:"inspect"})).capabilities.execute.available,false);
});

test("P42. Восстановление из статьи сохраняет исходный ключ и различает подготовку и публикацию",async t=>{
  const {pkg,request,open,id,unit}=await catalog(t);
  const recover=example("decisions","recoverPublished",pkg);
  const result="a".repeat(64);
  const api=open({outcomeFacts:{result},publication:{assess:()=>({result})}});
  const {stamp}=await call(api,request);
  const active=await call(api,{id,action:"activate",expected:stamp});
  const {stamp:expected}=await call(api,{id,unit,action:"finish",expected:active.stamp});
  const {operationId,digest,receipt}=await call(api,{id,action:"complete",expected});
  const row={operationId,digest,expected,phase:"external",action:"complete",stage:"published"};
  assert.equal(await recover(api,{...row,phase:"preparing"}),null);
  assert.deepEqual(ready(await recover(api,row)).receipt,receipt);
  assert.deepEqual(ready(await api.read({id,action:"receipt",generation:1})).receipt,receipt);
  assert.notEqual((await recover(api,{...row,digest:"0".repeat(64)})).status,"READY");
});

test("N33. Установленные руководства и навыки отделяют Core от прежних установок",()=>{
  for(const name of ["planstage","plan","planning","implement","review","revise","complete","verify-change"]){
    const text=readFileSync(join(bin,"../../skills",name,"SKILL.md"),"utf8");
    assert.match(text,/OpenSpec/);
    assert.match(text,/v5/);
    assert.doesNotMatch(text,/core (migrate|clients|assign|transfer)\b/);
  }
  for(const name of ["README.md","README.ru.md",...["configuration","agents","verification","continuation","specification","legacy"]
    .map(page=>"guide/"+page+".md")]){
    const text=readFileSync(join(bin,"../..",name),"utf8");
    assert.match(text,/OpenSpec/);
    assert.doesNotMatch(text,/core (migrate|clients|assign|transfer)\b/);
    if(name==="guide/legacy.md"){
      assert.doesNotMatch(text,/используют формат 5/);
      assert.match(text,/формат 6/);
      assert.match(text,/`create` показывает черновик/);
    }
  }
});

for(const action of ["attach","create","propose"])
test("Пример восстановления получает исход "+action+" по сохранённому запросу",async t=>{
  const {api,open,request:attach,pkg}=await catalog(t);
  const request=action==="attach"?attach:{action,id:"clock",goal:"Таймер"};
  const {operationId,digest}=ready(await api.preview(request));
  const saved={...request,operationId,digest};
  const {stamp}=ready(await api.apply(saved));
  const restore=example("","recoverSaved",pkg);
  assert.deepEqual(ready(await restore(open(),saved)).stamp,stamp);
});

test("16. Пример условной поставки из справочника работает при прямой записи",async t=>{
  const [yaml]=codeBlocks("docs/core-configuration.ru.md","yaml").filter(text=>text.includes("byDeliveryStrategy:"));
  const {root,put,pkg,request}=await catalog(t);
  put(".planstage/core.yaml",yaml);
  const api=pkg.createPlanStageCore({root});
  request.graph.settings={delivery:{strategy:"stage",provider:"git",target:"main"}};
  const refusal=await api.preview(request);
  assert.equal(refusal.status,"BLOCKED");
  assert.match(refusal.reasons[0].message,/byDeliveryStrategy.stage.dependency/);
  request.graph.settings.execution={dependency:"delivered"};
  await call(api,request);
});

test("Повторная приёмка по примеру из руководства с установленным пакетом",async t=>{
  const {localResultCase}=await import("../helpers/core-local-result.mjs");
  const {pkg,id,stamp,root,actor,runner,criteria,deliverySource}=await localResultCase(t);
  const options={root,actor,deliverySource,finishFacts:{criteria},archiveFacts:{required:true},
    runners:{"CHECK-Base":runner(actor)}};
  const authors=()=>({authors:["bob","alice"],authorsComplete:true});
  const review=target=>({...target,...authors(),verified:true,revoked:false,remarks:[],
    reviewer:{kind:"chat",id:"auditor"},reportId:"independent",artifact:"reviews/independent",expiresAt:"2099-01-01T00:00:00Z"});
  const check=example("","checkLocalResult",pkg);
  const {request,decision,next,runId,observations}=await check(options,id,stamp,"Base","Consumer",authors,review);
  assert.ok(runId && observations.length);
  assert.equal(runId,decision.runId);
  assert.equal(ready(request).accepted,false);
  assert.equal(ready(decision).accepted,true,JSON.stringify(decision.missing));
  assert.deepEqual(decision.target,request.target);
  assert.equal(ready(next).choice.id,"Consumer");
});
