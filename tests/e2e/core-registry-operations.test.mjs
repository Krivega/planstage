import assert from "node:assert/strict";
import test from "node:test";
import cp, { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { X509Certificate } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { catalog, ready } from "../helpers/core-public.mjs";
import { installedModule } from "../helpers/openspec.mjs";
import { bin, manifest, temp } from "../helpers/packed.mjs";
import { authority, issue } from "../helpers/registry-client-certificates.mjs";
import { actions, hash, identity, profile, wireExamples } from "../helpers/registry-client.mjs";

const {runRegistry} = await installedModule("cli/registry");
const {openState} = await installedModule("application/core-registry-state");
const {pinProfile,profileKeys} = await installedModule("application/core-registry-trust");
const {createStateClient} = await installedModule("kernel/revisions");
const local = await installedModule("application/core-registry-local");
const json = data => Buffer.from(JSON.stringify(data));
const reply = (data,statusCode = 200) => ({bytes:json(data),statusCode});
const MiB = 1024*1024;
const attachNotice = {storage:"Shared registry",readers:"Project members",publication:"Review required"};
const args = (phase,root) => [phase,"--scope","shared","--profile","north","--json",...(root ? ["--root",root] : [])];

async function cli(options,argv,input) {
  let out = "";
  const code = await runRegistry(argv,{stdin:Readable.from([input]),stdout:{write(chunk) { out += chunk; }}},options);
  const result = JSON.parse(out);
  assert.equal(code,{READY:0,BLOCKED:1,UNKNOWN:2}[result.status]);
  return result;
}

async function fixture(t,action = "claim") {
  const coordination = {registry:"local",exclusivity:"task"};
  const delivery = {target:"trunk",server:"git.north.example"};
  const f = await catalog(t,{coordination,defaults:{execution:{dependency:"delivered"},checks:{policy:"explicit"},
    delivery:{strategy:"stage",provider:"gitlab",...delivery}},constraints:{delivery,
      execution:{byDeliveryStrategy:{stage:{dependency:"delivered",stageDependency:"delivered"}}}}});
  const {root,git,commit,put} = f;
  const dir = realpathSync(mkdtempSync(join(temp,"account-")));
  const location = join(dir,".planstage-registry");
  const storage = openState(location);
  const now = Date.now()+60000;
  const value = profile("north");
  value.ca = authority(dir,"server");
  value.clientCa = authority(dir,"client");
  writeFileSync(join(dir,"client.pem"),value.clientCa);
  value.expiresAt = now+86400000;
  const policyHash = ready(await f.api.read({action:"settings"})).policy.policyHash;
  Object.assign(value.policy,{project:"store",store:"main",coreVersions:[manifest.version],
    projectHash:f.options.projectBinding.projectHash,policyHash});
  const state = createStateClient({root,project:"store",store:"main",policyHash,coordination});
  ready(await state.setPolicy(0,policyHash,{}));
  const path = "openspec/changes/group-demo";
  put(path+"/tasks.md","- [ ] 1.1 T1 Example\n");
  git("checkout","-qb","work/group-demo");
  git("add",".");
  commit("-qm","Checkout");
  const head = git("rev-parse","HEAD");
  const materials = git("rev-parse","HEAD:"+path);
  const wire = JSON.parse(JSON.stringify(wireExamples("north")).replaceAll("north-project","store")
    .replaceAll('"primary"','"main"').replaceAll("a".repeat(40),head).replaceAll("b".repeat(40),materials));
  for (const phase of ["valid","changed"]) {
    const preview = wire.commands.complete.preview[phase];
    const archiveHash = hash(JSON.stringify(wire.commands.complete.preview.valid.archive));
    preview.approved.confirmation.archiveHash = archiveHash;
    wire.commands.complete.receipt[phase].archiveHash = archiveHash;
  }
  const plans = wire.plans.active.valid;
  const service = {calls:[],time:0};
  const options = {root,profile:"north",storage,local:{checkLocalId:async () => "free"},confirm:() => true,
    clock:{now:() => now,monotonic:() => service.time},
    transport:{withIdentity:() => ({request(profile,route,payload,limits,signal) {
      service.calls.push({route,payload,limits,origin:profile.registryOrigin});
      if (route === "/login/logout") return reply({revoked:true});
      if (route === "/v1/plans") return reply(plans);
      const data = route === "/v1/preview" ? service.preview : service.receipt;
      return service.respond ? service.respond(route,data,signal) : reply(data);
    }})}};
  function select(action) {
    const row = wire.commands[action];
    service.command = row.command.valid;
    service.preview = row.preview.valid;
    service.receipt = row.receipt.valid;
    const {expected} = service.command;
    const base = wire.plans.draft.valid.rows[0];
    plans.rows = expected ? [{...base,state:action === "activate" ? "draft" : "active",stamp:{...expected}}] : [];
    for (const data of [service.preview,service.receipt]) data.audience = plans.audience;
  }
  async function login(name = "north",userId = 123) {
    options.profile = value.name = name;
    const from = join(dir,name+".json");
    writeFileSync(from,json(value),{mode:0o600});
    const sha256 = hash(json(value));
    ready(await pinProfile({from,sha256,...(service.sha256 && name === "north" && service.sha256 !== sha256 && {replaceProfile:true})},options));
    const keyName = profileKeys(name,sha256).session;
    const cn = "north-reader-"+userId;
    const csr = execFileSync("openssl",["req","-new","-newkey","ec","-pkeyopt","ec_paramgen_curve:prime256v1",
      "-nodes","-subj","/CN="+cn,"-keyout","user.key"],{cwd:dir,stdio:"pipe"});
    const cert = issue(dir,csr,{cn},now);
    const workspace = new X509Certificate(cert).fingerprint256;
    const pair = {mode:"active",sourceId:value.sourceId,key:readFileSync(join(dir,"user.key"),"utf8"),cert,
      session:identity.session,userId,sha256};
    plans.audience = hash(JSON.stringify(["git.north.example","17",userId,workspace,identity.session]));
    ready(await storage.update(keyName,ready(await storage.snapshot(keyName)).value.generation,() => json(pair)));
    service.sha256 = sha256;
  }
  await login();
  select(action);
  const client = extra => f.pkg.createRegistryClient({...options,...extra});
  const routes = () => service.calls.map(c => c.route);
  const call = (phase,data) => cli(options,args(phase,phase !== "operation" && root),json(data));
  const install = input => f.pkg.installRegistryOperationEvidence?.(input,options);
  return {root,git,dir,location,now,options,client,plans,service,wire,value,login,select,routes,call,install};
}

test("installed CLI previews one command and only applies the separately supplied approval",async t => {
  const {call,service,routes,root,options} = await fixture(t);
  options.local = local;
  const preview = ready(await call("preview",service.command));
  assert.deepEqual(routes(),["/v1/plans","/v1/preview"]);
  assert.deepEqual(preview.value.approved,service.preview.approved);
  assert.deepEqual(preview.value.terms,service.preview.terms);
  assert.deepEqual(preview.value.route,service.preview.route);
  assert.equal((await call("apply",{...preview.value.approved,digest:hash("wrong")})).status,"BLOCKED");
  assert.deepEqual(routes(),["/v1/plans","/v1/preview"]);
  const applied = ready(await call("apply",preview.value.approved));
  assert.equal(applied.value.canEdit,false);
  const {operationId} = preview.value.approved;
  const read = ready(await call("operation",{operationId}));
  assert.equal(read.value.canEdit,false);
  assert.deepEqual(routes(),["/v1/plans","/v1/preview","/v1/plans","/v1/apply","/v2/operations/"+operationId]);
  assert.deepEqual(service.calls.map(c => c.payload && JSON.parse(c.payload)),
    [undefined,service.command,undefined,preview.value.approved,undefined]);
  for (const result of [preview,applied,read,...service.calls.map(c => c.payload?.toString())])
    if (result) assert.ok(!JSON.stringify(result).includes(root));
});

test("strict shared JSON grammar and request limit at exactly 1 MiB",async t => {
  const {options,root,service} = await fixture(t);
  const argv = args("preview",root);
  const input = JSON.stringify(service.command);
  for (const command of [[...argv,"--json"],[...argv,"--mine"],[...args("operation",root)],
      argv.map(a => a === "shared" ? "all" : a),args("apply","relative")])
    assert.equal((await cli(options,command,input)).status,"BLOCKED");
  for (const body of [input+input,input.replace("{",'{"action":"claim",'),"[{}]","null",
    Buffer.from([255]),input.padEnd(MiB+1)]) assert.equal((await cli(options,argv,body)).status,"BLOCKED");
  assert.equal(service.calls.length,0);
  ready(await cli(options,argv,input.padEnd(MiB)));
});

test("every P6 action goes through the verified preview and receipt, including finish then recover",async t => {
  const {client,call,service,select,routes,install,dir,wire} = await fixture(t);
  const api = client();
  for (const action of actions) {
    select(action);
    if (action === "attach") {
      assert.notEqual((await call("preview",service.command)).status,"READY");
      assert.ok(!routes().includes("/v1/preview"));
      const input = {sha256:service.sha256,attachNotice};
      assert.equal((await install({...input,sha256:hash("wrong")}))?.status,"BLOCKED");
      const program = `
        import * as pkg from "planstage";
        const decision = await pkg.installRegistryOperationEvidence?.(${JSON.stringify(input)},
          {profile:"north",confirm:() => true});
        console.log(decision?.status);
      `;
      const status = execFileSync(process.execPath,["--input-type=module","-e",program],
        {cwd:temp,env:{...process.env,HOME:dir},encoding:"utf8"});
      assert.equal(status.trim(),"READY");
      assert.notEqual((await install({...input,attachNotice:{...attachNotice,readers:"Other"}})).status,"READY");
      service.preview.route.readers = "Other";
      assert.notEqual((await call("preview",service.command)).status,"READY");
      service.preview.route.readers = attachNotice.readers;
    }
    const specimen = wire.commands[action];
    const changed = value => ({...value,audience:service.preview.audience});
    service.respond = () => reply(changed(specimen.preview.changed));
    assert.equal((await call("preview",service.command)).status,"UNKNOWN");
    service.respond = undefined;
    const preview = ready(await call("preview",service.command)).value;
    assert.equal(preview.project,"store");
    assert.equal(preview.sourceId,"north-shared");
    const before = routes().length;
    assert.equal((await api.apply(specimen.approval.changed)).status,"BLOCKED");
    assert.equal(routes().length,before);
    const result = ready(await api.apply(preview.approved)).value;
    assert.equal(result.action,action);
    assert.equal(result.canEdit,action === "begin");
    const id = {operationId:preview.approved.operationId};
    const read = ready(await client({root:undefined}).operation(id)).value;
    assert.equal(read.canEdit,false);
    assert.equal(read.receipt.action,action);
    assert.notEqual(read.receipt.canEdit,true);
    const limits = service.calls.slice(-5).map(c => [c.limits.timeoutMs,c.limits.maxBytes/MiB]);
    const slow = ["verify","complete"].includes(action);
    assert.deepEqual(limits,[[5000,8],[slow ? 120000 : 5000,action === "complete" ? 32 : 1],[5000,8],
      [slow ? 120000 : ["claim","begin","renew","release","finish"].includes(action) ? 10000 : 5000,
        ["finish","recover"].includes(action) ? 13 : 1],[5000,13]]);
    const ref = {operationId:"43215678"+id.operationId.slice(8)};
    Object.assign(service.preview.approved,ref);
    if (service.preview.approved.confirmation?.operationId) Object.assign(service.preview.approved.confirmation,ref);
    const another = ready(await api.preview(service.command)).value.approved;
    const receipt = value => reply({...changed(value),...ref,
      ...(action === "finish" && {publication:{...value.publication,...ref}})});
    service.respond = () => receipt(specimen.receipt.changed);
    assert.equal((await api.apply(another)).status,"UNKNOWN");
    assert.equal((await api.operation(ref)).status,"UNKNOWN");
    const count = routes().length;
    assert.notEqual((await api.preview(service.command)).status,"READY");
    assert.equal(routes().length,count);
    service.respond = () => receipt(service.receipt);
    assert.equal(ready(await api.operation(ref)).value.canEdit,false);
    service.respond = undefined;
  }
});

test("incomplete, stale or incompatible reading blocks both POSTs, including attach",async t => {
  const {client,service,plans,routes,select,install,call} = await fixture(t);
  const api = client();
  for (const action of ["claim","attach"]) {
    select(action);
    if (action === "attach") ready(await install({sha256:service.sha256,attachNotice}));
    const original = structuredClone(plans);
    const legacy = {complete:undefined,operationReadVersion:undefined,serviceRevision:undefined};
    const changes = [legacy,{complete:false},{serviceRevision:"older"},{operationReadVersion:1}, {operationReadVersion:undefined}];
    if (action !== "attach") changes.push({rows:[]},{rows:[{...plans.rows[0],stamp:{...plans.rows[0].stamp,revision:2}}]});
    for (const phase of ["preview","apply"]) {
      const input = phase === "preview" ? service.command : ready(await api.preview(service.command)).value.approved;
      const count = routes().length;
      for (const change of changes) {
        Object.assign(plans,original,change);
        const result = await call(phase,input);
        assert.notEqual(result.status,"READY");
        if (change === legacy) assert.deepEqual(result.reasons,[{code:"LIST_COMPLETENESS_UNCONFIRMED"},
          {code:"OPERATION_READ_V2_REQUIRED"},{code:"SERVICE_REVISION_UNCONFIRMED"}]);
      }
      Object.assign(plans,original);
      assert.deepEqual(routes().slice(count),changes.map(() => "/v1/plans"));
      const localClient = client({local:{checkLocalId:async () => "occupied"}});
      assert.equal((await localClient[phase](input)).status,"BLOCKED");
      const unknownClient = client({local:{checkLocalId:async () => "unknown"}});
      assert.equal((await unknownClient[phase](input)).status,"UNKNOWN");
      assert.ok(!routes().slice(count).includes("/v1/"+phase));
    }
    ready(await api.apply(service.preview.approved));
  }
});

test("FR-05 a preview cannot diagnose a superseded list response",async t => {
  const {client,service,routes,options} = await fixture(t);
  let newer;
  const api = client({transport:{withIdentity:() => ({async request(...args) {
    const response = options.transport.withIdentity().request(...args);
    newer = await client({root:undefined}).list({scope:"shared"});
    return reply({...JSON.parse(response.bytes),operationReadVersion:1});
  }})}});
  const previous = await api.preview(service.command);
  assert.equal(newer.status,"READY");
  assert.deepEqual(previous.reasons,[{code:"REQUEST_CHANGED"}]);
  assert.deepEqual(routes(),["/v1/plans","/v1/plans"]);
});

test("another clone, adjacent worktree and a new root inode never inherit approval",async t => {
  const {client,service,root,git,dir,routes,call} = await fixture(t);
  const approved = ready(await call("preview",service.command)).value.approved;
  const other = join(dir,"other");
  const sibling = join(dir,"sibling");
  execFileSync("git",["clone","-q","--local",root,other],{env:{...process.env,GIT_ALLOW_PROTOCOL:"file"}});
  git("worktree","add","--quiet","--detach",sibling,"HEAD");
  const apply = root => client({root,local:{checkLocalId:async () => "free"}}).apply(approved);
  for (const path of [other,sibling]) assert.notEqual((await apply(path)).status,"READY");
  const moved = join(dir,"moved");
  renameSync(root,moved);
  mkdirSync(root);
  renameSync(join(moved,".git"),join(root,".git"));
  assert.notEqual((await apply(root)).status,"READY");
  assert.equal(routes().filter(r => r === "/v1/apply").length,0);
});

for (const action of ["begin","finish"]) test(action+" checkout mismatch before and after the request",async t => {
  const {client,service,root,routes,call} = await fixture(t,action);
  const path = join(root,"openspec/changes/group-demo/tasks.md");
  const api = client();
  const original = readFileSync(path);
  const approved = ready(await call("preview",service.command)).value.approved;
  writeFileSync(path,"before");
  assert.notEqual((await api.apply(approved)).status,"READY");
  assert.ok(!routes().includes("/v1/apply"));
  writeFileSync(path,original);
  service.respond = (_route,data) => {
    writeFileSync(path,"after");
    return reply(data);
  };
  assert.equal((await api.apply(approved)).status,"UNKNOWN");
  assert.equal(readFileSync(path,"utf8"),"after");
  writeFileSync(path,original);
  assert.notEqual((await api.preview(service.command)).status,"READY");
  assert.equal(routes().filter(r => r === "/v1/apply").length,1);
});

for (const remaining of [0,1]) test(remaining ? "1 ms left after checkout" : "expired during checkout",async t => {
  const {client,service,call} = await fixture(t,"begin");
  const api = client();
  const approved = ready(await call("preview",service.command)).value.approved;
  let received = false,reads = 0;
  service.time = 100;
  service.receipt.current.now = service.receipt.current.expiresAt-20;
  service.respond = (_route,data) => {
    received = true;
    service.time = 119;
    return reply(data);
  };
  const real = cp.spawnSync;
  t.mock.method(cp,"spawnSync",(command,args,...rest) => {
    const result = real(command,args,...rest);
    if (received && args.includes("ls-tree")) {
      service.time = 120-remaining;
      reads++;
    }
    return result;
  });
  syncBuiltinESMExports();
  try {
    const result = await api.apply(approved);
    assert.ok(reads > 0);
    if (remaining) return assert.equal(ready(result).value.canEdit,true);
    assert.notEqual(result.value?.canEdit,true);
    assert.equal(result.status,"UNKNOWN");
    assert.notEqual((await api.preview(service.command)).status,"READY");
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test("lost apply and concurrent retry",async t => {
  const {root,location,now,plans,service,call,client} = await fixture(t);
  const approved = ready(await call("preview",service.command)).value.approved;
  const operationId = approved.operationId;
  const url = pathToFileURL(join(bin,"../../dist/")).href;
  const program = `
    import {once} from "node:events";
    import {createRegistryClient} from "${url}index.js";
    import {openState} from "${url}application/core-registry-state.mjs";
    import * as local from "${url}application/core-registry-local.mjs";
    process.send("ready");
    const [{phase,input,root,location,now,plans,receipt}] = await once(process,"message");
    const routes = [];
    const client = createRegistryClient({root,profile:"north",storage:openState(location),local,
      clock:{now:() => now,monotonic:() => performance.now()},
      transport:{withIdentity:() => ({async request(profile,route) {
        routes.push(route);
        if (route === "/v1/apply") throw Error("lost answer");
        return {statusCode:200,bytes:Buffer.from(JSON.stringify(route === "/v1/plans" ? plans : receipt))};
      }})}});
    const result = await client[phase](input);
    process.send({routes,result});
    process.disconnect();
  `;
  async function run(count,phase,input) {
    const children = Array.from({length:count},() => spawn(process.execPath,["--input-type=module","-e",program],
      {stdio:["ignore","ignore","inherit","ipc"]}));
    await Promise.all(children.map(child => once(child,"message")));
    return Promise.all(children.map(async child => {
      const done = once(child,"exit");
      child.send({phase,input,root:phase === "apply" ? root : undefined,location,now,plans,receipt:service.receipt});
      const [response] = await once(child,"message");
      assert.equal((await done)[0],0);
      return response;
    }));
  }
  const both = await run(2,"apply",approved);
  const applyCalls = both.flatMap(row => row.routes).filter(path => path === "/v1/apply").length;
  assert.equal(applyCalls,1);
  for (const {result} of both) assert.notEqual(result.status,"READY");
  assert.notEqual((await client().apply(approved)).status,"READY");
  const [{routes:operationPaths,result}] = await run(1,"operation",{operationId});
  assert.deepEqual(operationPaths,["/v2/operations/"+operationId]);
  assert.equal(ready(result).value.canEdit,false);
  assert.notEqual((await client().apply(approved)).status,"READY");
});

for (const field of ["sourceId","registryOrigin","userId"]) test("source changed "+field,async t => {
  const {client,service,call,value,login,select} = await fixture(t,"complete");
  const approved = ready(await call("preview",service.command)).value.approved;
  const {operationId} = approved;
  service.respond = () => { throw Error("lost"); };
  assert.equal((await client().apply(approved)).status,"UNKNOWN");
  ready(await client().logout());
  if (field === "registryOrigin") value.registryOrigin = "https://different.example";
  if (field === "sourceId") value.sourceId = "different";
  await login("alias",field === "userId" ? 456 : 123);
  service.calls.length = 0;
  assert.notEqual((await client().operation({operationId})).status,"READY");
  select("verify");
  service.command.key.sourceId = value.sourceId;
  assert.notEqual((await client().preview(service.command)).status,"READY");
  const idsSentToNewHost = service.calls.filter(c => c.route.includes(operationId) || c.payload).length;
  assert.equal(idsSentToNewHost,0);
});

for (const kind of ["confirmed","noEffect","verificationRequired"]) test("relogin, summary and "+kind,async t => {
  const {client,service,plans,call,wire,login,select,routes} = await fixture(t,"complete");
  const approved = ready(await call("preview",service.command)).value.approved;
  const {operationId} = approved;
  const read = () => client({root:undefined}).operation({operationId});
  service.respond = () => reply(service.receipt,503);
  assert.equal((await client().apply(approved)).status,"UNKNOWN");
  ready(await client().logout());
  await login("alias");
  const {audience} = plans;
  service.respond = () => reply({...service.receipt,audience});
  assert.equal((await read()).status,"UNKNOWN");
  service.respond = () => reply({...wire.operation.summary.valid,audience});
  const summary = await read();
  assert.equal(summary.status,"UNKNOWN");
  assert.equal(summary.partial,true);
  assert.equal(summary.blocked,true);
  select("verify");
  const blocked = async () => {
    const count = routes().length;
    assert.notEqual((await client().preview(service.command)).status,"READY");
    assert.equal(routes().length,count);
  };
  await blocked();
  const published = kind === "verificationRequired";
  const send = decision => {
    service.respond = () => reply({status:published ? "UNKNOWN" : "READY",reconciliation:{...decision,audience}},
      published ? 503 : 200);
  };
  const pair = wire.reconciliation[kind];
  for (const change of [pair.changed,{digest:hash("wrong")},{owner:456},{expected:{...pair.valid.expected,revision:9}},
      {sourceId:"different"},{evidence:""},{extra:"secret"}]) {
    send({...pair.valid,...change});
    assert.notEqual((await read()).status,"READY");
    await blocked();
  }
  send(pair.valid);
  const result = await read();
  assert.equal(result.status,published ? "UNKNOWN" : "READY");
  assert.equal(result.value?.receipt,undefined);
  assert.notEqual(result.value?.canEdit,true);
  service.respond = undefined;
  if (published) {
    await blocked();
    service.command.subject = wire.reconciliation.verify.changed.subject;
    await blocked();
    service.command.subject = wire.reconciliation.verify.valid.subject;
    service.preview.approved.command = service.command;
    service.receipt.publication = service.command.subject.publication;
  }
  const verify = ready(await client().preview(service.command)).value.approved;
  ready(await client().apply(verify));
  if (published) await blocked();
  assert.notEqual((await client().apply(approved)).status,"READY");
});

for (const [action,phase,size] of [["claim","preview",1],["complete","preview",32],["finish","apply",13],
    ["recover","apply",13],["claim","operation",13]]) test(action+" "+phase+" response limit "+size+" MiB",async t => {
  const {service,call,wire,install} = await fixture(t,action);
  if (action === "recover") {
    const {command:{valid:{key,subject,expected}},receipt:{valid:{publication}}} = wire.commands.finish;
    const originalFinish = {operationId:publication.operationId,key,expected,unit:subject.unit,sha:subject.sha,author:123};
    assert.equal((await call("preview",service.command)).status,"UNKNOWN");
    ready(await install({sha256:service.sha256,originalFinish}));
  }
  const approved = phase === "preview" ? undefined : ready(await call("preview",service.command)).value.approved;
  if (phase === "operation") ready(await call("apply",approved));
  const run = extra => {
    service.respond = (_route,data) => ({statusCode:200,bytes:Buffer.from(JSON.stringify(data).padEnd(size*MiB+extra))});
    return call(phase,phase === "operation" ? {operationId:approved.operationId} : approved ?? service.command);
  };
  if (phase === "apply") {
    ready(await run(0));
    const next = await fixture(t,action);
    if (action === "recover") {
      const {command:{valid:{key,subject,expected}},receipt:{valid:{publication}}} = next.wire.commands.finish;
      ready(await next.install({sha256:next.service.sha256,
        originalFinish:{operationId:publication.operationId,key,expected,unit:subject.unit,sha:subject.sha,author:123}}));
    }
    const input = ready(await next.call("preview",next.service.command)).value.approved;
    next.service.respond = (_route,data) => ({statusCode:200,bytes:Buffer.from(JSON.stringify(data).padEnd(size*MiB+1))});
    assert.equal((await next.call("apply",input)).status,"UNKNOWN");
  } else {
    assert.equal((await run(1)).status,"UNKNOWN");
    ready(await run(0));
  }
});

test("close cancels a transport ignoring its signal and leaves the submitted intent unresolved",async t => {
  const {service,client,call,routes} = await fixture(t);
  const approved = ready(await call("preview",service.command)).value.approved;
  const api = client();
  let cancellation;
  service.respond = (_route,_data,signal) => {
    cancellation = signal;
    api.close();
    return new Promise(() => {});
  };
  assert.equal((await api.apply(approved)).status,"UNKNOWN");
  assert.equal(cancellation.aborted,true);
  assert.notEqual((await client().apply(approved)).status,"READY");
  assert.equal(routes().filter(path => path === "/v1/apply").length,1);
});

test("process death before transport writes bytes never allows sending the intent again",async t => {
  const {root,location,now,plans,service,call,client,routes} = await fixture(t);
  const approved = ready(await call("preview",service.command)).value.approved;
  const {operationId} = approved;
  const url = pathToFileURL(join(bin,"../../dist/")).href;
  const program = `
    import {createRegistryClient} from "${url}index.js";
    import {openState} from "${url}application/core-registry-state.mjs";
    import {readFileSync} from "node:fs";
    const {root,location,now,plans,approved} = JSON.parse(readFileSync(0));
    const api = createRegistryClient({root,profile:"north",storage:openState(location),
      clock:{now:() => now,monotonic:() => performance.now()},local:{checkLocalId:async () => "free"},
      transport:{withIdentity:() => ({request(profile,route) {
        if (route === "/v1/apply") process.exit(77);
        return {statusCode:200,bytes:Buffer.from(JSON.stringify(plans))};
      }})}});
    await api.apply(approved);
  `;
  const child = cp.spawnSync(process.execPath,["--input-type=module","-e",program],
    {input:json({root,location,now,plans,approved})});
  assert.equal(child.status,77,child.stderr.toString());
  service.calls.length = 0;
  for (const status of [404,503]) {
    service.respond = () => reply({status:"UNKNOWN"},status);
    assert.equal((await client().operation({operationId})).status,"UNKNOWN");
    assert.notEqual((await client().apply(approved)).status,"READY");
    assert.notEqual((await client().preview(service.command)).status,"READY");
  }
  assert.deepEqual(routes(),Array(2).fill("/v2/operations/"+operationId));
});

for (const stage of ["before","during","denied","replayed"]) test("begin "+stage,async t => {
  const {service,call,login,client,routes} = await fixture(t,"begin");
  const approved = ready(await call("preview",service.command)).value.approved;
  if (stage === "before") await login();
  service.respond = async (_route,data) => {
    if (stage === "during") await login();
    if (stage === "denied") return reply({status:"BLOCKED",reasons:[{code:"secret"}]},403);
    if (stage === "replayed") return reply({...data,replayed:true,canEdit:false});
    return reply(data);
  };
  const result = await client().apply(approved);
  assert.notEqual(result.value?.canEdit,true);
  assert.doesNotMatch(JSON.stringify(result),/secret/);
  if (stage === "before") assert.ok(!routes().includes("/v1/apply"));
  else if (stage === "replayed") assert.equal(result.status,"READY");
  else {
    assert.equal(result.status,"UNKNOWN");
    assert.notEqual((await client().preview(service.command)).status,"READY");
  }
});

for (const change of ["file","time","session","io"]) test("late change while saving begin receipt: "+change,async t => {
  const {client,call,service,options,root,login,routes} = await fixture(t,"begin");
  const approved = ready(await call("preview",service.command)).value.approved;
  const path = join(root,"openspec/changes/group-demo/tasks.md");
  const original = readFileSync(path);
  const {storage} = options;
  let received = false,modified = false;
  service.respond = (_route,data) => {
    received = true;
    return reply(data);
  };
  const api = client({storage:{...storage,async update(...args) {
    if (modified && change === "io") return {status:"UNKNOWN",reasons:[{code:"STATE_IO"}]};
    const result = await storage.update(...args);
    if (received && !modified) {
      modified = true;
      if (change === "file" || change === "io") writeFileSync(path,"late");
      if (change === "time") service.time = 1800000;
      if (change === "session") await login();
    }
    return result;
  }}});
  const result = await api.apply(approved);
  assert.ok(modified);
  assert.equal(result.status,"UNKNOWN");
  assert.notEqual(result.value?.canEdit,true);
  writeFileSync(path,original);
  const count = routes().length;
  assert.notEqual((await client().preview(service.command)).status,"READY");
  assert.equal(routes().length,count);
});

test("session expires inside the final Git check",async t => {
  const {client,call,service,options,now,routes} = await fixture(t,"begin");
  const approved = ready(await call("preview",service.command)).value.approved;
  let received = false,saved = false,expired = false;
  service.respond = (_route,data) => {
    received = true;
    return reply(data);
  };
  const {storage} = options;
  const api = client({clock:{...options.clock,now:() => expired ? now+3600000 : now},
    storage:{...storage,async update(...args) {
      const result = await storage.update(...args);
      if (received) saved = true;
      return result;
    }}});
  const real = cp.spawnSync;
  t.mock.method(cp,"spawnSync",(command,args,...rest) => {
    const result = real(command,args,...rest);
    if (saved && args.includes("ls-tree")) expired = true;
    return result;
  });
  syncBuiltinESMExports();
  try {
    const result = await api.apply(approved);
    assert.ok(expired);
    assert.equal(result.status,"UNKNOWN");
    const count = routes().length;
    assert.notEqual((await client().preview(service.command)).status,"READY");
    assert.equal(routes().length,count);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test("a later session cannot inherit the narrow verification exception by reading a summary",async t => {
  const {client,call,login,service,wire,plans,select,routes} = await fixture(t,"complete");
  const approved = ready(await call("preview",service.command)).value.approved;
  const {operationId} = approved;
  service.respond = () => { throw Error("lost"); };
  assert.equal((await client().apply(approved)).status,"UNKNOWN");
  const {verificationRequired,verify} = wire.reconciliation;
  service.respond = () => reply({status:"UNKNOWN",reconciliation:{...verificationRequired.valid,audience:plans.audience}},503);
  assert.equal((await client().operation({operationId})).reconciliation.phase,"published");
  await login();
  service.respond = () => reply({...wire.operation.summary.valid,audience:plans.audience});
  assert.equal((await client().operation({operationId})).partial,true);
  select("verify");
  service.preview.approved.command = verify.valid;
  service.respond = undefined;
  const count = routes().length;
  assert.notEqual((await client().preview(verify.valid)).status,"READY");
  assert.equal(routes().length,count);
});

for (const phase of ["preview","apply"]) test("certificate expires immediately before "+phase,async t => {
  const {client,call,service,options,now,routes} = await fixture(t,"begin");
  const input = phase === "preview" ? service.command : ready(await call("preview",service.command)).value.approved;
  let expired = false,armed = phase === "preview";
  const api = client({storage:{...options.storage,async update(...args) {
    const result = await options.storage.update(...args);
    if (result.value?.bytes.length) armed = true;
    return result;
  }},clock:{...options.clock,now:() => expired ? now+3600000 : now}});
  const real = cp.spawnSync;
  t.mock.method(cp,"spawnSync",(command,args,...rest) => {
    const result = real(command,args,...rest);
    if (armed && args.includes("ls-tree")) expired = true;
    return result;
  });
  syncBuiltinESMExports();
  try {
    assert.notEqual((await api[phase](input)).status,"READY");
    assert.ok(expired);
    assert.ok(!routes().includes("/v1/"+phase));
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test("a new coordinator needs independent evidence even on the same machine",async t => {
  const {client,call,select,login,install,service} = await fixture(t,"finish");
  const approved = ready(await call("preview",service.command)).value.approved;
  const receipt = ready(await client().apply(approved)).value;
  const {key,expected,subject:{unit,sha}} = approved.command;
  const originalFinish = {key,expected,unit,sha,operationId:approved.operationId,author:receipt.publication.author};
  await login("north",456);
  select("recover");
  assert.equal((await call("preview",service.command)).status,"UNKNOWN");
  ready(await install({sha256:service.sha256,originalFinish}));
  const recover = ready(await call("preview",service.command)).value.approved;
  assert.equal(ready(await client().apply(recover)).value.publication.state,"confirmed");
});

test("published complete rejects noEffect and stale grounds A after B even across verification",async t => {
  const {client,service,wire,call,plans,select} = await fixture(t,"complete");
  const approved = ready(await call("preview",service.command)).value.approved;
  service.respond = () => { throw Error("lost"); };
  assert.equal((await client().apply(approved)).status,"UNKNOWN");
  async function decision(input) {
    const published = input.decision === "verificationRequired";
    service.respond = () => reply({status:published ? "UNKNOWN" : "READY",reconciliation:{...input,audience:plans.audience}},
      published ? 503 : 200);
    const result = await client().operation({operationId:approved.operationId});
    service.respond = undefined;
    return result;
  }
  const {verificationRequired:{valid:a},noEffect:{valid:none},verify:{valid:command}} = wire.reconciliation;
  const b = {...a,target:"b".repeat(40),evidence:hash("proof b")};
  assert.equal((await decision(a)).reconciliation.target,a.target);
  assert.notEqual((await decision(none)).status,"READY");
  select("verify");
  service.preview.approved.command = command;
  service.receipt.publication = command.subject.publication;
  const stale = ready(await client().preview(command)).value.approved;
  assert.equal((await decision(b)).reconciliation.target,b.target);
  assert.notEqual((await client().apply(stale)).status,"READY");
  assert.equal((await decision(a)).reconciliation,undefined);
  service.preview.approved.operationId = service.receipt.operationId = "75678901-0000-4000-8000-000000000001";
  const fresh = ready(await client().preview(command)).value.approved;
  ready(await client().apply(fresh));
  assert.notEqual((await decision(none)).status,"READY");
  assert.equal((await decision(a)).reconciliation,undefined);
  assert.equal((await decision(b)).reconciliation,undefined);
});

for (const expiry of ["lease","certificate"]) test("no edit when "+expiry+" expires releasing storage lock",async t => {
  const {client,call,service,options,now} = await fixture(t,"begin");
  const approved = ready(await call("preview",service.command)).value.approved;
  const {storage} = options;
  let released = false;
  const api = client({clock:{...options.clock,now:() => released && expiry === "certificate" ? now+3600000 : now},
    storage:{...storage,async exclusive(...args) {
      const result = await storage.exclusive(...args);
      if (result.value?.canEdit) {
        released = true;
        if (expiry === "lease") service.time = 1800000;
      }
      return result;
    }}});
  const result = ready(await api.apply(approved));
  assert.ok(released);
  assert.equal(result.value.canEdit,false);
});

for (const action of ["complete","finish","claim"]) test("immutable "+action+" receipt survives replay",async t => {
  const {client,call,service} = await fixture(t,action);
  const approved = ready(await call("preview",service.command)).value.approved;
  const {operationId} = approved;
  ready(await client().apply(approved));
  const read = () => client().operation({operationId});
  if (action === "complete") {
    const sha256 = hash("other receipt");
    service.receipt.receipt = {sha256,id:"sha256:"+sha256};
  } else if (action === "finish") {
    Object.assign(service.receipt.publication,{state:"confirmed",publisher:123,head:"c".repeat(40)});
    ready(await read());
    service.receipt.publication.head = "d".repeat(40);
  } else {
    service.receipt.current.now++;
    service.receipt.replayed = true;
    ready(await read());
    service.receipt.lease.leaseId = hash("other lease");
  }
  assert.equal((await read()).status,"UNKNOWN");
});

test("reconciliation evidence cannot be replaced by another assertion",async t => {
  const {client,service,wire,call,plans} = await fixture(t,"complete");
  const approved = ready(await call("preview",service.command)).value.approved;
  service.respond = () => { throw Error("lost"); };
  assert.equal((await client().apply(approved)).status,"UNKNOWN");
  const {operationId} = approved;
  const decision = {...wire.reconciliation.confirmed.valid,audience:plans.audience};
  service.respond = () => reply({status:"READY",reconciliation:decision});
  ready(await client().operation({operationId}));
  ready(await client().operation({operationId}));
  decision.evidence = hash("different evidence");
  assert.equal((await client().operation({operationId})).status,"UNKNOWN");
});

for (const change of ["file","session","release"]) test("late "+change+" after unlocking disables editing",async t => {
  const {client,call,service,options,root,login,select,plans} = await fixture(t,"begin");
  const approved = ready(await call("preview",service.command)).value.approved;
  const {storage} = options;
  let changed = false;
  const api = client({storage:{...storage,async exclusive(...args) {
    const result = await storage.exclusive(...args);
    if (result.value?.canEdit) {
      if (change === "file") writeFileSync(join(root,"openspec/changes/group-demo/tasks.md"),"late");
      if (change === "session") await login();
      if (change === "release") {
        const {stamp} = result.value;
        select("release");
        plans.rows[0].stamp = service.command.expected = stamp;
        service.preview.approved.command = service.command;
        service.receipt.stamp = stamp;
        const release = ready(await client().preview(service.command)).value.approved;
        ready(await client().apply(release));
      }
      changed = true;
    }
    return result;
  }}});
  const result = ready(await api.apply(approved));
  assert.ok(changed);
  assert.equal(result.value.canEdit,false);
});

for (const next of ["verificationRequired","confirmed"]) test("interrupted "+next+" cannot reuse the previous exception",async t => {
  const {client,call,service,wire,plans,options,select,routes} = await fixture(t,"complete");
  const {verificationRequired:{valid:a},confirmed,verify:{valid:command}} = wire.reconciliation;
  const approved = ready(await call("preview",service.command)).value.approved;
  const id = {operationId:approved.operationId};
  service.respond = () => { throw Error("lost"); };
  assert.equal((await client().apply(approved)).status,"UNKNOWN");
  const answer = (value,ready = false) => reply({status:ready ? "READY" : "UNKNOWN",
    reconciliation:{...value,audience:plans.audience}},ready ? 200 : 503);
  service.respond = () => answer(a);
  assert.equal((await client().operation(id)).reconciliation.target,a.target);
  const changed = next === "confirmed" ? confirmed.valid : {...a,target:"b".repeat(40),evidence:hash("proof b")};
  const {storage} = options;
  let writes = 0;
  const broken = client({storage:{...storage,update(...args) {
    if (++writes === 2) return {status:"UNKNOWN",reasons:[{code:"STATE_IO"}]};
    return storage.update(...args);
  }}});
  const send = () => answer(changed,next === "confirmed");
  service.respond = send;
  assert.equal((await broken.operation(id)).status,"UNKNOWN");
  assert.equal(writes,2);
  select("verify");
  service.preview.approved.command = command;
  service.respond = undefined;
  const count = routes().length;
  assert.notEqual((await client().preview(command)).status,"READY");
  assert.equal(routes().length,count);
  service.respond = send;
  const result = await client().operation(id);
  if (next === "confirmed") assert.equal(result.status,"READY");
  else {
    assert.equal(result.reconciliation.target,changed.target);
    service.respond = undefined;
    ready(await client().preview(command));
  }
});

test("complete receipt agrees with prior confirmed evidence",async t => {
  const {client,call,service,wire,plans} = await fixture(t,"complete");
  const approved = ready(await call("preview",service.command)).value.approved;
  const id = {operationId:approved.operationId};
  service.respond = () => { throw Error("lost"); };
  assert.equal((await client().apply(approved)).status,"UNKNOWN");
  service.respond = () => reply({status:"READY",reconciliation:{...wire.reconciliation.confirmed.valid,
    audience:plans.audience}});
  ready(await client().operation(id));
  const sha256 = hash("wrong");
  service.respond = () => reply({...service.receipt,receipt:{id:"sha256:"+sha256,sha256}});
  assert.equal((await client().operation(id)).status,"UNKNOWN");
  service.respond = undefined;
  ready(await client().operation(id));
});

for (const phase of ["preview","apply"]) test("session changed during last Git check before "+phase,async t => {
  const {client,call,service,options,location,routes} = await fixture(t,"begin");
  const input = phase === "preview" ? service.command : ready(await call("preview",service.command)).value.approved;
  let changed = false,armed = phase === "preview";
  const api = client({storage:{...options.storage,async update(...args) {
    const result = await options.storage.update(...args);
    if (result.value?.bytes.length) armed = true;
    return result;
  }}});
  const url = pathToFileURL(join(bin,"../../dist/application/core-registry-state.mjs")).href;
  const name = profileKeys("north",service.sha256).session;
  const real = cp.spawnSync;
  t.mock.method(cp,"spawnSync",(command,args,...rest) => {
    const result = real(command,args,...rest);
    if (!changed && armed && args.includes("ls-tree")) {
      const updated = real(process.execPath,["--input-type=module","-e",`
        import {openState} from "${url}";
        const result = await openState(${JSON.stringify(location)}).update("${name}",1,bytes => bytes);
        if (result.status !== "READY") process.exit(1);
      `]);
      changed = updated.status === 0;
    }
    return result;
  });
  syncBuiltinESMExports();
  try {
    assert.notEqual((await api[phase](input)).status,"READY");
    assert.ok(changed);
    assert.ok(!routes().includes("/v1/"+phase));
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

for (const phase of ["preview","apply"]) test("file changes while acquiring session lock before "+phase,async t => {
  const {client,call,service,options,root,routes} = await fixture(t,"begin");
  const input = phase === "preview" ? service.command : ready(await call("preview",service.command)).value.approved;
  const {storage} = options;
  let inspected = false,modified = false;
  const api = client({storage:{...storage,exclusive(name,work) {
    if (inspected && !modified && name === "north") {
      writeFileSync(join(root,"openspec/changes/group-demo/tasks.md"),"late");
      modified = true;
    }
    return storage.exclusive(name,work);
  }}});
  const real = cp.spawnSync;
  t.mock.method(cp,"spawnSync",(command,args,...rest) => {
    const result = real(command,args,...rest);
    if (args.includes("ls-tree")) inspected = true;
    return result;
  });
  syncBuiltinESMExports();
  try {
    assert.notEqual((await api[phase](input)).status,"READY");
    assert.ok(modified);
    assert.ok(!routes().includes("/v1/"+phase));
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});
