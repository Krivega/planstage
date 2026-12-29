import {testSource} from "../helpers/core-source.mjs";
import {createHash} from "node:crypto";
import {installedModule,withoutGlobalOpenSpec} from "../helpers/openspec.mjs";
import {catalog,ready,call,snapshot} from "../helpers/core-public.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {delimiter,join,dirname} from "node:path";
import {execFileSync,spawnSync} from "node:child_process";
import {chmodSync,symlinkSync,cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,renameSync,rmSync,unlinkSync,writeFileSync} from "node:fs";
import {pathToFileURL} from "node:url";
import {bin,emptyProject,manifest,legacyProject,temp,projectEnv} from "../helpers/packed.mjs";
import {verifyBuild} from "../helpers/package-fixture.mjs";

test("Дочерний процесс использует временный каталог установки вне рабочего дерева",()=>{
  const {cwd,env}=emptyProject();
  const dir=execFileSync(process.execPath,["-p","require('node:os').tmpdir()"],{cwd,env,encoding:"utf8"}).trim();
  assert.equal(realpathSync(dir),realpathSync(temp));
  assert.equal(dirname(realpathSync(cwd)),realpathSync(dir));
});

test("Core сообщает о недоступном временном каталоге до проверки материалов OpenSpec",async t=>{
  const {root,request,run}=await catalog(t);
  const input=JSON.stringify({id:request.id,graph:request.graph});
  const before=snapshot(root);
  const dirs=[join(temp,"missing-private-dir"),join(temp,"package.json")];
  for(const dir of dirs) for(const args of [["attach","--preview"],["validate"]]) {
    const child=spawnSync(process.execPath,[bin,"core",...args,"--json"],{
      cwd:root,encoding:"utf8",input:args[0]==="attach"?input:"",
      env:{...projectEnv(root),TMPDIR:dir,TMP:dir,TEMP:dir}
    });
    assert.equal(child.status,2,child.stdout+child.stderr);
    const result=JSON.parse(child.stdout);
    assert.equal(result.status,"UNKNOWN");
    assert.equal(result.reasons[0].code,"TEMP_UNAVAILABLE");
    assert.ok(!child.stdout.includes(dir));
  }
  assert.deepEqual(snapshot(root),before);
  ready(run(["core","attach","--preview"],0,input));
});

test("Изоляция OpenSpec сохраняет единственный Git из того же каталога",async t=>{
  const prior=process.env.PATH;
  const {cwd}=emptyProject();
  const gitName=process.platform==="win32"?"git.exe":"git";
  const git=prior.split(delimiter).map(dir=>join(dir,gitName)).find(file=>existsSync(file));
  symlinkSync(realpathSync(git),join(cwd,gitName));
  symlinkSync(process.execPath,join(cwd,process.platform==="win32"?"openspec.exe":"openspec"));
  try {
    process.env.PATH=cwd;
    assert.equal(execFileSync("openspec",["--version"],{encoding:"utf8"}).trim(),process.version);
    await t.test("Git доступен, глобальный openspec исключён",async inner=>{
      withoutGlobalOpenSpec(inner);
      assert.throws(()=>execFileSync("openspec",["--version"]),{code:"ENOENT"});
      assert.equal(emptyProject().git("branch","--show-current"),"main");
    });
    assert.equal(process.env.PATH,cwd);
  } finally {process.env.PATH=prior;}
});

test("Установленный архив содержит оба API, типы и клиенты и не включает локальные данные",async t=>{
  withoutGlobalOpenSpec(t);
  const api=await import(pathToFileURL(join(bin,"../../dist/index.js")));
  assert.equal(typeof api.createPlanStageCore,"function");
  assert.equal(typeof api.coreDecision.evaluateOutcome,"function");
  assert.equal(typeof api.corePlanning.compareDeltas,"function");
  assert.equal(typeof api.createCoreClient,"function");
  assert.equal(api.coreMigration,undefined);
  const files=new Set(manifest.files.map(f=>f.path));
  for (const name of ["dist/kernel/document.d.mts","dist/application/core.d.mts","dist/cli/core.mjs",
    "dist/kernel/extension-types.js","dist/kernel/extension-types.d.ts","dist/kernel/decision/axes.mjs",
    "dist/kernel/planning/authoring.mjs","dist/kernel/planning/sync.mjs","dist/kernel/planning/tracking.mjs",
    "dist/kernel/operations.mjs","dist/kernel/events.mjs","dist/kernel/layout.mjs","dist/application/core-access.mjs",
    "dist/application/core-validate.mjs","dist/application/core-extension-results.mjs","dist/application/core-desktop.mjs","dist/application/core-actions.mjs","dist/application/core-client.mjs",
    "skills/planstage/SKILL.md","ui/core.html","ui/core.css","ui/core.js"]) assert.ok(files.has(name),name);
  assert.ok(![...files].some(p=>/^dist\/(kernel\/legacy\/|application\/core-migration)/.test(p)));
  assert.ok(![...files].some(p=>/^(\.git|\.superpowers|\.planstage|docs|tests|src)\//.test(p)));
  for(const path of files) if(/^dist\/.+\.m?js$/.test(path)) {
    assert.ok(files.has(path.replace(/\.(m?)js$/,".d.$1ts")),path);
    await import(pathToFileURL(join(bin,"../..",path)));
  }
  const {cwd}=emptyProject();
  const copy=join(cwd,"package");
  cpSync(join(bin,"../.."),copy,{recursive:true});
  const missing=()=>[...files].filter(path=>!existsSync(join(copy,path)));
  assert.deepEqual(missing(),[]);
  const path="dist/kernel/extension-types.js";
  unlinkSync(join(copy,path));
  assert.deepEqual(missing(),[path]);
  await assert.rejects(import(pathToFileURL(join(copy,"dist/index.js"))),error=>
    error.code==="ERR_MODULE_NOT_FOUND"&&error.message.includes("extension-types.js"));
  const config=emptyProject();
  mkdirSync(join(config.cwd,"openspec/changes"),{recursive:true});
  writeFileSync(join(config.cwd,"openspec/config.yaml"),"schema: spec-driven\n");
  config.run(["init","--revision",config.run(["init","--dry-run"]).revision]);
  const client=api.createPlanStageCore({root:realpathSync(config.cwd)});
  const data={action:"create",goal:"Таймер",id:"clock"};
  const result=await call(client,data);
  assert.equal(result.generation,1);
  assert.match(readFileSync(join(config.cwd,"openspec/changes/clock/.openspec.yaml"),"utf8"),/spec-driven/);
  const old=legacyProject();
  const created=old.run(old.create);
  assert.equal(api.createPlanStage({root:old.cwd}).locate(created.id).id,created.id);
});

test("installed registry client доступен только из корня пакета вне Git",()=>{
  const cwd=mkdtempSync(join(temp,"consumer-"));
  const pkg=join(bin,"../..");
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(pkg,"package.json"))).exports),["."]);
  const files=new Set(manifest.files.map(row=>row.path));
  for(const name of ["dist/cli/registry.mjs","dist/cli/registry.d.mts",
    "dist/kernel/registry-client-types.js","dist/kernel/registry-client-types.d.ts",
    "dist/application/core-registry-client.mjs","dist/application/core-registry-client.d.mts",
    "dist/application/core-registry-operations.mjs","dist/application/core-registry-operations.d.mts"]) {
    assert.ok(files.has(name),name);
    assert.ok(existsSync(join(pkg,name)),name);
  }
  execFileSync(process.execPath,["--input-type=module","-e",`
    import assert from "node:assert/strict";
    import * as installed from "planstage";
    assert.equal(typeof installed.createRegistryClient,"function");
    await assert.rejects(import("planstage/dist/application/core-registry-client.mjs"),
      {code:"ERR_PACKAGE_PATH_NOT_EXPORTED"});
  `],{cwd,env:projectEnv(cwd)});
});

test("Проверка архива обнаруживает отсутствие модуля CLI registry до запуска",()=>{
  const pkg=join(bin,"../..");
  const dir=mkdtempSync(join(temp,"incomplete-"));
  const missing="dist/cli/registry.mjs";
  const archive=join(dir,"incomplete.tgz");
  const tar=(...args)=>execFileSync("/usr/bin/tar",args,{env:{PATH:"/usr/bin:/bin",COPYFILE_DISABLE:"1"}});
  tar("-czf",archive,"--exclude=planstage/"+missing,"-C",dirname(pkg),"planstage");
  tar("-xzf",archive,"-C",dir);
  const copy=join(dir,"planstage");
  const present=row=>existsSync(join(copy,row.path));
  assert.deepEqual(manifest.files.filter(row=>!present(row)).map(row=>row.path),[missing]);
  const files=manifest.files.filter(present);
  assert.throws(()=>verifyBuild(pkg,copy,{...manifest,files}),/В кандидате нет файла сборки: dist\/cli\/registry\.mjs/);
});

test("Строгий TypeScript-потребитель видит типы версии 6 и различает просмотр и запись",()=>{
  const cwd=mkdtempSync(join(temp,"consumer-"));
  writeFileSync(join(cwd,"consumer.mts"),`
    import {createRegistryClient,type RegistryClientOptions,type RegistryClientCommand,
      type RegistryClientApproval,type RegistryClientReceipt,type RegistryClientResult} from "planstage";
    declare const registryOptions:RegistryClientOptions;
    const registry=createRegistryClient(registryOptions);
    const command:RegistryClientCommand={action:"attach",key:{kind:"shared",id:"demo"},subject:"sha"};
    const inspection=await registry.preview(command);
    if(inspection.status==="READY") {
      const approval:RegistryClientApproval=inspection.value.approved;
      const applied:RegistryClientResult<RegistryClientReceipt>=await registry.apply(approval);
      // @ts-expect-error Область all доступна только при чтении.
      await registry.apply({...approval,scope:"all"});
    }
    // @ts-expect-error Применение требует отдельного одобрения.
    await registry.apply();
    // @ts-expect-error Запись возможна только по общему ключу.
    await registry.preview({...command,key:{kind:"all",id:"demo"}});
    registry.close();
    import {runCoreCli, type RevisionSource, coreRecoveryKey, type CoreApplication, createPlanStageCore, createCoreClient, type CoreClient, createExtensions, type ExtensionByKind, type ExtensionInput, type CoreOptions, type CoreChange} from "planstage";
    import {type SqliteProjectContext,type SqliteAdoption,sqliteBinding,openSqliteSource,adoptSqliteSource} from "planstage";
    import type {WorkPlan,WorkFacts,SupplierPlan,CIContract} from "planstage";
    import {rebindLocalRegistry,type LocalRebindResult,recoverLocalFinish,type LocalFinishRecoveryOptions,
      type LocalFinishRecoveryResult,type LocalFinishWitness} from "planstage";
    declare const witness:LocalFinishWitness;
    const recoveryOptions:LocalFinishRecoveryOptions={root:".",finishWitness:()=>witness};
    const localPreview:LocalFinishRecoveryResult=await recoverLocalFinish(recoveryOptions,{mode:"preview"});
    // @ts-expect-error Свидетельство оператора обязательно.
    await recoverLocalFinish({root:"."},{mode:"preview"});
    if(localPreview.status==="READY") {
      const disposition:"EFFECT_REJECTED"=localPreview.finish;
      const decision={mode:"apply",digest:localPreview.digest,confirm:true,copiesStopped:true} as const;
      // @ts-expect-error Нужно подтвердить сохранность исходных файлов.
      await recoverLocalFinish(recoveryOptions,decision);
      await recoverLocalFinish(recoveryOptions,{...decision,originalFilesConfirmed:true});
    }
    const view:LocalRebindResult=rebindLocalRegistry({root:"."},{mode:"preview"});
    if(view.status==="READY") {
      const first:string|undefined=view.plans[0]?.id;
      // @ts-expect-error Применение требует подтверждения владельца.
      rebindLocalRegistry({root:"."},{mode:"apply",digest:view.digest});
    }
    const staged={dependency:"delivered",stageDependency:"delivered"} as const;
    const constraint={execution:{byDeliveryStrategy:{stage:staged}}};
    createPlanStageCore({root:".",policy:{constraints:constraint}});
    createPlanStageCore({root:".",policy:{constraints:{execution:{byDeliveryStrategy:{stage:{stageDependency:"delivered"}}}}}});
    // @ts-expect-error Условие не может быть пустым.
    createPlanStageCore({root:".",policy:{constraints:{execution:{byDeliveryStrategy:{stage:{}}}}}});
    // @ts-expect-error Ограничение не разрешает ослабление.
    createPlanStageCore({root:".",policy:{constraints:{execution:{byDeliveryStrategy:{stage:{dependency:"done"}}}}}});
    // @ts-expect-error Поддерживается только условие stage.
    createPlanStageCore({root:".",policy:{constraints:{execution:{byDeliveryStrategy:{plan:staged}}}}});
    declare const supplier:WorkPlan, confirmation:CIContract;
    const upstream={...supplier,policyHash:confirmation.policyHash,ciConfirmation:confirmation} satisfies SupplierPlan;
    const inputs={suppliers:[supplier,{...supplier,policyHash:upstream.policyHash,ciConfirmation:confirmation,contracts:[{id:"api",units:["A"]}]}]} satisfies WorkFacts;
    // @ts-expect-error Привязка CI требует полный контракт.
    const invalidSupplier={suppliers:[{...supplier,ciConfirmation:"ok"}]} satisfies WorkFacts;
    const sqliteContext:SqliteProjectContext=root=>({projectBinding:{root,store:root,project:"store",projectHash:"hash"}});
    function connect(directory:string,root:string,proof:SqliteAdoption) {
      const binding=sqliteBinding(root);
      return proof.stopped ? adoptSqliteSource(directory,root,binding,proof,sqliteContext)
        : openSqliteSource(directory,root,"open",binding,sqliteContext);
    }
    const compare=(input:Extract<ExtensionInput<"requirements">,{capability:"compare"|"preview"}>)=>input.delta.rule;
    const source:ExtensionByKind["requirements"]={id:"src",kind:"requirements",version:"1",apiVersion:1,
      capabilities:["read","search","compare","preview","apply","lookup"],invoke(method,input) {
        if(input.invocation!=="provider") return {status:"UNKNOWN"};
        if(input.capability==="apply") {
          input.preview.toUpperCase();
          return {status:"READY",scopeDigest:input.scopeDigest,
            value:{status:"applied",operationId:input.operationId,fingerprint:input.fingerprint}};
        }
        if(input.capability==="read") input.rule.toUpperCase();
        if(input.capability==="compare") compare(input).toUpperCase();
        if(input.capability==="lookup") return {status:"READY",scopeDigest:input.scopeDigest,
          value:{status:"absent",operationId:input.operationId,fingerprint:input.fingerprint}};
        if(input.capability==="search") input.query.toUpperCase();
        return {status:"UNKNOWN"};
      }};
    createExtensions({modules:[source],providers:[{id:"src",kind:"requirements",capability:"search",source:"main",write:true}]});
    const checks:ExtensionByKind["checks"]={id:"tests",kind:"checks",version:"1",apiVersion:1,
      capabilities:["select","run","parse"],invoke(method,input) {
        if(input.invocation!=="provider") return {status:"UNKNOWN"};
        if(input.capability==="select") return {status:"READY",scopeDigest:input.scopeDigest,value:{selected:input.checkIds}};
        const {id,key,operationId}=input;
        if(input.capability==="run") return {status:"READY",scopeDigest:input.scopeDigest,value:{id,key,operationId,output:"ok"}};
        return {status:"READY",scopeDigest:input.scopeDigest,value:{id,key,operationId,report:{passed:true,observed:input.output}}};
      }};
    createExtensions({modules:[checks],providers:[{id:"tests",kind:"checks",capability:"select",runners:{C:{files:["code.ts"]}}}]});
    // @ts-expect-error Запуск не может быть привязкой чтения
    createExtensions({bindings:[{id:"tests",action:"status",capability:"run"}]});
    const report:ExtensionByKind["report"]={id:"report",kind:"report",version:"1",apiVersion:1,
      capabilities:["summarize","afterCreate"],permissions:[],dependencies:[],settings:{},
      invoke:async(method,input)=>{
        if(method==="afterCreate") {
          // @ts-expect-error Событие не обещает план поставщика
          input.plan.goal;
        }
        // @ts-expect-error Привязка не обещает список файлов поставщика
        input.files.map(String);
        if(input.invocation==="event") input.operationId.toUpperCase();
        if(input.invocation==="binding") input.plan.goal?.toUpperCase();
        if(input.invocation==="provider") input.files.map(String);
        return {status:"READY"};
      }};
    const template:ExtensionByKind["template"]={id:"text",kind:"template",version:"1",apiVersion:1,
      capabilities:["render"],invoke:async(method,input)=>input.invocation==="provider"?
        {status:"READY",scopeDigest:input.scopeDigest,value:{text:input.plan.goal??"Draft"}}:{status:"UNKNOWN"}};
    // @ts-expect-error Результат анализатора не является шаблоном
    const invalidTemplate:ExtensionByKind["template"]={...template,invoke:()=>({status:"READY",value:{checks:["a"]}})};
    createExtensions({modules:[template],providers:[{id:"text",kind:"template",capability:"render"}]});
    const extensions=createExtensions({modules:[report],required:["report"],
      hooks:[{id:"report-created",event:"afterCreate",module:"report",mode:"auto"}]});
    // @ts-expect-error Неизвестный вид расширения
    createExtensions({modules:[{...report,kind:"unknown"}]});
    // @ts-expect-error Модуль отчёта не подтверждает личность
    const invalid:ExtensionByKind["report"]={...report,capabilities:["identify"]};
    function launch(options:CoreOptions,source:RevisionSource):Promise<number> {
      // @ts-expect-error Только внутренний клиент создаёт state.
      createPlanStageCore({...options,state:undefined});
      return runCoreCli(["settings","--json"],{...options,source});
    }
    const options:CoreOptions={root:".",actor:{id:"alice",source:"local",session:"a",workspace:"clone"}};
    options.revisionFacts={deliveryCapabilities:{main:{preservation:true,jobs:{tests:true},allJobs:true}}};
    const app=createPlanStageCore(options);
    (await app.read({action:"doctor"})).setup?.reasons[0].message.toUpperCase();
    const validated=await app.read({action:"validate"});
    validated.checkedChanges?.map(id=>id.toUpperCase());
    validated.reasons.map(reason=>[reason.change,reason.path]);
    // @ts-expect-error Доверенный профиль не передаётся в запросе.
    await app.read({action:"validate",validation:{}});
    const settings=await app.read({action:"settings",proposedOpenSpec:"schema: spec-driven"});
    settings.affected?.map(({id,after})=>[id,after.schema,after.tasks.map(t=>t.sourcePath)]);
    const input:CoreChange={action:"create",id:"catalog",goal:"Сохранить"};
    // @ts-expect-error Список задач принадлежит OpenSpec
    const legacy:CoreChange={...input,tasks:["Записать"]};
    const client:CoreClient=createCoreClient(options);
    const history=await client.read({action:"history",id:"catalog"});
    history.continuations?.[0]?.remaining;
    declare const saved:CoreApplication;
    const restored=coreRecoveryKey(saved,history);
    if(restored) await client.recover(restored);
    for(const {expected,operationId,digest} of history.events??[]) {
      // @ts-expect-error Отпечаток события не подтверждает запрос
      await client.recover({expected,operationId,digest});
    }
    const context=(await client.read({action:"context",id:"catalog"})).context;
    const recovery=context?.recoveries?.[0]??context?.attempts?.[0]?.recoveries?.[0];
    if(recovery) await client.recover(recovery);
    // @ts-expect-error Ключ восстановления не содержит ожидаемую редакцию
    await client.recover({operationId:"one"});
    client.close();
    const r=await app.preview(input);
    if(r.status==="READY" && r.operationId && r.digest) {
      const result=await app.apply({...input,operationId:r.operationId,digest:r.digest});
      result.plan?.units.map(item=>item.id);
    }
    // @ts-expect-error Запись требует подтверждения
    await app.apply(input);
    // @ts-expect-error Это операция записи
    await app.read({action:"complete"});
  `);
  const declarations=manifest.files.filter(f=>/^dist\/.+\.d\.m?ts$/.test(f.path));
  try {
    execFileSync(process.execPath,[join(import.meta.dirname,"../../node_modules/typescript/bin/tsc"),
      "--module","NodeNext","--target","es2022","--strict","--noEmit","consumer.mts",
      ...declarations.map(f=>join(bin,"../..",f.path))],{cwd,encoding:"utf8"});
  } catch (error) {assert.fail(error.stdout||error.message);}
});

const title="# Catalog Specification\n\n## Purpose\nThe session timer protects the catalog from inactive sessions.\n\n## Requirements\n\n";
const before="### Requirement: Timer\nThe system SHALL wait 30 seconds.\n\n#### Scenario: Open\n- **WHEN** open\n- **THEN** wait\n";

const target="feature/catalog";
const spec="openspec/specs/catalog/spec.md";
const after=before.replace("30","60");

const sha=data=>createHash("sha256").update(data).digest("hex");
const host={environment:"local",platform:"host"};
const report=proof=>({passed:true,complete:true,observed:proof.observed,artifact:proof.basis,
  limitations:"local",performer:"alice",selected:1,executed:1,failed:0,skipped:0,
  procedure:proof.method,cases:[{...host,...proof,passed:true}]});

test("P17 Исследование без дельт проходит от вопроса до архива и сохраняет действующую спецификацию",async t=>{
  withoutGlobalOpenSpec(t);
  const {request,open,id,unit,root,put,path}=await catalog(t);
  put(spec,title+before);
  put(path+"proposal.md","# Change: Inspect catalog\n\n## Why\nDoes the timeout exceed 30 seconds?\n\n## What Changes\nInspect the current specification.\n");
  put(path+"tasks.md","## 1. Research\n- [ ] 1.1 Record the timeout\n");
  request.graph.noDeltaReason="Read-only study of the current rule";
  request.graph.units[0].criterion="Record timeout";
  request.graph.type="research";
  request.graph.preparation={questions:[{id:"Q",section:"proposal.md#Why",method:"Measure",
    criterion:"Record timeout",units:[unit]}]};
  const facts={result:sha("30 seconds")};
  const runners={"question:Q":{version:"1",targets:[host],run:()=>{
    const observed=readFileSync(join(root,spec),"utf8").match(/\d+ seconds/)[0];
    assert.equal(observed,"30 seconds");
    return report({question:"Q",basis:spec,method:"Measure",observed,conclusion:"Negative, timeout is "+observed+". Decline implementation."});
  }}};
  const api=open({outcomeFacts:facts,runners});
  const attached=await call(api,request);
  const {stamp:expected}=await call(api,{id,action:"activate",expected:attached.stamp});
  const finish={id,action:"finish",unit,expected};
  assert.equal((await api.preview(finish)).status,"UNKNOWN");
  assert.notEqual((await api.preview({action:"complete",id,expected})).status,"READY");
  const {observations}=await call(api,{id,action:"verify",expected});
  assert.match(observations[0].report.cases[0].conclusion,/Decline implementation/);
  const confirmed=open({runners,outcomeFacts:facts,evidence:observations,finishFacts:{criteria:{[unit]:true},observations},
    publication:{assess:()=>facts}});
  const done=await call(confirmed,finish);
  assert.equal((await confirmed.preview({id,action:"accept",expected:done.stamp})).status,"BLOCKED");
  const input={id,action:"complete",expected:done.stamp};
  const missing=open({runners,outcomeFacts:facts,finishFacts:{criteria:{[unit]:true}},evidence:[],
    publication:{assess:()=>facts}});
  const refused=await missing.preview(input);
  assert.equal(refused.status,"UNKNOWN",JSON.stringify(refused.reasons));
  assert.equal(refused.receipt,undefined);
  assert.equal(readFileSync(join(root,spec),"utf8"),title+before);
  const {operationId,digest,bundle}=ready(await confirmed.preview(input));
  assert.equal(bundle.skipSpecs,true);
  ready(await confirmed.apply({...input,operationId,digest}));
  assert.equal(readFileSync(join(root,spec),"utf8"),title+before);
  assert.equal(ready(await api.read({id,action:"receipt"})).generation,attached.generation);
});

function checkout(root,home) {
  function git(...args) {
    return execFileSync("git",args,{cwd:root,encoding:"utf8",
      env:{PATH:process.env.PATH,HOME:home,GIT_CONFIG_NOSYSTEM:"1",GIT_ALLOW_PROTOCOL:"file"}});
  }
  function commit(message) {
    git("add","-A");
    git("-c","user.name=Tester","-c","user.email=test@example.invalid","commit","-qm",message);
    return git("rev-parse","HEAD").trim();
  }
  function put(path,data) {
    const file=join(root,path);
    mkdirSync(dirname(file),{recursive:true});
    writeFileSync(file,data);
  }
  const read=path=>readFileSync(join(root,path),"utf8");
  return {root,put,read,git,commit};
}

test("A2 A3 A5 add-catalog в двух клонах, сверка попытки, done и delivered, приёмка и потеря ответа",async t=>{
  withoutGlobalOpenSpec(t);
  const config={coordination:{registry:"shared",exclusivity:"task",limit:2}};
  const {request,id,path,root,put,options,pkg}=await catalog(t,config);
  const {localRevisionSource}=await installedModule("kernel/store");
  const {localGitEvidence}=await installedModule("kernel/decision/git");
  const {runOpenSpec}=await installedModule("application/core-openspec");
  const home=realpathSync(emptyProject().cwd);
  const base=localRevisionSource(realpathSync(emptyProject().cwd));
  let now=1_000_000;
  const source=testSource(t,root,{...base,time:()=>now,compareAndSwapTimed:(version,prepare)=>base.compareAndSwapTimed(version,()=>prepare(now))});
  const repo=checkout(root,home);
  repo.git("switch","-qc",target);
  put(spec,title+before);
  put(path+".openspec.yaml","schema: spec-driven\n");
  put(path+"proposal.md","# Change: Catalog\n\n## Why\nLong sessions expire.\n\n## What Changes\nRaise timeout.\n"+
    "\n## Capabilities\n\n### Modified Capabilities\n- `catalog`: Update API\n");
  put(path+"specs/catalog/spec.md","## MODIFIED Requirements\n\n"+after);
  put(path+"tasks.md","## 1. Catalog\n- [ ] 1.1 API Raise timeout\n- [ ] 1.2 UI Show timeout\n- [ ] 1.3 Docs Explain timeout\n");
  const unit=(id,condition)=>({id,kind:"task",parent:"Client",criterion:"Shows timeout",paths:["src/"+id],dependsOn:[{id:"API",condition}]});
  request.graph={units:[{id:"API",kind:"stage",criterion:"Returns timeout",paths:["src/API"]},
    {id:"Client",kind:"stage",criterion:"Catalog shown"},unit("UI","delivered"),unit("Docs","done")],
    settings:{delivery:{strategy:"stage",provider:"git",target},closure:{publication:"git",target}},
    requirements:[{id:"D",area:"catalog",name:"Timer",operation:"MODIFIED",rule:"timer",units:["API"],checks:["C"]}],
    checks:[{id:"C",unit:"API",required:true,type:"contract"}],preparation:{areas:[{area:"catalog"}],
      decisions:[{id:"D-timeout",choice:"60 seconds",reason:"Session duration",basis:[{section:"proposal.md#Why"}],
        affects:[{kind:"delta",id:"D"}]}]}};
  const revisionFacts={authors:["alice"],authorsComplete:true};
  const api=pkg.createPlanStageCore({...options,source,revisionFacts});
  const attached=await call(api,request);
  const activation={id,action:"activate",expected:attached.stamp};
  const view=ready(await api.preview(activation));
  const activate=()=>api.apply({...activation,operationId:view.operationId,digest:view.digest});
  const active=ready(await activate());
  repo.commit("Catalog plan");
  const targetHeads={[target]:repo.git("rev-parse","HEAD").trim()};
  const outcomeFacts={result:sha("60"),targetHeads,acceptancesComplete:true};
  const criteria={API:true,Client:true,UI:true,Docs:true};
  function clone(session) {
    const dir=join(home,session);
    repo.git("clone","-q","--no-local",root,dir);
    source.addRoot(dir);
    const copy=checkout(dir,home);
    const actor={id:"alice",session,workspace:session};
    const runners={C:{version:"1",targets:[host],run:()=>{
      const observed=copy.read("src/API");
      assert.equal(observed,"60");
      return report({delta:"D",scenario:"Open",observed,basis:"src/API",method:"Read timeout"});
    }}};
    const client={...options,root:dir,source,actor,runners,revisionFacts,outcomeFacts,
      finishFacts:{criteria},workFacts:{targetHeads},projectBinding:{...options.projectBinding,root:dir,store:dir,branch:target}};
    const open=()=>pkg.createPlanStageCore(client);
    return {...copy,open,client};
  }
  const clones=[clone("first"),clone("second")];
  const claim={id,action:"claim",unit:"API",expected:active.stamp};
  const commands=await Promise.all(clones.map(async copy=>{
    const {operationId,digest}=ready(await copy.open().preview(claim));
    return {...claim,operationId,digest};
  }));
  const replies=await Promise.all(clones.map((copy,i)=>copy.open().apply(commands[i])));
  assert.equal(replies.filter(r=>r.status==="READY").length,1,JSON.stringify(replies));
  const winner=replies.findIndex(r=>r.status==="READY");
  const first=clones[winner],second=clones[1-winner];
  const registry=ready(await second.open().read({id,action:"registry"})).registry;
  assert.equal(registry.entries.length,1);
  assert.equal(registry.entries[0].leaseId,replies[winner].lease.leaseId);
  const act=(action,expected,unit)=>({id,action,expected,...(unit&&{unit})});
  const run=(action,expected,unit)=>call(second.open(),act(action,expected,unit));
  const started=await call(first.open(),act("begin",active.stamp,"API"));
  first.put("src/API","60");
  now=replies[winner].lease.expiresAt;
  second.client.actor.id="bob";
  const lease=await run("claim",started.stamp,"API");
  assert.notEqual(lease.lease.leaseId,replies[winner].lease.leaseId);
  const resume=act("begin",started.stamp,"API");
  const unknown=ready(await second.open().preview(resume));
  assert.equal(unknown.context.resume.status,"UNKNOWN");
  assert.equal(unknown.context.canEdit,false);
  assert.equal(unknown.context.attempts[0].id,started.attempt.id);
  assert.deepEqual(unknown.context.decisions,request.graph.preparation.decisions);
  assert.ok(unknown.context.checks.some(c=>c.id==="C" && c.required));
  assert.equal(unknown.context.verify.actor,"bob");
  const blocked=await second.open().apply({...resume,operationId:unknown.operationId,digest:unknown.digest});
  assert.equal(blocked.status,"UNKNOWN",JSON.stringify(blocked.reasons));
  assert.equal(blocked.reasons[0].code,"ATTEMPT_UNAVAILABLE");
  assert.equal(ready(await second.open().read({id,action:"history"})).events.filter(row=>row.type==="begin").length,1);
  assert.equal(existsSync(join(second.root,"src/API")),false);
  second.put("src/API",first.read("src/API"));
  second.client.inspectAttempt=row=>{
    assert.equal(row.id,started.attempt.id);
    assert.equal(second.read("src/API"),first.read("src/API"));
    return {status:"READY",value:{mode:"continue",proof:sha(first.read("src/API")),complete:true}};
  };
  await run("claim",started.stamp,"API");
  const resumed=await call(second.open(),resume);
  assert.equal(resumed.attempt.previous[0].id,started.attempt.id);
  delete second.client.inspectAttempt;
  assert.equal((await first.open().preview(act("finish",started.stamp,"API"))).status,"BLOCKED");
  const {observations}=await run("verify",resumed.stamp);
  second.client.finishFacts.observations=second.client.evidence=observations;
  const done=await run("finish",resumed.stamp,"API");
  const apiCommit=second.commit("API");
  const missing=await second.open().preview(act("claim",done.stamp,"UI"));
  assert.equal(missing.reasons[0].code,"DELIVERY_MISSING",JSON.stringify(missing.reasons));
  await run("claim",done.stamp,"Docs");
  const docs=await run("begin",done.stamp,"Docs");
  second.put("src/Docs","Timeout 60 seconds");
  const documented=await run("finish",docs.stamp,"Docs");
  const parts=(await second.open().read({id,action:"delivery"})).parts;
  assert.equal(parts.length,2);
  function integrate(commit) {
    repo.git("fetch","-q",second.root,target);
    repo.git("merge","-q","--ff-only",commit);
    targetHeads[target]=commit;
  }
  async function evidence(part,commit) {
    const git=(...args)=>repo.git(...args).trimEnd();
    const link={kind:"delivery",id:commit,part:part.id,target,author:"alice",revoked:false,authorized:true,
      basis:part.basis,units:part.units,results:part.results,paths:part.results.map(unit=>"src/"+unit)};
    const row=await localGitEvidence({git,link,now:new Date().toISOString()});
    assert.ok(row.integrated && row.preserved && row.output===targetHeads[target]);
    return row;
  }
  integrate(apiCommit);
  const apiPart=parts.find(part=>part.id==="API");
  second.client.workFacts.evidence=[await evidence(apiPart,apiCommit)];
  await run("claim",documented.stamp,"UI");
  const ui=await run("begin",documented.stamp,"UI");
  second.put("src/UI","60 seconds");
  const finished=await run("finish",ui.stamp,"UI");
  const clientCommit=second.commit("UI and docs");
  integrate(clientCommit);
  const clientPart=(await second.open().read({id,action:"delivery"})).parts.find(part=>part.id==="Client");
  const votes=[];
  async function refresh() {
    targetHeads[target]=repo.git("rev-parse",target).trim();
    const deliveries=[await evidence(apiPart,apiCommit),await evidence(clientPart,clientCommit)];
    second.client.workFacts.evidence=deliveries;
    second.client.evidence=[...observations,...deliveries,...votes];
  }
  await refresh();
  assert.equal(ready(await second.open().read({id,action:"delivery"})).proof.length,2);
  const unchangedSpec=()=>{
    assert.equal(repo.read(spec),title+before);
    for(const copy of clones) assert.equal(copy.read(spec),title+before);
  };
  unchangedSpec();
  const openspec=async args=>ready(await runOpenSpec(second.root,[...args,"--json"],id,home)).value;
  const apply=await openspec(["instructions","apply","--change",id]);
  assert.equal(apply.state,"all_done");
  assert.equal(apply.progress.complete,3);
  assert.equal((await openspec(["validate",id,"--type","change","--strict"])).items[0].valid,true);

  let published,files,calls=0;
  second.client.publication={
    assess(_request,_bundle,_publication,prepared) {
      if(prepared) files=prepared;
      return outcomeFacts;
    },
    observe() {
      if(!published) return {status:"UNKNOWN"};
      const {merge,base}=published;
      const head=repo.git("rev-parse",target).trim();
      const names=repo.git("diff","--name-only","--no-renames",base,merge).trim().split("\n").sort();
      const hash=(ref,name)=>repo.git("ls-tree",ref,"--",name)?sha(repo.git("show",ref+":"+name)):null;
      const effects=names.map(path=>({path,before:hash(base,path),after:hash(head,path)}));
      return {status:"READY",value:{...published,head,effects,complete:true,
        integrated:repo.git("merge-base",merge,head).trim()===merge,
        activeAbsent:!repo.git("ls-tree",head,"--",path),diffVerified:repo.git("rev-parse",merge+"^").trim()===base}};
    }
  };
  const noReceipt=async()=>assert.equal((await second.open().read({id,action:"receipt"})).reasons[0].code,"RECEIPT_MISSING");
  await noReceipt();
  const expected=finished.stamp;
  const close=act("complete",expected);
  const {operationId,digest,bundle}=ready(await second.open().preview(close));
  const key={operationId,digest,expected};
  assert.equal((await second.open().apply({...close,...key})).status,"UNKNOWN");
  unchangedSpec();
  for(const row of bundle.before) assert.equal(sha(repo.read(row.path)),row.sha256);
  rmSync(join(root,path),{recursive:true});
  for(const row of bundle.after) repo.put(row.path,files[row.path]);
  const merge=repo.commit("Archive catalog");
  published={origin:key,base:clientCommit,target,merge,reference:merge};
  calls++;
  assert.equal(calls,1);
  repo.put("extra","Independent update");
  repo.commit("Advance branch");
  const stale=await second.open().recover(key);
  assert.equal(stale.reasons[0].code,"PUBLICATION_HEAD",JSON.stringify(stale.reasons));
  await noReceipt();
  await refresh();
  const recovered=ready(await second.open().recover(key));
  const receipt=ready(await second.open().read({id,action:"receipt"}));
  assert.equal(receipt.generation,attached.generation);
  assert.deepEqual(recovered.receipt,receipt.receipt);
  assert.deepEqual(ready(await second.open().recover(key)).receipt,receipt.receipt);
  const events=ready(await second.open().read({id,action:"history"})).events;
  assert.deepEqual(events.filter(e=>e.type==="complete").map(e=>e.receipt),[receipt.receipt]);
  const {createStateClient}=await installedModule("kernel/revisions");
  const policy=JSON.parse(repo.read(".planstage/core.yaml"));
  const state=createStateClient({root,source,project:policy.project,store:"main",coordination:config.coordination,
    policyHash:pkg.policyProof(options,policy)});
  const {protocol}=ready(await state.operation(key)).value.proof;
  assert.equal(protocol.publication.head,targetHeads[target]);
  assert.equal(protocol.publication.merge,published.merge);
  assert.notEqual(protocol.publication.head,published.merge);
  assert.deepEqual(protocol.final.basis.deliveries.map(row=>row.head),[targetHeads[target],targetHeads[target]]);
  assert.equal(calls,1);
  assert.equal(existsSync(join(root,path)),false);
  assert.deepEqual(readdirSync(join(root,"openspec/changes/archive")),[bundle.archivedAs]);
  assert.equal(repo.read(spec),title+after);
});

test("UX-02. doctor и list отличают доступный каталог от готовности к созданию",async()=>{
  const {cwd,run}=emptyProject();
  const {createPlanStageCore}=await import(pathToFileURL(join(bin,"../../dist/index.js")));
  const api=createPlanStageCore({root:realpathSync(cwd)});
  async function check(nextActions,missing,existing=false) {
    const before=snapshot(cwd);
    for(const action of ["doctor","list"]) {
      const result=ready(await api.read({action}));
      assert.deepEqual(run(["core",action]),result);
      if(action==="doctor"&&missing) {
        const plain=execFileSync(process.execPath,[bin,"core","doctor"],{cwd,encoding:"utf8",input:""});
        assert.match(plain,missing==="openspec"?/Настройте OpenSpec/:/planstage init --json/);
      }
      assert.deepEqual(result.nextActions,nextActions);
      assert.deepEqual(result.changes,existing?[{id:"search",managed:false}]:[]);
      assert.deepEqual(result.skipped.map(row=>row.id),existing?["old"]:[]);
      if(missing) {
        assert.equal(result.setup.status,"UNKNOWN");
        const [reason]=result.setup.reasons;
        assert.equal(reason.code,missing==="openspec"?"OPENSPEC_ROOT_MISSING":"PROJECT_MISSING");
        if(missing==="openspec") assert.doesNotMatch(reason.message,/planstage init/);
        else assert.match(reason.message,/\.planstage\/core\.yaml.*planstage init --json/);
        assert.equal(reason.message.includes("openspec/changes"),missing!=="planstage");
        if(missing!=="planstage") assert.match(reason.message,/openspec\/config\.yaml.*schema: spec-driven/);
      } else assert.equal(result.setup,undefined);
    }
    assert.deepEqual(snapshot(cwd),before);
  }
  await check([],"both");
  mkdirSync(join(cwd,"openspec"));
  await check([],"both");
  mkdirSync(join(cwd,"openspec/changes"));
  await check([],"planstage");
  writeFileSync(join(cwd,"openspec/config.yaml"),"schema: spec-driven\n");
  await check([],"planstage");
  mkdirSync(join(cwd,"openspec/changes/search"));
  mkdirSync(join(cwd,"docs/plans"),{recursive:true});
  writeFileSync(join(cwd,"docs/plans/old.md"),"# Old\n");
  await check(["status"],"planstage",true);
  rmSync(join(cwd,"openspec/changes/search"),{recursive:true});
  unlinkSync(join(cwd,"docs/plans/old.md"));
  run(["init"]);
  await check(["create"]);
  rmSync(join(cwd,"openspec/changes"),{recursive:true});
  renameSync(join(cwd,"openspec/config.yaml"),join(cwd,"openspec/config.yml"));
  await check(["create"]);
  unlinkSync(join(cwd,"openspec/config.yml"));
  await check([],"openspec");
  mkdirSync(join(cwd,"openspec/specs"));
  await check(["create"]);
  rmSync(join(cwd,"openspec"),{recursive:true});
  await check([],"openspec");
});

test("UX-02. Для привязанного хранилища нужны настройки OpenSpec в самом хранилище",async t=>{
  const {root,put,open,options}=await catalog(t);
  const store=realpathSync(emptyProject().cwd);
  put("openspec/config.yaml","store: team\n");
  mkdirSync(join(store,".openspec-store"));
  writeFileSync(join(store,".openspec-store/store.yaml"),"version: 1\nid: team\n");
  mkdirSync(join(store,"openspec"));
  const api=open({openSpec:{store:{id:"team",path:store}},
    projectBinding:{...options.projectBinding,store,storeId:"team"}});
  async function check(configured) {
    const before=[snapshot(root),snapshot(store)];
    for(const action of ["doctor","list"]) {
      const result=ready(await api.read({action}));
      assert.deepEqual(result.nextActions,configured?["create"]:[]);
      if(configured) assert.equal(result.setup,undefined);
      else {
        const [reason]=result.setup.reasons;
        assert.equal(reason.code,"OPENSPEC_ROOT_MISSING");
        assert.match(reason.message,/привязанном хранилище.*openspec\/config\.yaml/);
        assert.doesNotMatch(reason.message,/planstage init/);
      }
    }
    assert.deepEqual([snapshot(root),snapshot(store)],before);
  }
  await check(false);
  mkdirSync(join(store,"openspec/changes"));
  mkdirSync(join(store,"openspec/specs"));
  await check(false);
  writeFileSync(join(store,"openspec/config.yaml"),"schema: spec-driven\n");
  await check(true);
  rmSync(join(store,"openspec"),{recursive:true});
  for(const action of ["doctor","list"]) assert.notEqual((await api.read({action})).status,"READY");
});

test("UX-02. Без локального OpenSpec каталог показывает зарегистрированный план для восстановления",async t=>{
  const {root,api,id,request,open}=await catalog(t);
  await call(api,request);
  rmSync(join(root,"openspec"),{recursive:true});
  const restricted=open({observe:r=>({status:r.id!==id?"READY":"BLOCKED"})});
  const before=snapshot(root);
  for(const action of ["doctor","list"]) {
    const result=ready(await api.read({action}));
    assert.equal(result.setup.reasons[0].code,"OPENSPEC_ROOT_MISSING");
    assert.deepEqual(result.nextActions,["status"]);
    assert.deepEqual(result.plans.map(row=>[row.id,row.present,row.needsRecovery]),[[id,false,true]]);
    const hidden=ready(await restricted.read({action}));
    assert.deepEqual(hidden.plans,[]);
    assert.deepEqual(hidden.nextActions,[]);
  }
  assert.deepEqual(snapshot(root),before);
  symlinkSync(emptyProject().cwd,join(root,"openspec"),"dir");
  for(const action of ["doctor","list"]) assert.notEqual((await api.read({action})).status,"READY");
  unlinkSync(join(root,"openspec"));
  mkdirSync(join(root,".openspec-store"));
  for(const action of ["doctor","list"]) {
    const denied=await api.read({action});
    assert.equal(denied.status,"BLOCKED");
    assert.equal(denied.reasons[0].code,"OPENSPEC_BINDING");
  }
});

test("UX-04 CLI различает справку и ошибки без раскрытия входа",()=>{
  const {cwd}=emptyProject();
  const token="a".repeat(64);
  function invoke(args,input,status) {
    const result=spawnSync(process.execPath,[bin,"core",...args,"--json"],
      {cwd,encoding:"utf8",input,env:{...process.env,PLANSTAGE_SESSION:token}});
    assert.doesNotMatch(result.stdout+result.stderr,/PRIVATE|a{64}/);
    assert.equal(result.status,status,result.stdout+result.stderr);
    return JSON.parse(result.stdout);
  }
  for(const [args,input,pattern] of [
    [["staus"],"{}",/Неизвестная команда/],
    [["status","--preview"],"{}",/режим/i],
    [["status"],'{"PRIVATE":',/разобрать JSON/],
    [["status"],'{"action":"PRIVATE"}',/action.*status/],
    [["status"],"[]",/объект/]
  ]) {
    const reply=invoke(args,input,2);
    assert.equal(reply.status,"UNKNOWN");
    assert.equal(reply.reasons[0].code,"INVALID_CALL");
    assert.match(reply.reasons[0].message,pattern);
  }
  for(const [args,input,pattern] of [
    [["status"],{},/Отсутствуют поля.*id/],
    [["status"],{slug:"PRIVATE",PRIVATE:token},/Отсутствуют поля.*id.*Лишние поля.*slug/],
    [["attach","--apply"],{id:"item"},/operationId.*digest/],
    [["attach","--preview"],{id:"item",digest:token},/Лишние поля.*digest/],
    [["recover"],{id:"PRIVATE"},/expected.*operationId.*digest.*Лишние поля.*id/]
  ]) {
    const reply=invoke(args,JSON.stringify(input),1);
    assert.equal(reply.status,"BLOCKED");
    assert.equal(reply.reasons[0].code,"INVALID_REQUEST");
    assert.match(reply.reasons[0].message,pattern);
  }
  const help=invoke(["attach","--help"],"PRIVATE",0).help;
  assert.match(help,/operationId \(обязательно для --apply, необязательно для --preview\)/);
  assert.match(invoke(["withdraw","-h"],"PRIVATE",0).help,/\noperationId\n/);
  assert.match(help,/core attach.*--preview.*--apply[\s\S]*\nid\ngraph\?\n/);
});

test("runCLI сбрасывает код ошибки при успешном core attach --help",()=>{
  const {cwd}=emptyProject();
  const result=spawnSync(process.execPath,["--input-type=module","-e",`
    import assert from "node:assert/strict";
    import {runCLI} from ${JSON.stringify(pathToFileURL(bin).href)};
    await runCLI(["core","staus"]);
    assert.equal(process.exitCode,2);
    await runCLI(["core","attach","--help"]);
  `],{cwd,encoding:"utf8"});
  assert.equal(result.status,0,result.stderr+result.stdout);
  assert.match(result.stdout,/planstage core attach/);
});

// B проверяет только переданный архив. Не используем приватные модули
// установленного пакета и возможности проверки A для рабочих деревьев.
if(process.env.PLANSTAGE_CANDIDATE_ARCHIVE) test("Приёмка B. MR плана, эпик и совместный архив с восстановлением",async t=>{
  withoutGlobalOpenSpec(t);
  const {cwd,run}=emptyProject();
  const root=realpathSync(cwd),id="add-catalog";
  const {PLANSTAGE_CANDIDATE_ARCHIVE:archive,PLANSTAGE_CANDIDATE_SHA256:expectedSHA}=process.env;
  assert.equal(sha(readFileSync(archive)),expectedSHA);
  assert.equal(sha(readFileSync(join(temp,manifest.filename))),expectedSHA);
  t.diagnostic("Проверен архив "+archive+" SHA-256 "+expectedSHA);
  const module=join(root,"consumer.mjs");
  writeFileSync(module,'export {createPlanStageCore, createGitLabObservations, runCoreCli} from "planstage";');
  const {createPlanStageCore,createGitLabObservations,runCoreCli}=await import(pathToFileURL(module));
  assert.equal(typeof runCoreCli,"function");
  const put=(file,data)=>{
    const path=join(root,file);
    mkdirSync(dirname(path),{recursive:true});
    writeFileSync(path,data);
  };
  const path="openspec/changes/"+id+"/";
  const project="store",server="git.example.invalid";
  const raw=JSON.stringify({version:4,project});
  put(".planstage/core.yaml",raw);
  put("openspec/config.yaml","schema: spec-driven\n");
  put(path+".openspec.yaml","schema: spec-driven\nskip_specs: true\n");
  put(path+"proposal.md","# Change: Catalog\n\n## Why\nLong sessions expire.\n\n## What Changes\nRaise timeout.\n");
  put(path+"design.md","## Context\nCatalog API design\n");
  put(path+"tasks.md","## 1. API\n- [ ] 1.1 Первый\n- [ ] 1.2 Второй\n");
  const settings={planning:{publication:"mr",target:"main"},closure:{publication:"included"},
    delivery:{strategy:"stage",provider:"gitlab",server,target:"main",epic:"epic",stageTarget:"epic",epicMerge:"mr"}};
  const units=["S-01","S-02"].map((id,i)=>({id,kind:"stage",criterion:"Works",paths:["src/"+i],
    ...(i&&{dependsOn:[{id:"S-01",condition:"delivered"}]})}));
  const base="a".repeat(40),head="b".repeat(40),merge="c".repeat(40),epic="e".repeat(40);
  const refs={"@plan":4,"S-01":1,"S-02":2,"@integration":3};
  let wrong=true,published;
  const reads=[],routes=new Set();
  const deliverySource=createGitLabObservations({server,project,
    link(request) {
      reads.push(request.part);
      routes.add([request.part,request.from,request.target].join("/"));
      const iid=refs[request.part];
      return {...request,iid,input:String(iid).repeat(40),source:request.from??"work-"+iid};
    },
    merge({source,target,iid,input,materials}) {
      const current=iid===3?head:iid===4?base:epic;
      return {server,project,source,target,iid,input:wrong && iid===1?base:input,materials,
        head:current,output:iid===3?merge:current,state:iid===3 && !published?"opened":"merged",
        method:"merge",author:"alice",reachable:true,preserved:true,complete:true,revoked:false};
    }});
  const result=sha("catalog");
  const publication={server,assess:()=>({result}),
    async observe(origin,{before,after}) {
      if(published) return {status:"READY",value:published};
      const effects=[...new Set([...before,...after].map(e=>e.path))].sort().map(path=>({path,
        before:before.find(e=>e.path===path)?.sha256??null,after:after.find(e=>e.path===path)?.sha256??null}));
      published={origin,reference:"mr-3",target:"main",base,head,merge,server,project,iid:3,source:"epic",
        input:"3".repeat(40),method:"merge",integrated:true,complete:true,diffVerified:true,activeAbsent:true,effects};
      throw Error("Потерян ответ наблюдателя");
    }};
  const open=()=>createPlanStageCore({root,actor:{id:"alice",session:"a",workspace:"one"},
    projectBinding:{root,store:root,project,projectHash:sha(raw)},deliverySource,publication,
    outcomeFacts:{result,targetHeads:{main:published?head:base}},archiveFacts:{required:true},
    finishFacts:{criteria:{"S-01":true,"S-02":true}}});
  const api=open();
  const draft=await call(api,{id,action:"attach",graph:{settings,units,noDeltaReason:"Internal change"}});
  const active=await call(api,{id,action:"activate",expected:draft.stamp});
  assert.equal(active.stamp.intent,ready(run(["core","status"],0,JSON.stringify({id}))).stamp.intent);
  assert.ok(reads.includes("@plan"));
  const one=await call(api,{id,action:"finish",unit:"S-01",expected:active.stamp});
  const denied=await api.read({id,action:"next"});
  assert.equal(denied.status,"BLOCKED");
  assert.ok(denied.reasons.some(r=>r.code==="GITLAB_MISMATCH"));
  wrong=false;
  assert.equal(ready(await api.read({id,action:"next"})).choice.id,"S-02");
  const {stamp:expected}=await call(api,{id,action:"finish",unit:"S-02",expected:one.stamp});
  const input={id,action:"complete",expected};
  const {operationId,digest,bundle}=ready(await api.preview(input));
  assert.ok(bundle.after.some(row=>row.path===bundle.archive+"/tasks.md"));
  assert.ok(reads.includes("S-02") && !reads.includes("@integration"));
  const key={operationId,digest,expected};
  assert.equal((await api.apply({...input,...key})).status,"UNKNOWN");
  assert.deepEqual(published.origin,key);
  const {receipt}=ready(await open().recover(key));
  assert.ok(receipt && reads.includes("@integration"));
  assert.deepEqual(routes,new Set(["@plan//main","S-01//epic","S-02//epic","@integration/epic/main"]));
  assert.deepEqual(ready(await open().recover(key)).receipt,receipt);
  assert.deepEqual(ready(await open().read({id,action:"receipt"})).receipt,receipt);
  assert.equal(ready(await open().read({id,action:"history"})).events.filter(e=>e.type==="complete").length,1);
});

// A использует только публичный клиент, без наблюдателей поставки и SQLite.
if(process.env.PLANSTAGE_CANDIDATE_ARCHIVE) test("Приёмка A. Локальный цикл, ревью, два дерева и граница источника",async t=>{
  withoutGlobalOpenSpec(t);
  const {PLANSTAGE_CANDIDATE_ARCHIVE:archive,PLANSTAGE_CANDIDATE_SHA256:expectedSHA}=process.env;
  assert.equal(sha(readFileSync(archive)),expectedSHA);
  assert.equal(sha(readFileSync(join(temp,manifest.filename))),expectedSHA);
  t.diagnostic("Проверен архив "+archive+" SHA-256 "+expectedSHA);
  const module=join(temp,"consumer-a.mjs");
  writeFileSync(module,'export {createPlanStageCore,runCoreCli} from "planstage";');
  const {createPlanStageCore,runCoreCli}=await import(pathToFileURL(module));
  assert.equal(typeof runCoreCli,"function");
  for(const review of [false,true]) {
    const {root,request,id,unit,git,options,run}=await catalog(t);
    const reports=[];
    if(review) request.graph.settings={review:{plan:{required:true},implementation:{required:true,scope:"plan"}}};
    const reviewSource=target=>{
      reports.push(target.kind);
      return {...target,verified:true,revoked:false,authorsComplete:true,authors:["alice"],
        reviewer:{kind:"chat",id:"other"},remarks:[]};
    };
    const settings=review?{reviewSource}:{};
    const api=createPlanStageCore({...options,...settings});
    const draft=await call(api,request);
    const activate={id,action:"activate",expected:draft.stamp};
    if(review) {
      const noReport=createPlanStageCore(options);
      const {operationId,digest}=ready(await noReport.preview(activate));
      const refusal=await noReport.apply({...activate,operationId,digest});
      assert.equal(refusal.status,"UNKNOWN");
      assert.equal(refusal.reasons[0].code,"REVIEW_SOURCE_MISSING");
    }
    const {stamp:expected}=await call(api,activate);
    git("add",".planstage/core.yaml","openspec");
    git("-c","user.name=t","-c","user.email=t@example.org","commit","-qm","active");
    const peer=join(dirname(root),"worktree-"+review);
    git("worktree","add","--quiet","--detach",peer);
    const actor={id:"alice",session:"b",workspace:"two"};
    const other=()=>createPlanStageCore({root:peer,actor,finishFacts:options.finishFacts,archiveFacts:options.archiveFacts,...settings});
    assert.deepEqual(ready(await other().read({id,action:"status"})).stamp,expected);
    const done=await call(other(),{id,action:"finish",unit,expected});
    assert.deepEqual(ready(run(["core","status"],0,JSON.stringify({id}))).stamp,done.stamp);
    const complete={action:"complete",id,expected:done.stamp};
    if(review) {
      const noImplementation=createPlanStageCore({root:peer,actor,finishFacts:options.finishFacts,
        archiveFacts:options.archiveFacts,reviewSource:target=>target.kind==="plan"?reviewSource(target):undefined});
      const refusal=await noImplementation.preview(complete);
      assert.equal(refusal.status,"UNKNOWN");
      assert.equal(refusal.reasons[0].code,"REVIEW_MISSING");
    }
    const {receipt}=await call(other(),complete);
    assert.ok(receipt?.sha256);
    assert.deepEqual(ready(await api.read({id,action:"receipt"})).receipt,receipt);
    assert.deepEqual(new Set(reports),new Set(review?["plan","implementation"]:[]));
  }
  const constraint=scope=>({review:{implementation:{required:true,scope}}});
  const conflict=await catalog(t,{constraints:constraint("stage")});
  const denied=await createPlanStageCore({...conflict.options,policy:{constraints:constraint("plan")}}).preview(conflict.request);
  assert.equal(denied.status,"BLOCKED");
  for(const key of ["project","client"])
    assert.ok(denied.reasons.some(r=>r.message.includes(key+".constraints.review.implementation.scope")),JSON.stringify(denied.reasons));

  const {root,options,request,id}=await catalog(t);
  let db=null,offline=false;
  const source=testSource(t,root,{file:"memory://acceptance-a",time:()=>100,observeTime:()=>true,
    read(){if(offline) throw Error("offline");return structuredClone(db);},
    compareAndSwap(expected,next){
      if((db?.checksum??null)!==expected) return false;
      db=structuredClone(next);
      return true;
    },
    compareAndSwapTimed(expected,prepare){
      const next=prepare(100);
      return !next||this.compareAndSwap(expected,next);
    }});
  const open=()=>createPlanStageCore({...options,source});
  const {stamp}=await call(open(),request);
  offline=true;
  const status={action:"status",id};
  assert.equal((await open().read(status)).status,"UNKNOWN");
  assert.equal((await createPlanStageCore(options).read(status)).status,"UNKNOWN");
  offline=false;
  assert.deepEqual(ready(await open().read(status)).stamp,stamp);
  assert.equal(readdirSync(join(root,".git")).some(name=>name.endsWith(".registered")),false);
});

test("Приёмка C. Установка вне исходников и принятие копии SQLite",async t=>{
  withoutGlobalOpenSpec(t);
  const previous=process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME=join(realpathSync(temp),"private-state");
  t.after(()=>{
    if(previous===undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME=previous;
  });
  const local=await catalog(t);
  const {root,request,id,api}=local;
  const {stamp}=await call(api,request);
  // Новый процесс разрешает корневой экспорт пакета со стороны потребителя.
  const env={...projectEnv(temp),XDG_STATE_HOME:process.env.XDG_STATE_HOME};
  const script=`
    import {runCoreCli,createGitLabObservations,createPlanStageCore,openSqliteSource,
      sqliteBinding,adoptSqliteSource} from "planstage";
    import assert from "node:assert/strict";
    for(const entry of [createGitLabObservations,createPlanStageCore,openSqliteSource,sqliteBinding,adoptSqliteSource])
      assert.equal(typeof entry,"function");
    process.exitCode=await runCoreCli(["status","--json"],{root:process.cwd()});
  `;
  const status=JSON.parse(execFileSync(process.execPath,["--input-type=module","-e",script],
    {cwd:root,env,input:JSON.stringify({id}),encoding:"utf8"}));
  assert.deepEqual(ready(status).stamp,stamp);
  // Заполняем прежнюю схему настоящим снимком, включая активную попытку.
  const config={project:"adopted",coordination:{registry:"shared",exclusivity:"task"}};
  const shared=await catalog(t,config),origin=await catalog(t,config);
  const {adoptSqliteSource,openSqliteSource,sqliteBinding,createPlanStageCore}=shared.pkg;
  const client=(source,workspace=shared)=>createPlanStageCore({root:workspace.root,actor:workspace.options.actor,archiveFacts:{required:true},source});
  const seed=ready(await openSqliteSource(join(realpathSync(temp),"seed"),origin.root,"init",sqliteBinding(origin.root))).value;
  let raw,point,started;
  try {
    const api=client(seed.source,origin);
    const draft=await call(api,shared.request);
    const {stamp:expected}=await call(api,{id,action:"activate",expected:draft.stamp});
    await call(api,{id,unit:shared.unit,action:"claim",expected});
    started=await call(api,{id,unit:shared.unit,action:"begin",expected});
    raw=await seed.source.read();
    assert.equal(raw.state.registry.entries.length,1);
    assert.equal(raw.state.registry.attempts.length,1);
    point={version:raw.state.version,checksum:raw.checksum,observed:seed.source.identity().observed};
  } finally {seed.close();}
  cpSync(join(origin.root,"openspec"),join(shared.root,"openspec"),{recursive:true});
  process.env.XDG_STATE_HOME=join(realpathSync(temp),"adopted-state");
  const dir=join(realpathSync(temp),"registry-copy");
  mkdirSync(dir,{mode:0o700});
  const file=join(dir,"registry.sqlite"),backup=join(realpathSync(temp),"previous.sqlite");
  const {DatabaseSync}=await import("node:sqlite");
  writeFileSync(backup,"",{flag:"wx",mode:0o600});
  const db=new DatabaseSync(backup);
  try {
    db.exec("CREATE TABLE ledger(id INTEGER PRIMARY KEY, body TEXT NOT NULL, observed INTEGER NOT NULL);"+
      "CREATE TABLE workspaces(root TEXT PRIMARY KEY)");
    db.prepare("INSERT INTO ledger VALUES(1,?,?)").run(JSON.stringify(raw),point.observed);
    db.prepare("INSERT INTO workspaces VALUES(?)").run(shared.root);
  } finally {db.close();}
  cpSync(backup,file);
  const binding=sqliteBinding(shared.root);
  const proof={stopped:true,backup,sha256:sha(readFileSync(backup)),roots:[shared.root],
    point};
  const open=()=>openSqliteSource(dir,shared.root,"open",binding);
  assert.equal((await open()).status,"UNKNOWN");
  const adopted=ready(await adoptSqliteSource(dir,shared.root,binding,proof)).value;
  try {
    assert.equal(adopted.source.identity().observed,point.observed);
    assert.deepEqual(await adopted.source.read(),raw);
  } finally {adopted.close();}
  const reopened=ready(await open()).value;
  try {
    assert.deepEqual(await reopened.source.read(),raw);
    assert.deepEqual(ready(await client(reopened.source).read({action:"status",id})).stamp,started.stamp);
  } finally {reopened.close();}
  assert.equal(sha(readFileSync(backup)),proof.sha256);
});

test("12. Установленный runCoreCli сохраняет ограничения класса и читает геттер один раз",async t=>{
  const {root}=await catalog(t);
  for(const action of ["list","registry-init"]) {
    const output=execFileSync(process.execPath,["--input-type=module","-e",`
      import {runCoreCli} from "planstage";
      import assert from "node:assert/strict";
      let reads=0;
      class Host {
        get root(){assert.equal(++reads,1);return process.cwd();}
        get project(){return "other";}
      }
      await runCoreCli([process.argv[1],"--json"],new Host());
    `,action],{cwd:root,encoding:"utf8",env:{...process.env,HOME:temp,XDG_STATE_HOME:join(temp,"registry12"),
      PLANSTAGE_REGISTRY_DIR:join(temp,"reject12")}});
    assert.equal(JSON.parse(output).reasons[0]?.code,"PROJECT_BINDING",output);
  }
});

test("16. Прямой API пакета применяет правило проекта без обёртки",async t=>{
  const constraints={execution:{byDeliveryStrategy:{stage:{dependency:"delivered",stageDependency:"delivered"}}}};
  const {root,pkg,id,put,path,request,run}=await catalog(t,{constraints});
  const api=pkg.createPlanStageCore({root});
  put(path+"tasks.md","## 1. API\n- [ ] 1.1 Первый\n- [ ] 1.2 Второй\n");
  request.graph.units=["S-01","S-02"].map((id,i)=>({id,kind:"stage",criterion:"Works",paths:["src/"+i],
    ...(i&&{dependsOn:["S-01"]})}));
  request.graph.settings={execution:{dependency:"delivered"},delivery:{strategy:"stage",provider:"git",target:"main"}};
  const proposed=ready(await api.preview(request));
  const before=snapshot(join(root,"openspec"));
  const bad=structuredClone(request);
  bad.graph.units[1].dependsOn=[{id:"S-01",condition:"done"}];
  for(const refusal of [await api.preview(bad),await api.apply({...bad,operationId:proposed.operationId,digest:proposed.digest})]){
    assert.equal(refusal.status,"BLOCKED");
    assert.match(refusal.reasons[0].message,/stageDependency.*S-02 → S-01/);
  }
  const {action,...input}=bad;
  const denied=run(["core",action,"--preview"],1,JSON.stringify(input));
  assert.match(denied.reasons[0].message,/stageDependency.*S-02 → S-01/);
  assert.deepEqual(snapshot(join(root,"openspec")),before);
  assert.deepEqual(ready(await api.read({action:"list"})).plans,[]);
  const attached=await call(api,request);
  const writer=pkg.createPlanStageCore({root,archiveFacts:{required:true}});
  const active=await call(writer,{id,action:"activate",expected:attached.stamp});
  const history=async()=>ready(await api.read({id,action:"history"})).events;
  const registry=async()=>{
    const {now,...state}=ready(await api.read({id,action:"registry"})).registry;
    return state;
  };
  const prior={files:snapshot(join(root,"openspec")),events:await history(),registry:await registry()};
  const revise={action:"revise",id,expected:active.stamp,graph:{units:bad.graph.units}};
  const rejected=await api.preview(revise);
  assert.equal(rejected.status,"BLOCKED");
  assert.match(rejected.reasons[0].message,/stageDependency.*S-02 → S-01/);
  assert.deepEqual(ready(await api.read({id,action:"status"})).stamp,active.stamp);
  assert.deepEqual({files:snapshot(join(root,"openspec")),events:await history(),registry:await registry()},prior);
  const route=(expected,strategy,dependency)=>({id,expected,action:"revise",graph:{settings:{
    delivery:{strategy,provider:"git",target:"main"},execution:{dependency}
  }}});
  const single=await call(writer,route(active.stamp,"plan","done"));
  const conflict=await writer.preview(route(single.stamp,"stage","done"));
  assert.equal(conflict.status,"BLOCKED");
  assert.match(conflict.reasons[0].message,/byDeliveryStrategy.stage.dependency/);
  const back=await call(writer,route(single.stamp,"stage","delivered"));
  assert.equal(back.stamp.policyRevision,active.stamp.policyRevision);
});

test("16. Один реестр принимает stage → plan → stage и обнаруживает изменение неактивного правила",async t=>{
  const constraints={execution:{byDeliveryStrategy:{stage:{dependency:"delivered",stageDependency:"delivered"}}}};
  const {root,pkg,id,path,put,request,run}=await catalog(t,{constraints});
  const open=()=>pkg.createPlanStageCore({root});
  const ids=[id,"next-catalog","third-catalog"];
  for(const name of ids.slice(1)) cpSync(join(root,path),join(root,"openspec/changes",name),{recursive:true});
  const config={version:4,project:"store",constraints};
  const stamps=new Map(),hashes=new Set();
  for(const name of ids){
    const strategy=name===ids[1]?"plan":"stage";
    const settings={execution:{dependency:strategy==="stage"?"delivered":"done"},delivery:{strategy,provider:"git",target:"main"}};
    const graph={...request.graph,settings};
    const input={...request,id:name,graph};
    const ci=ready(pkg.corePlanning.resolveSettings(config,undefined,graph,undefined,name));
    const cli=run(["core","attach","--preview"],0,JSON.stringify({id:name,graph}));
    const preview=ready(await open().preview(input));
    const {digest,operationId,policyHash}=preview;
    hashes.add(policyHash);
    assert.equal(cli.policyHash,policyHash);
    assert.equal(ci.policyHash,policyHash);
    assert.deepEqual(cli.effective,JSON.parse(JSON.stringify(preview.effective)));
    if(strategy==="plan"){
      put(".planstage/core.yaml",JSON.stringify({...config,constraints:{execution:{byDeliveryStrategy:{stage:{dependency:"delivered"}}}}}));
      const stale=await open().apply({...input,operationId,digest});
      put(".planstage/core.yaml",JSON.stringify(config));
      assert.equal(stale.reasons[0].code,"POLICY_CHANGED");
      assert.deepEqual(ready(await open().read({action:"list"})).plans.map(p=>p.id),[id]);
    }
    const result=ready(await open().apply({...input,operationId,digest}));
    assert.equal(result.stamp.policyRevision,1);
    stamps.set(name,result.stamp);
    const key=pkg.coreRecoveryKey({...input,operationId,digest},ready(await open().read({id:name,action:"history"})));
    assert.deepEqual(ready(await open().recover(key)).stamp,result.stamp);
  }
  assert.equal(hashes.size,1);
  for(const [id,stamp] of stamps) assert.deepEqual(ready(await open().read({id,action:"status"})).stamp,stamp);
});

const validationSettings={execution:{dependency:"done"},checks:{policy:"explicit"},delivery:{strategy:"none"}};
const currentSpec="openspec/specs/timer/spec.md",proposalSpec="specs/timer/spec.md";
const refs=["D1","D2"].map(delta=>({delta,scenario:"reset"}));
function validationCase(operation,settings=validationSettings) {
  const purpose="## Purpose\n\nThe session timer protects the catalog from inactive sessions and resets the timer.\n\n";
  const scenario=name=>"#### Scenario: "+name+"\n- **WHEN** a session expires\n- **THEN** the timer resets\n\n";
  const rule=name=>"### Requirement: "+name+"\nThe timer SHALL reset.\n\n"+scenario("reset");
  const pair=operation==="ADDED",remove=operation==="REMOVED",rename=operation==="RENAMED";
  const base=pair?null:"# Timer Specification\n\n"+purpose+"## Requirements\n\n"+rule("Old")+scenario("expire")+rule("Keep");
  const delta=(pair?purpose:"")+"## "+operation+" Requirements\n\n"+
    (pair?rule("Old")+rule("Keep"):rename?'- FROM: `### Requirement: Old`\n- TO: `### Requirement: New`\n':
    remove?"### Requirement: Old\n**Reason**: obsolete\n**Migration**: Use Keep\n":rule("Old").replace("reset.","restart.")+scenario("expire"));
  const graph={version:6,type:"feature",settings,units:[{id:"S",kind:"stage",criterion:"Reset",paths:["src"]}],
    requirements:(pair?["Old","Keep"]:["Old"]).map((name,i)=>({id:"D"+(i+1),area:"timer",name,operation,rule:name,
      units:["S"],checks:["C"],...(remove&&{absenceCheck:"C"}),...(rename&&{toName:"New"})})),
    checks:[{id:"C",unit:"S",type:"contract",required:true,scenarios:pair?structuredClone(refs):["reset","expire"]}],
    preparation:{areas:[{area:"timer"}]}};
  const files={".openspec.yaml":"schema: spec-driven\n","design.md":"## Context\nTimer design.\n",
    "proposal.md":"# Change: Timer\n\n## Why\nLong sessions expire.\n\n## What Changes\nUpdate timer.\n\n## Capabilities\n\n### "+(pair?"New":"Modified")+" Capabilities\n- `timer`: Update API\n",
    "tasks.md":"## 1. Timer\n- [ ] 1.1 S Reset timer\n","specs/timer/spec.md":delta};
  return {graph,files,base};
}

function writeValidationCase({put,path},{base,files,graph}) {
  if(base) put(currentSpec,base);
  for(const [name,value] of Object.entries(files)) put(path+name,value);
  put(path+"stages.yaml",JSON.stringify(graph));
}

async function validateInstalled(f,expected,code) {
  const {root,run,pkg}=f;
  const before=snapshot(root);
  let called=false;
  const denied=()=>{called=true;throw Error("unexpected provider");};
  const api=pkg.createPlanStageCore({root,source:new Proxy({},{get:denied}),identify:denied,
    observe:denied,deliverySource:{merge:denied},openSpec:{fetchCollection:denied}});
  const result=await api.read({action:"validate"});
  assert.equal(called,false);
  assert.equal(result.status,expected,JSON.stringify(result));
  assert.deepEqual(run(["core","validate"],{READY:0,BLOCKED:1,UNKNOWN:2}[expected]),result);
  assert.deepEqual(snapshot(root),before);
  assert.deepEqual(result.nextActions,[]);
  if(code) assert.equal(result.reasons[0].code,code,JSON.stringify(result));
  return result;
}

test("28. Сопоставление требований и покрытия в API, CLI и при активации",async t=>{
  const variants=[
    ["ADDED"],["MODIFIED"],["RENAMED"],["REMOVED"],
    ["ADDED",undefined,v=>{
      v.files[proposalSpec]=v.files[proposalSpec].replaceAll("Scenario: reset","Scenario: Сброс сессии");
      for(const ref of v.graph.checks[0].scenarios) ref.scenario="Сброс сессии";
    }],
    ["ADDED","SCENARIO_REFERENCE",v=>v.graph.checks[0].scenarios=["reset"]],
    ["ADDED","SCENARIO_COVERAGE",v=>v.graph.checks[0].scenarios.pop()],
    ["ADDED","SCENARIO_REFERENCE",v=>v.graph.checks[0].scenarios[1].delta="foreign"],
    ["ADDED",undefined,v=>{
      v.graph.checks[0].scenarios=["reset"];
      v.graph.checks.push({...v.graph.checks[0],id:"C2"});
      v.graph.requirements[1].checks=["C2"];
    }],
    ["ADDED","SCENARIO_COVERAGE",v=>v.graph.checks[0].required=false],
    ["MODIFIED","SCENARIO_LOST",v=>v.files[proposalSpec]=v.files[proposalSpec].split("#### Scenario: expire")[0]],
    ["REMOVED","REMOVAL_DETAILS",v=>v.files[proposalSpec]=v.files[proposalSpec].replace(/^\*\*Reason.*$/m,"")],
    ["REMOVED","REMOVAL_DETAILS",v=>v.files[proposalSpec]=v.files[proposalSpec].replace(/^\*\*Migration.*$/m,"")],
    ["REMOVED","REMOVAL_DETAILS",v=>v.files[proposalSpec]=v.files[proposalSpec].replace(/^\*\*Migration.*$/m,"<!--\n$&\n-->")],
    ["REMOVED","REMOVAL_DETAILS",v=>v.files[proposalSpec]=v.files[proposalSpec].replace(/^\*\*Reason.*$/m,"~~~\n$&\n~~~")],
    ["REMOVED","ABSENCE_CHECK",v=>delete v.graph.requirements[0].absenceCheck],
    ["REMOVED","SCENARIO_COVERAGE",v=>v.graph.checks[0].scenarios.pop()],
    ["REMOVED","RETIRE_CONSENT",v=>v.base=v.base.split("### Requirement: Keep")[0]],
    ["RENAMED","RULE_MISSING",v=>v.base=v.base.replace("Old","Other")],
    ["RENAMED","RULE_OCCUPIED",v=>v.base=v.base.replace("Keep","New")],
    ["RENAMED","DELTA_BINDING",v=>v.graph.requirements[0].name="Other"],
    ["RENAMED","DELTA_BINDING",v=>v.graph.requirements[0].toName="Other"],
    ["RENAMED","SCENARIO_COVERAGE",v=>v.graph.checks[0].scenarios.pop()]
  ];
  for(const [operation,code,modify] of variants) await t.test(operation+" "+(code??"READY"),async t=>{
    const f=await catalog(t),example=validationCase(operation);
    modify?.(example);
    writeValidationCase(f,example);
    const result=await validateInstalled(f,code?"BLOCKED":"READY",code);
    assert.deepEqual(result.checkedChanges,[f.id]);
    for(const reason of result.reasons) {
      assert.equal(reason.change,f.id);
      assert.ok(reason.path.startsWith("openspec/"),reason.path);
    }
    const other=await catalog(t);
    writeValidationCase(other,example);
    const {stamp}=await call(other.api,{action:"attach",id:other.id});
    const activation=await other.api.preview({action:"activate",id:other.id,expected:stamp});
    assert.equal(activation.status,result.status,JSON.stringify(activation.reasons));
    assert.equal(activation.reasons[0]?.code,code,JSON.stringify(activation.reasons));
  });
});

test("28. Пустой каталог, профиль, подмена пути и недоступный источник",async t=>{
  const f=await catalog(t,{coordination:{registry:"shared"}});
  const {id,root,put,path,open}=f;
  rmSync(join(root,path),{recursive:true});
  assert.deepEqual((await validateInstalled(f,"READY")).checkedChanges,[]);
  const command=`
    import {runCoreCli} from "planstage";
    const extensions={authority(){},provider(){throw Error("unexpected identity request")}};
    process.exitCode=await runCoreCli(["validate","--json"],{root:process.cwd(),extensions});
  `;
  const isolated=spawnSync(process.execPath,["--input-type=module","-e",command],{
    cwd:root,input:"",encoding:"utf8",env:{...process.env,PLANSTAGE_SESSION:"invalid"}
  });
  assert.equal(isolated.status,0,isolated.stdout+isolated.stderr);
  assert.deepEqual(ready(JSON.parse(isolated.stdout)).checkedChanges,[]);
  put("openspec/changes/archive/2026-12-01-old/proposal.md","Archived");
  const validation={project:({archive})=>archive.get("2026-12-01-old/proposal.md")===8?
    {status:"BLOCKED",path:"openspec/changes/archive",code:"PROJECT_ARCHIVE",message:"Archive"}:null};
  assert.equal((await open({validation}).read({action:"validate"})).reasons[0].code,"PROJECT_ARCHIVE");
  assert.equal((await open().read({action:"validate",validation:{}})).reasons[0].code,"INVALID_REQUEST");
  const raw=readFileSync(join(root,".planstage/core.yaml"));
  put(".planstage/core.yaml",JSON.stringify({version:4,project:"store",constraints:{
    execution:{byDeliveryStrategy:{stage:{stageDependency:"done"}}}}}));
  assert.equal((await validateInstalled(f,"BLOCKED")).reasons[0].path,".planstage/core.yaml");
  put(".planstage/core.yaml",raw);
  put("openspec/config.yaml","schema: ../outside");
  await validateInstalled(f,"BLOCKED","OPENSPEC_BINDING");
  put("openspec/config.yaml","schema: spec-driven");
  const example=validationCase("RENAMED");
  writeValidationCase(f,example);
  await validateInstalled(f,"READY");
  put(currentSpec,Buffer.from([255]));
  const unknown=await validateInstalled(f,"UNKNOWN","SPEC_UNAVAILABLE");
  assert.equal(unknown.reasons[0].path,currentSpec);
  assert.equal(unknown.reasons[0].change,id);
  put(currentSpec,example.base);
  if(process.platform!=="win32" && process.getuid()!==0) {
    // Здесь нельзя использовать snapshot(), он сам читает недоступный файл.
    chmodSync(join(root,currentSpec),0);
    try {
      const result=f.run(["core","validate"],2);
      assert.equal(result.reasons[0].path,currentSpec);
      assert.equal(result.reasons[0].change,id);
    } finally {chmodSync(join(root,currentSpec),0o600);}
  }
  const target=join(root,path,"tasks.md");
  renameSync(target,join(root,"outside"));
  symlinkSync(join(root,"outside"),target);
  const blocked=await validateInstalled(f,"BLOCKED","OPENSPEC_BINDING");
  assert.equal(blocked.reasons[0].path,path+"tasks.md");
  assert.equal(blocked.reasons[0].change,id);
});

test("28. Пресеты пустого проекта проверяются по локальной копии без загрузки",async t=>{
  const {root,put,path,open}=await catalog(t);
  rmSync(join(root,path),{recursive:true});
  put("openspec/config.yaml","presets: [{path: ../team, use: [first, second]}]");
  put("team/presets/first.yaml","schema: spec-driven");
  put("team/presets/second.yaml","schema: missing");
  const check=collections=>open({openSpec:{collections}}).read({action:"validate"});
  const sources=[{path:join(root,"team")}];
  const failure=await check(sources);
  assert.equal(failure.status,"BLOCKED");
  assert.equal(failure.reasons[0].code,"OPENSPEC_PRESET");
  put("team/presets/second.yaml","schema: spec-driven");
  ready(await check(sources));
  put("team/presets/first.yaml","schema: team");
  put("team/schemas/team/templates/list.md","Work");
  const schema={name:"team",version:1,description:"Work",artifacts:[
    {id:"list",description:"Work",generates:"work/*.md",template:"list.md",requires:[]}
  ],apply:{requires:["list"],tracks:"other.md"}};
  put("team/schemas/team/schema.yaml",JSON.stringify(schema));
  const invalid=await check(sources);
  assert.equal(invalid.status,"BLOCKED");
  assert.equal(invalid.reasons[0].code,"TASK_PATTERN");
  assert.equal(invalid.reasons[0].path,"team/schemas/team/schema.yaml");
  schema.apply.tracks="work/*.md";
  put("team/schemas/team/schema.yaml",JSON.stringify(schema));
  ready(await check(sources));
  const repo="https://example.com/team",sha="a".repeat(40);
  put("openspec/config.yaml",JSON.stringify({presets:[{repo,sha,use:["first"]}]}));
  const fetchCollection=t.mock.fn();
  const result=await open({openSpec:{collections:[{repo,sha,path:join(root,"missing")}],fetchCollection}}).read({action:"validate"});
  assert.equal(result.status,"UNKNOWN");
  assert.equal(fetchCollection.mock.callCount(),0);
});

test("28. Собственная схема и привязка файлов исполняемых единиц",async t=>{
  const f=await catalog(t);
  const {path,put,root}=f;
  const schema={name:"team",version:1,description:"Work",artifacts:[
    {id:"list",description:"Work",generates:"work/*.md",template:"list.md",requires:[]}
  ],apply:{requires:["list"],tracks:"work/*.md"}};
  rmSync(join(root,path),{recursive:true});
  put("openspec/config.yaml","schema: team");
  put("openspec/schemas/team/templates/list.md","## Work");
  put("openspec/schemas/team/schema.yaml",JSON.stringify({...schema,apply:{...schema.apply,requires:["missing"]}}));
  assert.equal((await validateInstalled(f,"BLOCKED","OPENSPEC_SCHEMA")).reasons[0].path,"openspec/schemas/team/schema.yaml");
  put("openspec/schemas/team/schema.yaml",JSON.stringify(schema));
  put(path+".openspec.yaml","schema: team\nskip_specs: true");
  put(path+"proposal.md","# Change: Internal\n");
  put(path+"work/a.md","- [ ] Finish A now");
  put(path+"work/b.md","- [x] Finish B now");
  const graph={version:6,type:"feature",settings:validationSettings,noDeltaReason:"Internal",
    units:[{id:"A",kind:"stage",criterion:"A",sourcePath:"work/a.md"},
      {id:"B",kind:"task",criterion:"B",required:false,parent:"A",sourcePath:"work/b.md"}]};
  const save=()=>put(path+"stages.yaml",JSON.stringify(graph));
  save();
  await validateInstalled(f,"READY");
  graph.units[0].sourcePath="work/b.md";
  save();
  assert.equal((await validateInstalled(f,"BLOCKED","TASK_BINDING")).reasons[0].path,path+"work/a.md");
  graph.units[0].sourcePath="work/a.md";
  save();
  put(path+"work/b.md","- [ ] A B now");
  assert.equal((await validateInstalled(f,"BLOCKED","TASK_BINDING")).reasons[0].path,path+"work/b.md");
  put(path+"work/b.md",Buffer.from([255]));
  assert.equal((await validateInstalled(f,"UNKNOWN","TASK_READ")).reasons[0].path,path+"work/b.md");
});

test("28. Отсутствующий OpenSpec даёт UNKNOWN без глобального инструмента",async t=>{
  withoutGlobalOpenSpec(t);
  const f=await catalog(t);
  writeValidationCase(f,validationCase("ADDED"));
  const file=join(temp,"node_modules/@fission-ai/openspec/bin/openspec.js");
  renameSync(file,file+".missing");
  try {
    await validateInstalled(f,"UNKNOWN","OPENSPEC_UNAVAILABLE");
    rmSync(join(f.root,f.path),{recursive:true});
    writeFileSync(file,"process.exit(1);");
    await validateInstalled(f,"UNKNOWN","OPENSPEC_PROCESS");
  } finally {rmSync(file,{force:true});renameSync(file+".missing",file);}
});

test("28. Проверяются все изменения, подтверждения передаются только клиентом",async t=>{
  const f=await catalog(t);
  const first=validationCase("ADDED"),second=validationCase("MODIFIED");
  first.graph.settings={...validationSettings,delivery:{strategy:"stage",provider:"gitlab",server:"git.example.com",
    target:"main",jobs:["lint"]}};
  writeValidationCase(f,first);
  writeValidationCase({...f,path:"openspec/changes/second/"},second);
  // Независимые области. Второй граф не должен менять основание первого.
  const secondPath="openspec/changes/second/";
  const rename=s=>s.replaceAll("timer","counter");
  const relocate=(a,b)=>{mkdirSync(dirname(join(f.root,b)),{recursive:true});renameSync(join(f.root,a),join(f.root,b));};
  relocate(currentSpec,rename(currentSpec));
  relocate(secondPath+proposalSpec,secondPath+rename(proposalSpec));
  second.graph.requirements[0].area=second.graph.preparation.areas[0].area="counter";
  f.put(secondPath+"proposal.md",rename(second.files["proposal.md"]));
  f.put(secondPath+"stages.yaml",JSON.stringify(second.graph));
  const result=await validateInstalled(f,"BLOCKED","CORE_POLICY_MIGRATION_REQUIRED");
  assert.deepEqual(result.checkedChanges,[f.id,"second"]);
  assert.deepEqual(result.reasons.map(r=>r.change),[f.id]);
  const context={proposalId:"proposal"};
  const probe=f.pkg.corePlanning.resolveSettings({version:4,project:"store"},first.graph,{},undefined,f.id,context);
  context.confirmation=probe.ci.digest;
  const api=f.open({validation:{contexts:new Map([[f.id,context]])}});
  ready(await api.read({action:"validate"}));
  first.graph.settings.delivery.jobs=["other"];
  writeValidationCase(f,first);
  f.put(secondPath+"tasks.md","## 1. Tasks\n- [ ] 1.1 OTHER Wrong ID\n");
  const refused=await validateInstalled(f,"BLOCKED");
  assert.deepEqual(refused.reasons.map(r=>r.code),["CORE_POLICY_MIGRATION_REQUIRED","TASK_BINDING"]);
  assert.equal((await api.read({action:"validate"})).reasons[0].code,"CORE_POLICY_MIGRATION_REQUIRED");
});

test("28. Проверка не ослабляет привязку схемы и политику клиента",async t=>{
  const {id,open,put,path,pkg}=await catalog(t);
  const example=validationCase("ADDED");
  writeValidationCase({put,path},example);
  const check=options=>open(options).read({action:"validate"});
  const openSpec=new class {
    get expected(){return {id,fingerprint:"changed"};}
    get fetchCollection(){throw Error("network");}
  }();
  assert.equal((await check({openSpec})).reasons[0].code,"OPENSPEC_CHANGED");
  assert.equal((await check({policy:{delivery:{stageTarget:"other"}}})).reasons[0].code,"INVALID_POLICY");
  const policyHash=pkg.corePlanning.resolveSettings({version:4,project:"store"},example.graph,{},undefined,id).policyHash;
  const valid={policyHash,checkerVerified:true,dependenciesVerified:true};
  const validation=authority=>({contexts:new Map([[id,{authority}]])});
  ready(await check({validation:validation(valid)}));
  for(const [authority,code] of [[undefined,"POLICY_SOURCE_UNKNOWN"],[{...valid,policyHash:"0".repeat(64)},"POLICY_CHANGED"]]) {
    assert.equal((await check({validation:validation(authority)})).reasons[0].code,code);
    assert.equal((await check({policyAuthority:()=>authority,validation:validation(valid)})).reasons[0].code,code);
  }
});
