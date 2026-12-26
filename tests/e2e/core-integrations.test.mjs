import {projectEnv} from "../helpers/packed.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync,spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {existsSync,mkdirSync,readFileSync,renameSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {registerHooks} from "node:module";
import {call,ready} from "../helpers/core-public.mjs";
import {clones} from "../helpers/core-clones.mjs";

const server="git.example.invalid",project="store";
const A="a".repeat(40),B="b".repeat(40);
const report=(target,revoked=false)=>({...target,verified:true,authorsComplete:true,authors:["alice"],
  reviewer:{kind:"agent",id:"other"},remarks:[],revoked});
function expect(response,status,code) {
  assert.equal(response.status,status,JSON.stringify(response.reasons));
  if(code) assert.ok(response.reasons.some(r=>r.code===code),JSON.stringify(response.reasons));
}

function guard(t) {
  const calls=[];
  t.after(()=>assert.deepEqual(calls,[]));
  return Object.fromEntries(["members","membership","approvals","approve","publish","authorize","stop","write","create","update","mergeRequest"]
    .map(name=>[name,()=>{calls.push(name);throw Error(name);}]));
}

// Миграция отклоняет даже наличие publish, authorize и stop (Reflect.has).
// Ловим вызов через чтение свойства, сохраняя актуальный интерфейс клиента.
function guardedPublication(client,forbidden) {
  return new Proxy(client,{get(target,key,receiver) {
    return Object.hasOwn(forbidden,key)?forbidden[key]:Reflect.get(target,key,receiver);
  }});
}

async function setup(t,shared,noGit=false) {
  if(!shared) {
    // Проверяем перехват повторного импорта даже после строки с общей базой.
    await import("node:sqlite");
    let attempts=0;
    const hooks=registerHooks({resolve(name,context,next) {
      if(name==="node:sqlite") attempts++;
      return next(name,context);
    }});
    t.after(()=>{
      hooks.deregister();
      assert.equal(attempts,0,"Локальный маршрут обратился к SQLite");
    });
    await import("node:sqlite");
    assert.equal(attempts,1);
    attempts=0;
  }
  const f=await clones(t,shared?{registry:"shared",exclusivity:"task"}:undefined);
  if(shared) {
    if(noGit) renameSync(join(f.root,".git"),f.directory+"-saved-git");
    ready(f.cli(0,"registry-init"));
    ready(f.cli(1,"registry-bind"));
  } else t.after(()=>assert.equal(existsSync(f.db),false));
  return f;
}

async function finish(f,api,shared,verify) {
  const {request,id,unit,git,peer,env}=f;
  if(request.graph.settings.delivery?.jobs) {
    const challenge=await api.preview(request);
    expect(challenge,"BLOCKED","CORE_POLICY_MIGRATION_REQUIRED");
    Object.assign(request,{operationId:challenge.operationId,ciConfirmation:challenge.ci.digest});
  }
  const draft=await call(api,request);
  let {stamp:expected}=await call(api,{id,action:"activate",expected:draft.stamp});
  if(shared) {
    git("add","openspec");
    git("-c","user.name=t","-c","user.email=t@example.org","commit","-qm","active");
    execFileSync("git",["pull","-q","--ff-only"],{cwd:peer,env});
    const second=f.api(1);
    assert.deepEqual(ready(await second.read({id,action:"status"})).stamp,expected);
    const claim={id,action:"claim",unit,expected};
    const {operationId,digest}=ready(await second.preview(claim));
    const {lease}=await call(api,claim);
    expect(await second.apply({...claim,operationId,digest}),"BLOCKED");
    assert.deepEqual(ready(await second.read({id,action:"registry"})).registry.entries,[lease]);
    ({stamp:expected}=await call(api,{id,action:"begin",unit,expected}));
  }
  if(verify) api=await verify(expected);
  return (await call(api,{id,action:"finish",unit,expected})).stamp;
}

for(const gitlab of [0,1]) for(const ci of [0,1]) for(const shared of [0,1])
test(`09. GitLab ${gitlab}, CI ${ci}, SQLite ${shared}`,async t=>{
  const f=await setup(t,shared);
  const {pkg,id,request,options,db}=f;
  const review=gitlab&&ci&&shared;
  request.graph.settings={
    ...(review&&{review:{implementation:{required:true,scope:"plan"}}}),
    ...(gitlab&&{delivery:{strategy:"plan",provider:"gitlab",target:"main",
      server,...(ci&&{jobs:["build"]})}})};
  const calls=[],reports=[],forbidden=guard(t);
  let mr="merged",job=A,revoked=false;
  const observe=pkg.createGitLabObservations({...forbidden,server,project,
    link(r){calls.push("link");return {...r,iid:1,input:A,source:"work"};},
    merge({source,target,input,iid}){
      calls.push("merge");
      if(!mr) return;
      return {server,project,source,target,input,iid,output:mr==="merged"?B:undefined,head:B,state:mr,author:"alice",
        method:"merge",reachable:mr==="merged",preserved:true,complete:true,revoked:false};
    },
    pipeline({input}){calls.push("pipeline");return {server,project,input,id:1,status:"success",complete:true};},
    jobs(){
      calls.push("jobs");
      if(!job) return;
      return {page:1,total:1,next:null,rows:[{server,project,id:1,pipeline:1,input:job,name:"build",status:"success",retried:false}]};
    }});
  const config={finishFacts:options.finishFacts,publication:guardedPublication({observe:forbidden.write},forbidden),
    revisionFacts:{deliveryCapabilities:{main:{preservation:true,jobs:{build:true}}}},
    reviewSource(target){calls.push("review");return report(target,revoked);},
    async deliverySource(r) {
      reports.push(r);
      return observe(r);
    }};
  const localCI=ci&&!gitlab;
  let passed=false;
  if(localCI) {
    config.outcomeFacts={result:sha("catalog")};
    config.publication.assess=()=>config.outcomeFacts;
    request.graph.checks=[{id:"build",type:"build",unit:f.unit}];
    config.runners={build:{version:"1",source:"ci",run(){
      calls.push("ci");
      return {passed,complete:true,observed:passed?"Built":"Failed"};
    }}};
  }
  async function verify(expected) {
    const input={id,action:"verify",expected};
    const run=async()=>{
      const {operationId,digest}=ready(await api.preview(input));
      return api.apply({...input,operationId,digest});
    };
    const finish={id,action:"finish",unit:f.unit,expected};
    expect(await api.preview(finish),"UNKNOWN");
    const failed=await run();
    expect(failed,"BLOCKED");
    const observed=observations=>f.api(0,{...config,finishFacts:{...options.finishFacts,observations}});
    expect(await observed(failed.observations).preview(finish),"BLOCKED");
    passed=true;
    const {observations}=ready(await run());
    assert.equal(observations[0].source,"ci");
    const {stateVersion,...subject}=expected;
    assert.deepEqual(observations[0].subject,subject);
    config.finishFacts={...options.finishFacts,observations};
    config.evidence=observations;
    return observed(observations);
  }
  let api=f.api(0,config);
  const expected=await finish(f,api,shared,localCI?verify:undefined);
  const cmd={id,action:"complete",expected};
  if(localCI) api=f.api(0,config);
  if(shared) {
    renameSync(db,db+".offline");
    expect(await api.preview(cmd),"UNKNOWN");
    assert.equal(existsSync(db),false);
    renameSync(db+".offline",db);
  }
  if(gitlab) {
    mr=undefined;
    expect(await api.preview(cmd),"UNKNOWN");
    mr="opened";
    expect(await api.preview(cmd),"BLOCKED","MR_NOT_MERGED");
    mr="merged";
  }
  if(ci&&gitlab) {
    job=undefined;
    expect(await api.preview(cmd),"UNKNOWN");
    job=B;
    expect(await api.preview(cmd),"BLOCKED");
    job=A;
  }
  if(review) {
    expect(await f.api(0,{...config,reviewSource:undefined}).preview(cmd),"UNKNOWN");
    revoked=true;
    expect(await api.preview(cmd),"BLOCKED","REVIEW_REVOKED");
    revoked=false;
  }
  if(gitlab) {
    const [proof]=ready(await api.read({id,action:"delivery"})).proof;
    assert.equal(proof.input,A);
    assert.equal(proof.source,"gitlab");
  }
  const {receipt}=await call(api,cmd);
  assert.ok(receipt?.sha256);
  if(shared) assert.deepEqual(ready(await f.api(1).read({id,action:"receipt"})).receipt,receipt);
  assert.deepEqual(new Set(calls),new Set([...(gitlab?["link","merge"]:[]),...(ci?(gitlab?["pipeline","jobs"]:["ci"]):[]),
    ...(review?["review"]:[])]));
  assert.equal(reports.length>0,!!gitlab);
  for(const r of reports) {
    assert.equal(r.stamp.intent,expected.intent);
    assert.equal(r.stamp.revision,expected.revision);
    assert.deepEqual(r.jobs??[],ci?["build"]:[]);
  }
});

test("09. Отзыв отчёта агента между просмотром и активацией в CLI и API",async t=>{
  const {request,id,open,root,options,env}=await setup(t,false);
  const api=open();
  request.graph.settings={review:{plan:{required:true}}};
  const {stamp:expected}=await call(api,request);
  const input={id,action:"activate",expected};
  let saved;
  const {operationId,digest}=ready(await api.preview(input));
  const apply={...input,operationId,digest};
  const adapter=`
    import {runCoreCli} from "planstage";
    const {options,review}=JSON.parse(process.argv[1]);
    process.exitCode=await runCoreCli(["activate","--apply","--json"],{...options,reviewSource:()=>review});
  `;
  function cli(review,code) {
    const out=spawnSync(process.execPath,["--input-type=module","-e",adapter,JSON.stringify({options,review})],
      {cwd:root,env,encoding:"utf8",input:JSON.stringify(apply)});
    assert.equal(out.status,code,out.stderr+out.stdout);
    return JSON.parse(out.stdout);
  }
  expect(await api.apply(apply),"UNKNOWN","REVIEW_SOURCE_MISSING");
  const denied=await open({reviewSource:target=>saved=report(target,true)}).apply(apply);
  expect(denied,"BLOCKED","REVIEW_REVOKED");
  assert.equal(saved.reviewer.kind,"agent");
  const refused=cli({...saved,revoked:true},1);
  assert.equal(refused.status,denied.status);
  assert.deepEqual(refused.reasons,denied.reasons);
  assert.deepEqual(ready(await api.read({id,action:"status"})).stamp,expected);
  const active=ready(cli({...saved,revoked:false},0));
  assert.deepEqual(ready(await api.read({id,action:"status"})).stamp,active.stamp);
});

const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
const routes=[
  // Шесть сочетаний из 06, включая общий локальный архив без Git.
  {mode:"local"},{mode:"mr"},{mode:"included",plan:"included"},
  {mode:"local",shared:true},{mode:"mr",shared:true},{mode:"external",shared:true},
  // Остальные четыре маршрута из таблицы «Три решения для одного плана».
  {mode:"mr",plan:"mr",planTarget:"next"},
  {mode:"included",plan:"mr",planTarget:"next"},
  {mode:"included",plan:"mr",planTarget:"epic"},
  {mode:"included",plan:"git",planTarget:"epic"}
];

for(const {mode,shared=false,plan="local",planTarget} of routes)
test(`09. Архив ${mode}, SQLite ${+shared}, план ${plan}${planTarget?" "+planTarget:""}`,async t=>{
  const {pkg,id,request,root,path,put,api,db}=await setup(t,shared,mode==="local");
  const local=mode==="local",external=mode==="external",included=mode==="included";
  const joint=plan==="included",stages=!!planTarget,epic=stages&&included;
  const target=external?"documents":"next",result=sha("catalog"),base=external?result:A;
  const settings={planning:{publication:plan,...(planTarget&&{target:planTarget})},
    closure:{publication:mode,...(mode==="mr"&&{target})}};
  if(stages||joint) settings.delivery={strategy:joint?"plan":"stage",provider:plan==="git"?"git":"gitlab",
    server,target,...(epic&&{epic:"epic",stageTarget:"epic",epicMerge:"mr"})};
  request.graph.settings=settings;
  put(path+"tasks.md","## 1. API\n- [ ] 1.1 Первый\n- [ ] 1.2 Второй\n");
  request.graph.units=["S-01","S-02"].map((id,i)=>({id,kind:"stage",criterion:"Works",paths:["src/"+i],
    ...(i&&{dependsOn:[{id:"S-01",condition:stages?"delivered":"done"}]})}));
  const reads=[],routesSeen=[],forbidden=guard(t);
  let published,firstStage,offline=true,wrongHash=false;
  const ids={"@plan":4,"S-01":1,"S-02":2,"@integration":3,plan:3};
  const source=iid=>epic&&iid===3?"epic":"work-"+iid;
  const input=iid=>String(iid).repeat(40);
  const gitlab=pkg.createGitLabObservations({...forbidden,server,project,
    link(r){const iid=ids[r.part];return {...r,iid,input:input(iid),source:source(iid)};},
    merge({source,target,iid,input,materials}){
      const output=iid===3?B:A;
      const head=published&&target==="next"?B:output;
      return {server,project,source,target,iid,input,materials,head,output,state:"merged",
        method:"merge",author:"alice",reachable:true,preserved:true,complete:true,revoked:false};
    }});
  async function deliverySource(r) {
    reads.push([r.part,r.provider,r.target].join("/"));
    const manual=r.part==="S-01"&&firstStage==="manual";
    if(r.part==="S-01"&&firstStage==="missing")
      return {status:"BLOCKED",reasons:[{code:"DELIVERY_MISSING"}]};
    if(r.provider!=="git"&&!manual) return gitlab(r);
    const {basis,part,target,units,results,now,materials}=r;
    const commit=input(ids[part]);
    return {status:"READY",value:{head:A,observation:{kind:"delivery",basis,part,target,units,results,
      source:manual?"manual":"git",input:commit,output:A,id:commit,materials,server,
      ...(manual&&{human:true,reason:"Delivered",reference:"ticket-5"}),
      author:"alice",authorVerified:true,authorized:true,revoked:false,
      integrated:true,reachable:true,preserved:true,complete:true,observedAt:now}}};
  }
  const publication=guardedPublication({server,store:target,base,assess:()=>({result}),
    observe(origin,{before,after},route) {
      routesSeen.push(route.mode);
      const effects=[...new Set([...before,...after].map(e=>e.path))].sort().map(path=>({path,
        before:before.find(e=>e.path===path)?.sha256??null,after:after.find(e=>e.path===path)?.sha256??null}));
      published??={origin,target,base,reference:"archive",integrated:true,complete:true,diffVerified:true,activeAbsent:true,
        effects,...(external?{head:sha("archive")}:{server,project,iid:3,source:source(3),input:input(3),
          head:B,merge:B,method:"merge",...(joint&&{materials:origin.expected.intent})})};
      if(offline) throw Error("Ответ потерян после публикации");
      const value=structuredClone(published);
      if(wrongHash) value.effects.find(e=>e.after).after=sha("changed");
      return {status:"READY",value};
    }},forbidden);
  const open=()=>api(0,{publication,deliverySource,finishFacts:{criteria:{"S-01":true,"S-02":true}},
    outcomeFacts:{result,targetHeads:{next:published?B:A}}});
  const client=open();
  const draft=await call(client,request);
  let {stamp:expected}=await call(client,{action:"activate",id,expected:draft.stamp});
  for(const unit of ["S-01","S-02"]) {
    if(unit==="S-02") {
      assert.deepEqual(reads.filter(r=>r.startsWith("@integration/")||r.startsWith("plan/")),[]);
      async function next(state) {
        firstStage=state;
        const start=reads.length;
        const result=await client.read({id,action:"next"});
        const required=stages?[`S-01/${settings.delivery.provider}/${epic?"epic":"next"}`]:[];
        assert.deepEqual(new Set(reads.slice(start)),new Set(required));
        return result;
      }
      if(plan==="mr") expect(await next("manual"),"BLOCKED","DELIVERY_SOURCE");
      if(plan==="git") expect(await next("missing"),"BLOCKED","DELIVERY_MISSING");
      assert.equal(ready(await next("delivered")).choice.id,unit);
    }
    if(shared) {
      await call(client,{id,action:"claim",unit,expected});
      ({stamp:expected}=await call(client,{id,action:"begin",unit,expected}));
    }
    ({stamp:expected}=await call(client,{id,action:"finish",unit,expected}));
  }
  const cmd={id,action:"complete",expected};
  const names=[".openspec.yaml","design.md","proposal.md","stages.yaml","tasks.md"];
  const before=names.map(name=>({path:path+name,sha256:sha(readFileSync(join(root,path,name)))}));
  const {operationId,digest,bundle}=ready(await client.preview(cmd));
  const key={operationId,digest,expected};
  const {archive}=bundle;
  assert.match(archive,/^openspec\/changes\/archive\/\d{4}-\d{2}-\d{2}-add-catalog$/);
  const archived=names.map((name,i)=>({path:archive+"/"+name,sha256:before[i].sha256}));
  const effects=[
    ...before.map(({path,sha256})=>({path,before:sha256,after:null})),
    ...archived.map(({path,sha256})=>({path,before:null,after:sha256}))
  ].sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
  assert.deepEqual(bundle.before,before);
  assert.deepEqual(bundle.after,archived);
  if(shared) {
    renameSync(db,db+".offline");
    expect(await client.apply({...cmd,...key}),"UNKNOWN");
    assert.ok(existsSync(join(root,path))&&!existsSync(db));
    renameSync(db+".offline",db);
  }
  const first=await client.apply({...cmd,...key});
  if(!local) {
    expect(first,"UNKNOWN","PUBLICATION_UNKNOWN");
    assert.deepEqual(published.origin,key);
    assert.deepEqual(published.effects,effects);
    expect(await open().read({id,action:"receipt"}),"UNKNOWN");
    offline=false;
    wrongHash=true;
    expect(await open().recover(key),"UNKNOWN","PUBLICATION_UNKNOWN");
    expect(await open().read({id,action:"receipt"}),"UNKNOWN");
    wrongHash=false;
    published.diffVerified=false;
    expect(await open().recover(key),"BLOCKED","PUBLICATION_DIFF");
    expect(await open().read({id,action:"receipt"}),"UNKNOWN");
    published.diffVerified=true;
  }
  const {receipt}=ready(local?first:await open().recover(key));
  assert.ok(receipt?.sha256);
  assert.deepEqual(ready(await open().recover(key)).receipt,receipt);
  assert.equal(ready(await open().read({id,action:"history"})).events.filter(e=>e.type==="complete").length,1);
  assert.equal(existsSync(join(root,path)),!local);
  if(local) for(const row of archived) assert.equal(sha(readFileSync(join(root,row.path))),row.sha256);
  assert.deepEqual(new Set(routesSeen),new Set(local?[]:[mode]));
  const required=[];
  if(stages) {
    required.push(`@plan/${plan}/${planTarget}`);
    for(const unit of ["S-01","S-02"]) required.push(`${unit}/${settings.delivery.provider}/${epic?"epic":"next"}`);
    if(epic) required.push("@integration/mr/next");
  }
  if(joint) required.push("plan/gitlab/next");
  assert.deepEqual(new Set(reads),new Set(required));
});

test("13. Отзыв между preview и apply не выдаёт резерв и не записывает результат",async t=>{
  const {catalog}=await import("../helpers/core-public.mjs");
  const {installedModule}=await import("../helpers/openspec.mjs");
  const {resolveSettings}=await installedModule("kernel/settings");
  const {buildWaits}=await installedModule("kernel/decision/waits");
  const {waitSubject}=await installedModule("kernel/decision/links");
  const {digest}=await installedModule("kernel/hash");
  const {api,open,request,id,unit,root,options}=await catalog(t,{coordination:{registry:"local",exclusivity:"task"}});
  const draft=await call(api,request);
  const units=["A","B"].map(id=>({id,kind:"stage",criterion:"works",paths:["src/"+id]}));
  units[1].dependsOn=["A"];
  const effective=resolveSettings({version:4,project},undefined,{units,settings:{execution:{dependency:"done"},
    review:{implementation:{required:true,scope:"unit"}}}}).value;
  const stamp={...draft.stamp,id:"supplier",intent:digest(effective.graph)};
  const supplier={...effective.graph,stamp,effective,status:"active",attempts:[],progress:{A:"done",B:"done"},
    results:{A:digest("A"),B:digest("B")},waits:buildWaits({...effective.graph,...stamp}).value};
  const link={type:"depends-on",condition:"done",source:"registry",from:waitSubject(draft.stamp,request.graph.units[0]),
    to:waitSubject(stamp,units[1])};
  let revoked=false,reads=0,changing=false;
  const client=open({revisionFacts:{links:[link],workspacePlans:[{...effective.graph,...stamp}]},
    observe:({phase})=>{
      const met=!(changing&&phase==="apply"&&++reads>1);
      return {workFacts:{suppliers:[supplier],satisfies:()=>met}};
    },
    reviewSource:target=>report(target,revoked&&target.subject==="A"),
    outcomeFacts:{result:digest("finished")}});
  const active=await call(client,{action:"activate",id,expected:draft.stamp,
    graph:{units:[{...request.graph.units[0],criterion:"Catalog shown"}]}});
  let expected=active.stamp;
  const read=async action=>ready(await client.read({action,id}));
  for(const action of ["claim","begin","finish","complete"]) {
    const input={id,action,expected,...(action!=="complete"&&{unit})};
    const {digest,operationId,confirmation}=ready(await client.preview(input));
    const history=await read("history"),entries=(await read("registry")).registry.entries;
    revoked=true;
    const refusal=await client.apply({...input,digest,operationId,...(confirmation&&{confirmation})});
    expect(refusal,"BLOCKED","REVIEW_REVOKED");
    if(action==="claim") {
      const adapter=`
        import {runCoreCli} from "planstage";
        const {options,supplier}=JSON.parse(process.argv[1]);
        const report=${report.toString()};
        process.exitCode=await runCoreCli(["claim","--apply","--json"],{...options,
          workFacts:{suppliers:[supplier],satisfies:()=>true},reviewSource:target=>report(target,target.subject==="A")});
      `;
      const cli=spawnSync(process.execPath,["--input-type=module","-e",adapter,JSON.stringify({options,supplier})],
        {cwd:root,env:{...projectEnv(root),XDG_STATE_HOME:process.env.XDG_STATE_HOME},
          encoding:"utf8",input:JSON.stringify({id,unit,expected,digest,operationId})});
      assert.equal(cli.status,1,cli.stderr+cli.stdout);
      assert.deepEqual(JSON.parse(cli.stdout).reasons,refusal.reasons);
    }
    assert.deepEqual(await read("history"),history);
    assert.deepEqual((await read("registry")).registry.entries,entries);
    if(action==="complete") {
      const current=await read("status");
      assert.equal(current.recordedProgress[unit],"done");
      assert.notEqual(current.progress[unit],"done");
    } else expect(await client.read({id,action:"next"}),"BLOCKED","REVIEW_REVOKED");
    revoked=false;
    changing=true;
    reads=0;
    const changed=await client.apply({...input,digest,operationId,...(confirmation&&{confirmation})});
    changing=false;
    expect(changed,"BLOCKED","DEPENDENCY_CONDITION");
    assert.deepEqual(await read("history"),history);
    assert.deepEqual((await read("registry")).registry.entries,entries);
    const result=await call(client,input);
    if(action==="claim") {
      revoked=true;
      await call(client,{action:"release",id,unit,expected});
      revoked=false;
      await call(client,input);
    }
    expected=result.stamp??expected;
  }
});

test("14. Прямой Git сохраняет A после B и отдельного архива C в next",async t=>{
  const {catalog}=await import("../helpers/core-public.mjs");
  const {installedModule}=await import("../helpers/openspec.mjs");
  const {localGitEvidence}=await installedModule("kernel/decision/git");
  const {publicationEffects}=await installedModule("kernel/clients");
  const {root,put,id,unit,request,open,git,path}=await catalog(t);
  const target="next";
  git("checkout","-qb",target);
  function commit(message,...paths) {
    git("add",...paths);
    git("-c","user.name=t","-c","user.email=t@example.org","commit","-qm",message);
    return git("rev-parse","HEAD");
  }
  request.graph.settings={planning:{publication:"git",target},delivery:{strategy:"stage",provider:"git",target},
    closure:{publication:"git"}};
  const observations=[];
  let plan,code,base,archive;
  const deliverySource=async ({now,...r})=>{
    const proposal=r.role==="plan";
    const observation=await localGitEvidence({git,now,link:{...r,kind:"delivery",id:proposal?plan:code,
      paths:proposal?[path+"stages.yaml"]:["src/a"],author:"alice",authorized:true,revoked:false}});
    if(!proposal) observations.push(observation);
    return {status:"READY",value:{head:observation.output,observation}};
  };
  const publication={assess:()=>({result:sha("catalog")}),observe(origin,bundle){
    if(!archive) {
      mkdirSync(join(root,"openspec/changes/archive"),{recursive:true});
      git("mv",path.slice(0,-1),bundle.archive);
      archive=commit("C","openspec");
      throw Error("Ответ потерян после публикации архива");
    }
    return {status:"READY",value:{origin,target,base,head:archive,merge:archive,reference:archive,
      integrated:true,complete:true,diffVerified:true,activeAbsent:true,effects:publicationEffects(bundle)}};
  }};
  const client=()=>open({deliverySource,publication,outcomeFacts:{result:sha("catalog"),targetHeads:{next:archive??base}}});
  const draft=await call(client(),request);
  plan=commit("plan","openspec",".planstage/core.yaml");
  const active=await call(client(),{action:"activate",id,expected:draft.stamp});
  put("src/a","implementation");
  code=commit("A","src/a");
  const {stamp:expected}=await call(client(),{action:"finish",unit,id,expected:active.stamp});
  put("other","unrelated");
  base=commit("B","other","openspec");
  const cmd={id,action:"complete",expected};
  const {operationId,digest}=ready(await client().preview(cmd));
  assert.equal(observations.at(-1).input,code);
  assert.equal(observations.at(-1).output,base);
  expect(await client().apply({...cmd,operationId,digest}),"UNKNOWN","PUBLICATION_UNKNOWN");
  assert.ok(archive);
  const key={expected,operationId,digest};
  const recovered=await client().recover(key);
  assert.equal(observations.at(-1).input,code);
  assert.equal(observations.at(-1).output,archive);
  const {receipt}=ready(recovered);
  assert.ok(receipt);
  assert.deepEqual(ready(await client().recover(key)).receipt,receipt);
  assert.equal(git("rev-list","--count",code+"..next"),"2");
  put("src/a","replacement");
  commit("changed","src/a");
  const read=()=>localGitEvidence({git,now:new Date().toISOString(),link:{kind:"delivery",target,id:code,paths:["src/a"]}});
  assert.equal((await read()).preserved,false);
  git("checkout","-q","--detach",plan);
  git("branch","-f",target,plan);
  assert.equal((await read()).reachable,false);
});

test("14. Транспорт GitLab возвращает один IID для двух обязательных целей",async t=>{
  const {catalog}=await import("../helpers/core-public.mjs");
  const {request,id,pkg,unit,open}=await catalog(t);
  request.graph.settings={delivery:{strategy:"stage",provider:"gitlab",server,target:"main",
    targets:[{id:"stable",required:true}]}};
  let stable=1;
  const deliverySource=pkg.createGitLabObservations({server,project,
    link:r=>({...r,iid:r.target==="main"?1:stable,input:r.target==="main"?A:B,source:"code"}),
    merge:({iid,input,target,source})=>({server,project,iid,source,target,input,head:B,output:B,
      author:"alice",complete:true,revoked:false,method:"merge",reachable:true,preserved:true,state:"merged"})});
  const api=open({deliverySource});
  const draft=await call(api,request);
  const active=await call(api,{id,action:"activate",expected:draft.stamp});
  const {stamp:expected}=await call(api,{id,action:"finish",unit,expected:active.stamp});
  const preview=()=>api.preview({id,action:"complete",expected});
  expect(await preview(),"BLOCKED","SHARED_DELIVERY");
  stable=2;
  ready(await preview());
});

test("C3. SQLite и отдельный MR в next требуют подтверждения архива и новой спецификации",async t=>{
  const f=await setup(t,true);
  const {id,unit,request,options,git,commit,put,path,peer,env}=f;
  const spec="openspec/specs/catalog/spec.md";
  const rule="### Requirement: Timer\nThe system SHALL wait 30 seconds.\n\n#### Scenario: Open\n- **WHEN** open\n- **THEN** wait\n";
  put(spec,"# Catalog Specification\n\n## Purpose\nThe timer protects the catalog from inactive sessions.\n\n## Requirements\n\n"+rule);
  put(path+".openspec.yaml","schema: spec-driven\n");
  put(path+"proposal.md","# Change: Catalog\n\n## Why\nLong sessions expire.\n\n## What Changes\nRaise timeout.\n"+
    "\n## Capabilities\n\n### Modified Capabilities\n- `catalog`: Update API\n");
  put(path+"specs/catalog/spec.md","## MODIFIED Requirements\n\n"+rule.replace("30","60"));
  request.graph={units:request.graph.units,settings:{closure:{publication:"mr",target:"next"}},
    preparation:{areas:[{area:"catalog"}]},checks:[{id:"C",unit,required:true,type:"contract"}],
    requirements:[{id:"D",area:"catalog",name:"Timer",operation:"MODIFIED",rule:"timer",units:[unit],checks:["C"]}]};
  const host={environment:"local",platform:"host"};
  const result=sha("60");
  let proposed,observations,base,head,effects;
  const publication=guardedPublication({server,
    assess(_request,_bundle,published,files) {
      if(!published) proposed=files[spec];
      return {result};
    },
    observe(origin) {
      return {status:"READY",value:{origin,server,project,iid:9,reference:"mr-9",source:"archive",target:"next",
        base,input:head,merge:head,head,method:"fast-forward",integrated:true,complete:true,diffVerified:true,activeAbsent:true,effects}};
    }
  },guard(t));
  const runners={C:{version:"1",targets:[host],run() {
    const observed=git("show","HEAD:"+path+"specs/catalog/spec.md");
    const passed=observed.includes("60 seconds");
    return {passed,complete:true,observed,artifact:spec,
      limitations:"local",performer:"alice",selected:1,executed:1,failed:passed?0:1,skipped:0,procedure:"Read timeout",
      cases:[{...host,delta:"D",scenario:"Open",passed,observed,basis:spec,method:"Read timeout"}]};
  }}};
  const open=()=>f.api(0,{publication,runners,evidence:observations,finishFacts:{...options.finishFacts,observations},
    outcomeFacts:{result,targetHeads:{next:head??base}}});
  const expected=await finish(f,open(),true,async expected=>{
    ({observations}=await call(open(),{id,action:"verify",expected}));
    return open();
  });
  git("add","openspec");
  commit("-qm","Finish catalog");
  base=git("rev-parse","HEAD");
  const input={id,action:"complete",expected};
  const client=open();
  const {operationId,digest,bundle}=ready(await client.preview(input));
  assert.match(Buffer.from(proposed).toString(),/SHALL wait 60 seconds/);
  const key={operationId,digest,expected};
  const target=(...args)=>execFileSync("git",args,{cwd:peer,env,encoding:"utf8"}).trimEnd();
  target("pull","-q","--ff-only");
  target("checkout","-qb","next");
  assert.equal(target("rev-parse","HEAD"),base);
  mkdirSync(join(peer,"openspec/changes/archive"),{recursive:true});
  target("mv",path.slice(0,-1),bundle.archive);
  writeFileSync(join(peer,spec),proposed);
  target("add",spec);
  target("-c","user.name=t","-c","user.email=t@example.org","commit","-qm","Archive and update catalog");
  head=target("rev-parse","next");
  const tree=ref=>new Map(target("ls-tree","-r","--name-only",ref,"openspec").split("\n").map(file=>
    [file,sha(execFileSync("git",["show",ref+":"+file],{cwd:peer,env}))]));
  const before=tree(base),after=tree(head);
  const complete=[...new Set([...before.keys(),...after.keys()])].sort()
    .filter(file=>before.get(file)!==after.get(file))
    .map(path=>({path,before:before.get(path)??null,after:after.get(path)??null}));
  assert.ok(before.has(spec)&&after.has(spec));
  assert.notEqual(before.get(spec),after.get(spec));
  assert.ok(after.has(bundle.archive+"/tasks.md"));
  assert.ok(!after.has(path+"tasks.md"));
  const receipt=()=>f.api(1).read({id,action:"receipt"});
  effects=complete.filter(e=>e.path!==spec);
  expect(await client.apply({...input,...key}),"UNKNOWN","PUBLICATION_UNKNOWN");
  assert.notEqual((await receipt()).status,"READY");
  effects=complete.filter(e=>e.path!==bundle.archive+"/tasks.md");
  expect(await open().recover(key),"UNKNOWN","PUBLICATION_UNKNOWN");
  assert.notEqual((await receipt()).status,"READY");
  effects=complete;
  const closed=ready(await open().recover(key));
  const reply=ready(await receipt());
  assert.ok(reply.receipt.sha256);
  assert.deepEqual(reply.receipt,closed.receipt);
});
