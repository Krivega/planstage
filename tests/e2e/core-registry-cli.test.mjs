import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { bin, legacyProject, manifest, projectEnv, temp } from "../helpers/packed.mjs";
import { installedModule } from "../helpers/openspec.mjs";
import { installed } from "../helpers/scenario.mjs";
import { catalog, ready } from "../helpers/core-public.mjs";
import { hash, profile, identity, wireExamples } from "../helpers/registry-client.mjs";
import { authority, issue } from "../helpers/registry-client-certificates.mjs";

async function cli(args,options,write) {
  assert.ok(existsSync(join(bin,"../../dist/cli/registry.mjs")),"installed registry CLI");
  const {runRegistry} = await installedModule("cli/registry");
  let stdout = "";
  const code = await runRegistry(args,{stdout:{write(chunk) { stdout += chunk; write?.(chunk); }}},options);
  return {code,stdout};
}

const shared = ["list","--scope","shared","--profile","north"];
const login = ["login","--profile","north"];
const status = ["status","--profile","north"];
const logout = ["logout","--profile","north"];

test("registry and literal all preserve Markdown and Core commands in the installed binary",async t => {
  const {cwd,run,create} = legacyProject();
  appendFileSync(join(cwd,".planstage/config.yaml"),"scopes:\n  all: {}\n");
  const {id} = run([...create,"--scope","all"]);
  assert.deepEqual(run(["list","--scope","all"]).plans.map(row => [row.scope,row.id]),[["all",id]]);
  const core = await catalog(t);
  assert.deepEqual(ready(core.run(["core","list"])).plans,[]);
  for (const action of ["registry-init","registry-bind"])
    assert.equal(core.run(["core",action],2).reasons[0].code,"SOURCE_UNCONFIRMED");
  assert.equal(typeof core.pkg.createCoreClient,"function");
  const bad = run(["registry",...shared,"--json"],1);
  assert.deepEqual(bad,{status:"BLOCKED",reasons:[{code:"INVALID_REQUEST"}]});
});

test("rejects malformed calls before consulting any provider or opening state",async () => {
  let ioCalls = 0;
  const options = new Proxy({},{get() { ioCalls++; throw Error("unexpected provider"); }});
  const local = ["list","--scope","local"];
  for (const args of [
    [],["list"],["list","--scope","all"],["list","--scope","shared"],[...shared,"--json"],
    [...shared,"--scope","local"],[...shared,"extra"],[...shared,"--root","/tmp"],[...shared,"--state","bad"],
    [...shared,"--mine","--owner","123"],[...shared,"--archive","--archive"],[...shared,"--owner"," "],
    [...local,"--root","relative"],[...local,"--profile","north"],[...local,"--check"],[...local,"--from","/file"],
    [...status,"--profile","south"],[...status,"--check","--check"],[...logout,"--check"],
    [...login,"--replace-profile"],[...login,"--from","/file"],[...login,"--sha256","f".repeat(64)],
    [...login,"--from","/file","--sha256","bad"],["status","--profile","../leak"],
    ["install-policy","--from","relative","--sha256","f".repeat(64)],["preview","--profile","north"],
  ]) {
    const {code,stdout} = await cli([...args,"--json"],options);
    assert.deepEqual([code,JSON.parse(stdout)],[1,{status:"BLOCKED",reasons:[{code:"INVALID_REQUEST"}]}],args.join(" "));
    assert.equal(ioCalls,0);
  }
});

async function fixture(t) {
  const coordination = {registry:"local",exclusivity:"task"};
  const delivery = {target:"trunk",server:"git.north.example"};
  const f = await catalog(t,{coordination,defaults:{execution:{dependency:"delivered"},checks:{policy:"explicit"},
    delivery:{strategy:"stage",provider:"gitlab",...delivery}},constraints:{delivery,
      execution:{byDeliveryStrategy:{stage:{dependency:"delivered",stageDependency:"delivered"}}}}});
  const {createRegistryClient} = f.pkg;
  assert.equal(typeof createRegistryClient,"function");
  const home = realpathSync(mkdtempSync(join(temp,"account-")));
  const {openState} = await installedModule("application/core-registry-state");
  const {verifyList} = await installedModule("application/core-registry-list");
  const {createStateClient} = await installedModule("kernel/revisions");
  const value = profile("north");
  value.ca = authority(home,"server");
  value.clientCa = authority(home,"client");
  writeFileSync(join(home,"client.pem"),value.clientCa);
  const now = Date.now();
  value.expiresAt = now+86400000;
  const port = createServer().listen(0,"127.0.0.1");
  await once(port,"listening");
  value.identity.redirectUri = "http://127.0.0.1:"+port.address().port+"/return";
  await new Promise(resolve => port.close(resolve));
  const policyHash = ready(await f.api.read({action:"settings"})).policy.policyHash;
  Object.assign(value.policy,{project:"store",store:"main",coreVersions:[manifest.version],
    projectHash:f.options.projectBinding.projectHash,policyHash});
  const state = createStateClient({root:f.root,project:"store",store:"main",policyHash,coordination});
  ready(await state.setPolicy(0,policyHash,{}));
  const pin = () => {
    const from = join(home,"profile.json");
    const bytes = JSON.stringify(value);
    writeFileSync(from,bytes,{mode:0o600});
    return {from,sha256:hash(bytes)};
  };
  const plans = wireExamples("north").plans.active.valid;
  const row = plans.rows[0];
  for (const field of [row.key,row.stamp]) Object.assign(field,{project:"store",store:"main"});
  row.leases = [{unit:"T1",owner:"123",expiresAt:now+60000},{unit:"T2",owner:"456",expiresAt:now+60000}];
  const calls = [];
  const reply = data => ({statusCode:200,bytes:Buffer.from(JSON.stringify(data))});
  const service = {get:() => reply(plans)};
  const challengeState = Buffer.alloc(32,7).toString("base64url");
  const browser = {async open(url) {
    calls.push("browser");
    const start = await fetch(url,{redirect:"manual"});
    assert.equal(start.status,302);
    await fetch(value.identity.redirectUri+"?state="+challengeState+"&code=test-code");
  }};
  const transport = {
    async request({identity:auth,sourceId},route,bytes) {
      calls.push(route);
      const body = JSON.parse(bytes);
      if (route === "/login/begin") return reply({state:challengeState,url:auth.authorizationUrl+"?"+new URLSearchParams({
        response_type:"code",client_id:auth.clientId,scope:"read_user",redirect_uri:auth.redirectUri,
        state:challengeState,code_challenge:body.challenge,code_challenge_method:"S256",
      })});
      assert.equal(route,"/login/confirm");
      const cert = issue(home,body.csr,{},now);
      const workspace = new X509Certificate(cert).fingerprint256;
      plans.audience = hash(JSON.stringify(["git.north.example","17",123,workspace,identity.session]));
      return reply({session:identity.session,sourceId,userId:123,cert});
    },
    withIdentity:() => ({async request(_profile,route,_payload,_limits,signal) {
      calls.push(route);
      if (route === "/login/logout") return reply({revoked:true});
      assert.equal(route,"/v1/plans");
      return service.get(signal);
    }}),
  };
  const offline = {storage:openState(join(home,".planstage-registry")),clock:{now:() => now,monotonic:() => performance.now()},
    confirm:() => true,local:await installedModule("application/core-registry-local")};
  const providers = {...offline,transport,browser,verifyList};
  const client = extra => createRegistryClient({...providers,profile:"north",...extra});
  return {client,createRegistryClient,providers,offline,home,root:f.root,calls,plans,service,pin,value};
}

test("installed API installs offline without ambient transport, CLI reads the same physical checkout",async t => {
  const {createRegistryClient,providers,offline,root,calls,pin,value} = await fixture(t);
  const api = createRegistryClient({...offline,root});
  const source = pin();
  assert.equal((await api.installPolicy({...source,from:"https://config.example/profile"})).reasons[0].code,
    "BOOTSTRAP_REQUIRED");
  assert.deepEqual(ready(await api.installPolicy(source)).value,value.policy);
  assert.equal((await api.login(source)).status,"BLOCKED");
  const args = ["list","--scope","local","--root",root,"--json"];
  const {code,stdout} = await cli(args,providers);
  assert.equal(code,0,stdout);
  assert.deepEqual(JSON.parse(stdout).local.rows,[]);
  assert.deepEqual(calls,[]);
  api.close();
});

test("FR-05 explains a legacy list in text and JSON, including status --check",async t => {
  const {client,providers,calls,plans,pin} = await fixture(t);
  const api = client();
  ready(await api.login(pin()));
  delete plans.complete;
  delete plans.operationReadVersion;
  delete plans.serviceRevision;
  const before = calls.length;
  const reasons = [{code:"LIST_COMPLETENESS_UNCONFIRMED"},{code:"OPERATION_READ_V2_REQUIRED"},
    {code:"SERVICE_REVISION_UNCONFIRMED"}];
  for (const [args,exit] of [[shared,2],[[...status,"--check"],1]]) {
    const {code,stdout} = await cli(args,providers);
    assert.equal(code,exit);
    assert.match(stdout,/полнот/);
    assert.match(stdout,/v2/);
    assert.match(stdout,/редакци/);
    assert.doesNotMatch(stdout,/group-demo|участник/i);
    const json = await cli([...args,"--json"],providers);
    assert.equal(json.code,exit);
    const result = JSON.parse(json.stdout);
    assert.deepEqual(result.reasons,reasons);
    assert.equal(result.shared?.rows,undefined);
  }
  plans.audience = hash("wrong");
  assert.deepEqual(JSON.parse((await cli([...shared,"--json"],providers)).stdout).reasons,[{code:"INVALID_RESPONSE"}]);
  assert.deepEqual(JSON.parse((await cli([...status,"--check","--json"],providers)).stdout).reasons,[{code:"LIST_INVALID"}]);
  assert.deepEqual(calls.slice(before),Array(6).fill("/v1/plans"));
  ready(await api.logout());
  api.close();
});

test("installed login, check, filters, logout and explicit replacement",async t => {
  const {client,providers,calls,plans,pin,value} = await fixture(t);
  const source = pin();
  const flags = ({from,sha256}) => ["--from",from,"--sha256",sha256];
  const agent = await cli([...login,...flags(source),"--json"],providers);
  assert.equal(agent.code,1);
  assert.deepEqual(calls,[]);
  assert.equal(JSON.parse(agent.stdout).reasons[0].code,"INTERACTIVE_REQUIRED");
  const first = ready(await client().login(source));
  assert.equal(first.value.userId,123);
  assert.doesNotMatch(JSON.stringify(first),/PRIVATE|CERTIFICATE|test-code/);
  const local = await cli([...status,"--json"],providers);
  assert.equal(JSON.parse(local.stdout).value.remote,"notChecked");
  assert.deepEqual(calls,["/login/begin","browser","/login/confirm","/v1/plans"]);
  const checked = await cli([...status,"--check","--json"],providers);
  assert.equal(JSON.parse(checked.stdout).value.remote,"checked");
  assert.doesNotMatch(checked.stdout,/group-demo|CERTIFICATE|PRIVATE/);
  assert.equal(calls.filter(route => route === "/v1/plans").length,2);
  const text = (await cli(status,providers)).stdout;
  assert.match(text,/123/);
  assert.match(text,/срок|до /i);
  assert.match(text,/--check/);
  const mine = JSON.parse((await cli([...shared,"--history","--mine","--state","active","--json"],providers)).stdout);
  assert.deepEqual(mine.shared.rows[0].leases.map(lease => lease.owner),["123"]);
  assert.deepEqual(mine.shared.rows[0].history,plans.rows[0].history);
  const owner = JSON.parse((await cli([...shared,"--owner","456","--json"],providers)).stdout);
  assert.deepEqual(owner.shared.rows[0].leases.map(lease => lease.owner),["456"]);
  const listed = (await cli(shared,providers)).stdout;
  assert.match(listed,/group-demo/);
  assert.match(listed,/123/);
  assert.match(listed,/истори/i);
  for (const filter of [["--archive"],["--state","draft"]])
    assert.deepEqual(JSON.parse((await cli([...shared,...filter,"--json"],providers)).stdout).shared.rows,[]);
  const revoked = await cli([...logout,"--json"],providers);
  assert.deepEqual(JSON.parse(revoked.stdout).value,{revoked:true});
  value.revision++;
  const replace = [...login,...flags(pin())];
  const io = {stdin:{isTTY:true},stderr:{isTTY:true,write() {}},stdout:{write() {}}};
  const {runRegistry} = await installedModule("cli/registry");
  assert.equal(await runRegistry(replace,io,providers),1);
  assert.equal(await runRegistry([...replace,"--replace-profile"],io,providers),0);
  const restarted = client();
  assert.equal(ready(await restarted.status()).value.revision,value.revision);
  ready(await restarted.logout());
  restarted.close();
});

test("local fragment precedes response and timeout, one document matches the public API",async t => {
  const {client,root,providers,service,pin} = await fixture(t);
  const local = {...providers.local,async readLocal(...args) {
    const result = await providers.local.readLocal(...args);
    return {...result,readAt:new Date(providers.clock.now()).toISOString()};
  }};
  const api = client({root,local});
  ready(await api.login(pin()));
  const args = ["list","--scope","all","--root",root,"--profile","north","--json"];
  const apiList = ready(await api.list({scope:"all"}));
  const result = await cli(args,{...providers,local});
  assert.equal(result.code,0);
  assert.deepEqual(JSON.parse(result.stdout),apiList);
  const first = Promise.withResolvers();
  let timedOut = false;
  service.get = signal => new Promise(resolve => signal.addEventListener("abort",() => {
    timedOut = true;
    resolve();
  }));
  const pending = cli(args,{...providers,local},first.resolve);
  const fragment = await first.promise;
  assert.match(fragment,/^\{"local":/);
  assert.equal(timedOut,false);
  const {code,stdout} = await pending;
  assert.equal(timedOut,true);
  assert.equal(code,2);
  const response = JSON.parse(stdout);
  assert.deepEqual(response.local,apiList.local);
  assert.equal(response.shared.status,"UNKNOWN");
  assert.equal(response.partial,true);
  api.close();
});

test("close aborts in-flight reads and never revokes a different client's session",async t => {
  const {client,service,pin,calls} = await fixture(t);
  const api = client();
  ready(await api.login(pin()));
  const started = Promise.withResolvers();
  service.get = signal => { started.resolve(signal); return new Promise(() => {}); };
  const reading = api.list({scope:"shared"});
  const signal = await started.promise;
  api.close();
  assert.equal(signal.aborted,true);
  const result = await reading;
  assert.equal(result.status,"UNKNOWN");
  assert.equal(result.shared.rows,undefined);
  assert.notEqual((await api.status()).status,"READY");
  assert.ok(!calls.includes("/login/logout"));
  const other = client();
  assert.equal(ready(await other.status()).value.session,"active");
  other.close();
});

test("installed CLI handles JSON with an isolated home and no automatic login",async () => {
  const home = realpathSync(mkdtempSync(join(temp,"offline-")));
  const run = args => spawnSync(process.execPath,[bin,"registry",...args,"--json"],{
    cwd:home,env:projectEnv(home),encoding:"utf8",timeout:10000,
  });
  const result = run(login);
  assert.equal(result.status,1,result.stderr);
  assert.equal(JSON.parse(result.stdout).reasons[0].code,"INTERACTIVE_REQUIRED");
  const missing = run(shared);
  assert.equal(missing.status,2,missing.stderr);
  assert.equal(JSON.parse(missing.stdout).shared.reasons[0].code,"PROFILE_MISSING");
});

test("close cancels profile download and stops installation before confirmation",async t => {
  const {createRegistryClient,offline,pin,value} = await fixture(t);
  const started = Promise.withResolvers();
  let confirmed = false;
  const api = createRegistryClient({...offline,confirm:() => { confirmed = true; return true; },
    async bootstrap(_from,signal) {
      started.resolve(signal);
      await once(signal,"abort");
      return {status:"READY",value:Buffer.from(JSON.stringify(value))};
    }});
  const pending = api.installPolicy({...pin(),from:"https://config.example/profile"});
  const signal = await started.promise;
  api.close();
  assert.ok(signal.aborted);
  assert.notEqual((await pending).status,"READY");
  assert.equal(confirmed,false);
});

test("close cancels an explicit logout without treating cancellation as revocation",async t => {
  const {client,providers,pin} = await fixture(t);
  const started = Promise.withResolvers();
  const api = client();
  ready(await api.login(pin()));
  const orig = providers.transport.withIdentity;
  providers.transport.withIdentity = () => ({request:async (_profile,_route,_bytes,_limits,signal) => {
    started.resolve(signal);
    await once(signal,"abort");
    throw Error("cancelled");
  }});
  const pending = api.logout();
  const signal = await started.promise;
  api.close();
  assert.ok(signal.aborted);
  assert.equal((await pending).status,"UNKNOWN");
  providers.transport.withIdentity = orig;
  const next = client();
  assert.equal(ready(await next.status()).value.session,"revoking");
  ready(await next.logout());
  next.close();
});

test("the offline installed command ignores an executable supplied by the checkout",async t => {
  const {root,providers,home,pin,calls} = await fixture(t);
  const {from,sha256} = pin();
  const installed = await cli(["install-policy","--from",from,"--sha256",sha256,"--json"],providers);
  assert.equal(installed.code,0,installed.stdout);
  assert.deepEqual(calls,[]);
  writeFileSync(join(root,"git"),"#!/bin/sh\necho invoked > ran-git\nexit 1\n",{mode:0o700});
  const result = spawnSync(process.execPath,[bin,"registry","list","--scope","local","--json"],{
    cwd:root,env:{...projectEnv(home),PATH:root},encoding:"utf8",timeout:10000,
  });
  assert.equal(existsSync(join(root,"ran-git")),false);
  assert.equal(result.status,0,result.stdout+result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).local.rows,[]);
});

test("list rejects hidden or inherited routing options before reading a checkout or state",async () => {
  const {createRegistryClient} = await installed();
  for (const key of ["root","profile","transport","verifyList","browser"]) {
    for (const inherited of [true,false]) {
      let calls = 0;
      const unexpected = () => { calls++; throw Error(); };
      const routing = {[key]:key === "root" ? "/tmp" : "north"};
      const options = Object.assign(inherited ? Object.create(routing) :
        Object.defineProperty({},key,{value:routing[key]}),{
        clock:{now:Date.now},storage:{snapshot:unexpected},local:{readLocal:unexpected},onLocal:unexpected,
      });
      const scope = key === "root" ? "shared" : "local";
      if (scope === "shared") options.profile = "north";
      const api = createRegistryClient(options);
      const result = await api.list({scope});
      api.close();
      assert.equal(calls,0,key);
      assert.equal(result.reasons[0].code,"INVALID_REQUEST");
    }
  }
});

test("valid millisecond timestamps outside Date range do not change successful text responses",async t => {
  const {providers,pin,value,plans} = await fixture(t);
  value.expiresAt = plans.rows[0].leases[0].expiresAt = Number.MAX_SAFE_INTEGER;
  const {from,sha256} = pin();
  const io = {stdin:{isTTY:true},stderr:{isTTY:true,write() {}},stdout:{write() {}}};
  const {runRegistry} = await installedModule("cli/registry");
  assert.equal(await runRegistry([...login,"--from",from,"--sha256",sha256],io,providers),0);
  for (const args of [shared,status]) {
    const {code,stdout} = await cli(args,providers);
    assert.equal(code,0,stdout);
    assert.match(stdout,/9007199254740991/);
  }
  assert.equal((await cli(logout,providers)).code,0);
});

for (const stage of ["bootstrap","confirm","/login/begin","browser","/login/confirm","check","logout"])
test("close frees resources when a provider ignores cancellation in "+stage,async t => {
  const {providers,client,pin,value} = await fixture(t);
  const started = Promise.withResolvers(), delayed = Promise.withResolvers();
  function stall() { started.resolve(); return delayed.promise; }
  const api = client({
    ...(stage === "bootstrap" && {bootstrap:stall}),
    ...(stage === "confirm" && {confirm:stall}),
    ...(stage === "browser" && {browser:{open:stall}}),
  });
  const source = pin();
  const before = providers.transport.request;
  providers.transport.request = (...args) => args[1] === stage ? stall() : before(...args);
  let pending;
  if (stage === "bootstrap") pending = api.login({...source,from:"https://config.example/profile"});
  else if (stage === "check" || stage === "logout") {
    ready(await api.login(source));
    providers.transport.withIdentity = () => ({request:stall});
    pending = stage === "check" ? api.status({check:true}) : api.logout();
  } else pending = api.login(source);
  await started.promise;
  api.close();
  let timeout;
  try {
    const result = await Promise.race([pending,new Promise(resolve => {
      timeout = setTimeout(() => resolve({status:"STALLED"}),1000);
    })]);
    assert.notEqual(result.status,"STALLED");
    assert.notEqual(result.status,"READY");
    if (stage === "/login/confirm") assert.equal(result.reasons[0].code,"ISSUANCE_UNCONFIRMED");
    const lock = await providers.storage.exclusive("north",async () => ({status:"READY",value:true}));
    ready(lock);
    if (stage === "/login/begin" || stage === "browser" || stage === "/login/confirm") {
      const probe = createServer().listen(Number(new URL(value.identity.redirectUri).port),"127.0.0.1");
      await once(probe,"listening");
      probe.close();
    }
    const next = client();
    const status = await next.status();
    next.close();
    if (stage === "logout") assert.equal(ready(status).value.session,"revoking");
    if (stage === "/login/confirm") assert.equal(ready(status).value.session,"pending");
  } finally {
    clearTimeout(timeout);
    delayed.resolve();
    await pending;
  }
});

test("close during status stops after the first snapshot and does not report READY",async t => {
  const {client,providers,pin} = await fixture(t);
  ready(await client().login(pin()));
  const started = Promise.withResolvers(), delayed = Promise.withResolvers();
  let snapshots = 0;
  const api = client({storage:{...providers.storage,async snapshot(key) {
    snapshots++;
    const result = await providers.storage.snapshot(key);
    started.resolve();
    await delayed.promise;
    return result;
  }}});
  const pending = api.status({check:false});
  await started.promise;
  api.close();
  delayed.resolve();
  const result = await pending;
  assert.notEqual(result.status,"READY");
  assert.equal(snapshots,1);
});

test("network deadline releases the profile even when the transport never settles",async t => {
  const {client,providers,pin} = await fixture(t);
  const api = client();
  ready(await api.login(pin()));
  const delayed = Promise.withResolvers();
  providers.transport.withIdentity = () => ({request:() => delayed.promise});
  const pending = api.logout();
  let timeout;
  try {
    const result = await Promise.race([pending,new Promise(resolve => {
      timeout = setTimeout(() => resolve({status:"STALLED"}),7000);
    })]);
    assert.equal(result.status,"UNKNOWN");
    ready(await providers.storage.exclusive("north",async () => ({status:"READY",value:true})));
    assert.equal(ready(await api.status()).value.session,"revoking");
  } finally {
    clearTimeout(timeout);
    delayed.resolve();
    await pending;
    api.close();
  }
});

for (const stage of ["policy","readLocal","onLocal"])
test("closing a list stops local work at "+stage+" and suppresses late delivery",async t => {
  const {createRegistryClient,offline,root,pin,client,service} = await fixture(t);
  ready(await client().login(pin()));
  const started = Promise.withResolvers(), delayed = Promise.withResolvers();
  let snapshots = 0, deliveries = 0;
  const stall = () => { started.resolve(); return delayed.promise; };
  const shared = stage === "onLocal";
  const storage = {...offline.storage,async snapshot(name) {
    snapshots++;
    const snapshot = await offline.storage.snapshot(name);
    if (stage === "policy") await stall();
    return snapshot;
  }};
  const local = {...offline.local,async readLocal() {
    if (stage === "readLocal") await stall();
    return {status:"READY",readAt:"2026-01-01T00:00:00.000Z",rows:[],reasons:[]};
  }};
  const options = {root,storage,local,onLocal() {
    deliveries++;
    if (stage === "onLocal") return stall();
  }};
  service.get = async () => { await delayed.promise; throw Error("offline"); };
  const api = shared ? client(options) : createRegistryClient({...offline,...options});
  const pending = api.list({scope:shared ? "all" : "local"});
  await started.promise;
  api.close();
  const stopped = snapshots;
  let timeout;
  try {
    const result = await Promise.race([pending,new Promise(resolve => {
      timeout = setTimeout(() => resolve({status:"STALLED"}),1000);
    })]);
    assert.equal(result.status,"UNKNOWN");
  } finally {
    clearTimeout(timeout);
    delayed.resolve();
    await pending;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(deliveries,shared ? 1 : 0);
  assert.equal(snapshots,stopped);
});
