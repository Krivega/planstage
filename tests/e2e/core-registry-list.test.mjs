import assert from "node:assert/strict";
import { EventEmitter, getEventListeners } from "node:events";
import https from "node:https";
import test from "node:test";
import cp, {execFileSync} from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, realpathSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { installedModule } from "../helpers/openspec.mjs";
import { catalog, ready } from "../helpers/core-public.mjs";
import { bin, manifest, temp } from "../helpers/packed.mjs";
import { hash, profile, identity, vectors, wireExamples } from "../helpers/registry-client.mjs";
import { authority, issue } from "../helpers/registry-client-certificates.mjs";

const {transport} = await installedModule("application/core-registry-https");
const {readShared,verifyList,list} = await installedModule("application/core-registry-list");
const {openState} = await installedModule("application/core-registry-state");
const {pinProfile,installPolicy,profileKeys} = await installedModule("application/core-registry-trust");
const {readSession,status,logout} = await installedModule("application/core-registry-login");
const local = await installedModule("application/core-registry-local");
const {createStateClient} = await installedModule("kernel/revisions");

test("HTTPS distinguishes a connection loss from invalid TLS and preserves no private details",async t => {
  const value = profile("north");
  const client = transport.withIdentity({cert:"cert",key:"key"},value);
  let code;
  t.mock.method(https,"request",() => {
    const req = new EventEmitter();
    req.end = () => req.emit("error",Object.assign(Error("sensitive"),{code}));
    return req;
  });
  for (code of ["ECONNRESET","CERT_HAS_EXPIRED","SENSITIVE"]) {
    await assert.rejects(client.request(value,"/v1/plans",undefined,{timeoutMs:5000,maxBytes:8388608},
      new AbortController().signal),error => {
      assert.equal(error.code,code === "ECONNRESET" ? "NO_CONNECTION" : undefined);
      assert.doesNotMatch(error.message,/sensitive/i);
      return true;
    });
  }
});

test("access denial takes precedence over a connection reset during the response",async t => {
  const value = profile("north");
  const client = transport.withIdentity({cert:"cert",key:"key"},value);
  let statusCode;
  t.mock.method(https,"request",(_url,_options,receive) => {
    const req = new EventEmitter();
    req.end = () => receive({statusCode,headers:{},destroy() {},
      async *[Symbol.asyncIterator]() { throw Object.assign(Error(),{code:"ECONNRESET"}); }});
    return req;
  });
  for (statusCode of [401,403,503]) {
    const result = await client.request(value,"/v1/plans",undefined,{timeoutMs:5000,maxBytes:8388608},
      new AbortController().signal);
    assert.equal(result.statusCode,statusCode);
  }
});

const reply = (data,statusCode=200) => ({statusCode,bytes:Buffer.from(JSON.stringify(data))});
const endpoint = request => ({withIdentity:() => ({request})});
const session = {pair:{...identity,audience:vectors.north.audience,key:"key",cert:"cert"}};
const plans = () => wireExamples("north").plans.active.valid;

test("shared outside Git checks the entire response, even an archived row hidden by default",async () => {
  const value = profile("north");
  const valid = plans();
  const read = data => readShared(value,session,endpoint(() => reply(data)));
  assert.equal((await read(valid)).status,"READY");
  const bad = structuredClone(valid.rows[0]);
  bad.archived = true;
  bad.key.project = "another";
  const result = await read({...valid,rows:[...valid.rows,bad]});
  assert.equal(result.rows,undefined);
  assert.notEqual(result.status,"READY");
});

test("FR-05 identifies missing list guarantees without inferring an old server from corrupt data",async () => {
  const valid = plans();
  const profileValue = profile("north");
  const legacy = {complete:undefined,operationReadVersion:undefined,serviceRevision:undefined};
  for (const [change,codes] of [
    [{complete:undefined},["LIST_COMPLETENESS_UNCONFIRMED"]],
    [{complete:false},["LIST_COMPLETENESS_UNCONFIRMED"]],
    [{operationReadVersion:1},["OPERATION_READ_V2_REQUIRED"]],
    [{operationReadVersion:undefined},["OPERATION_READ_V2_REQUIRED"]],
    [{serviceRevision:undefined},["SERVICE_REVISION_UNCONFIRMED"]],
    [{serviceRevision:"old"},["SERVICE_REVISION_UNCONFIRMED"]],
    [legacy,["LIST_COMPLETENESS_UNCONFIRMED","OPERATION_READ_V2_REQUIRED","SERVICE_REVISION_UNCONFIRMED"]],
    [{...legacy,audience:vectors.north.next},["INVALID_RESPONSE"]],
    [{...legacy,sourceId:"south-shared"},["INVALID_RESPONSE"]],
    [{...legacy,status:"UNKNOWN"},["INVALID_RESPONSE"]],
    [{...legacy,unexpected:"secret"},["INVALID_RESPONSE"]],
    [{...legacy,rows:null},["INVALID_RESPONSE"]],
    [{...legacy,rows:[null]},["INVALID_RESPONSE"]],
    [{...legacy,rows:[{...valid.rows[0],leases:"bad"}]},["INVALID_RESPONSE"]],
    [{...legacy,rows:wireExamples("north").plans.draft.changed.rows},
      ["LIST_COMPLETENESS_UNCONFIRMED","OPERATION_READ_V2_REQUIRED","SERVICE_REVISION_UNCONFIRMED"]],
    [{complete:"false"},["INVALID_RESPONSE"]],
    [{operationReadVersion:"secret"},["INVALID_RESPONSE"]],
    [{serviceRevision:null},["INVALID_RESPONSE"]],
  ]) {
    const response = reply({...valid,...change});
    const section = await readShared(profileValue,session,endpoint(() => response));
    assert.equal(section.status,"UNKNOWN");
    assert.equal(section.occupancy,"UNKNOWN");
    assert.equal(section.rows,undefined);
    assert.equal(verifyList(response.bytes,profileValue,session.pair.audience),false);
    assert.deepEqual(section.reasons,codes.map(code => ({code})));
  }
});

test("FR-05 a late list is a timeout even when the response lacks v2",async () => {
  let time = 0;
  const clock = {now:Date.now,monotonic:() => time};
  const section = await readShared(profile("north"),{...session,clock},endpoint(() => {
    time += 5000;
    return reply({...plans(),operationReadVersion:undefined});
  }));
  assert.deepEqual(section.reasons,[{code:"LIST_TIMEOUT"}]);
  assert.equal(section.rows,undefined);
});

test("incomplete or incompatible protocol keeps occupancy unknown and repeated keys hide all rows",async () => {
  const valid = plans();
  const read = data => readShared(profile("north"),session,endpoint(() => reply(data)));
  for (const change of [{complete:false},{complete:undefined},{serviceRevision:"old"},{operationReadVersion:1}]) {
    const section = await read({...valid,...change});
    assert.equal(section.status,"UNKNOWN");
    assert.equal(section.occupancy,"UNKNOWN");
  }
  assert.equal((await read({...valid,rows:[...valid.rows,...valid.rows]})).rows,undefined);
});

test("every key, lease, event, action, publication and stamp is verified before filtering",async () => {
  const valid = plans();
  const read = data => readShared(profile("north"),session,endpoint(() => reply(data)));
  for (const change of [{audience:vectors.north.next},{sourceId:"south-shared"},{status:"BLOCKED"},
    {reasons:[{code:"secret"}]},{unexpected:1}]) {
    const section = await read({...valid,...change});
    assert.equal(section.rows,undefined);
    assert.doesNotMatch(JSON.stringify(section),/secret/);
  }
  const lease = {unit:"T1",owner:"123",expiresAt:Date.now()+10000};
  const publication = {unit:"T1",operationId:"42600000-0000-4000-8000-000000000001",author:123,
    state:"confirmed",publisher:456,head:"a".repeat(40)};
  const row = {...valid.rows[0],leases:[lease],publication};
  assert.deepEqual((await read({...valid,rows:[row]})).rows,[row]);
  for (const change of [
    ...[{id:"wrong"},{kind:"local"},{sourceId:"other"},{generation:0},{generation:1.5},
      {project:"x"},{store:"x"},{id:"group-../demo"},{x:1}].map(fields => ({key:{...row.key,...fields}})),
    ...[{id:"group-other"},{revision:0},{intent:"x"},{generation:2},{stateVersion:0},{extra:true}]
      .map(fields => ({stamp:{...row.stamp,...fields}})),
    ...[{owner:"01"},{owner:"0"},{owner:123},{unit:""},{expiresAt:0},{expiresAt:1e17},{secret:1}]
      .map(fields => ({leases:[{...lease,...fields}]})),
    ...[{type:""},{actor:1},{subject:"other"},{data:"extra"}]
      .map(fields => ({history:[{...row.history[0],...fields}]})),
    ...[{state:"unknown"},{state:"pending"},{publisher:0},{author:0},{head:"bad"},{operationId:"x"},{unit:""}]
      .map(fields => ({publication:{...publication,...fields}})),
    {archived:true},{leases:[lease,lease]},{archived:0},{state:"ready"},{nextAction:"begin"},{extra:"secret"},{history:null},{leases:null},
  ]) {
    const result = await read({...valid,rows:[{...row,...change}]});
    assert.equal(result.rows,undefined,JSON.stringify(change));
    assert.notEqual(result.status,"READY");
  }
});

test("GET has a fixed limit, no payload and only client credentials at the authenticated boundary",async () => {
  const value = profile("north");
  const calls = [];
  const result = await readShared(value,session,{withIdentity(pair,profile) {
    calls.push(pair,profile);
    return {request(...args) { calls.push(...args); return reply(plans()); }};
  }});
  assert.equal(result.status,"READY");
  assert.deepEqual(calls.slice(0,6),[{cert:"cert",key:"key"},value,value,"/v1/plans",undefined,
    {timeoutMs:5000,maxBytes:8388608}]);
  assert.ok(calls[6] instanceof AbortSignal);
  const bytes = JSON.stringify(plans());
  const read = bytes => readShared(value,session,endpoint(() => ({statusCode:200,bytes})));
  assert.equal((await read(Buffer.from(bytes.padEnd(8388608)))).status,"READY");
  for (const data of [Buffer.from(bytes.padEnd(8388609)),Buffer.from('{"complete":false,'+bytes.slice(1)),
    Buffer.from([255]),Buffer.from("{")]) assert.equal((await read(data)).rows,undefined);
});

test("C6.1 requires a stamp for editable drafts, while archived rows remain readable",async () => {
  for (const name of ["north","south"]) {
    const value = profile(name);
    const {draft,active} = wireExamples(name).plans;
    const read = data => readShared(value,{pair:{...session.pair,audience:vectors[name].audience}},endpoint(() => reply(data)));
    assert.equal((await read(draft.valid)).status,"READY");
    assert.equal((await read(active.valid)).status,"READY");
    assert.equal((await read(active.changed)).status,"UNKNOWN");
    const extra = structuredClone(active.valid);
    const events = extra.rows[0].history;
    for (const type of ["verify","lease","record"]) events.push({...events[0],type});
    assert.equal((await read(extra)).status,"READY");
    assert.equal((await read(draft.changed)).status,"UNKNOWN");
    for (const state of ["preparing","draft","active"]) {
      for (const row of [draft.valid.rows[0],draft.changed.rows[0]]) {
        const hidden = {...row,state,archived:true,leases:[]};
        const result = await read({...draft.valid,rows:[hidden]});
        assert.equal(result.status,"UNKNOWN");
        assert.equal(result.rows,undefined);
      }
    }
    const archived = {...draft.changed.rows[0],state:"completed",archived:true};
    assert.deepEqual((await read({...draft.valid,rows:[archived]})).rows,[archived]);
  }
});


async function fixture(t,{different = false,uninstalled = false} = {}) {
  const coordination = {registry:"local",exclusivity:"task"};
  const delivery = {target:"trunk",server:"git.north.example"};
  const f = await catalog(t,{coordination,defaults:{execution:{dependency:"delivered"},checks:{policy:"explicit"},
    delivery:{strategy:"stage",provider:"gitlab",...delivery}},constraints:{delivery,
      execution:{byDeliveryStrategy:{stage:{dependency:"delivered",stageDependency:"delivered"}}}}});
  const dir = realpathSync(mkdtempSync(join(temp,"account-")));
  const location = join(dir,"storage");
  const storage = openState(location);
  const time = {now:Date.now()+60000};
  const clock = {now:() => time.now,monotonic:() => performance.now()};
  const value = profile("north");
  value.ca = authority(dir,"server");
  value.clientCa = authority(dir,"client");
  writeFileSync(join(dir,"client.pem"),value.clientCa);
  value.expiresAt = time.now+86400000;
  const policy = {...value.policy,project:"store",store:"main",coreVersions:[manifest.version],
    projectHash:f.options.projectBinding.projectHash,policyHash:ready(await f.api.read({action:"settings"})).policy.policyHash};
  const state = createStateClient({root:f.root,project:"store",store:"main",policyHash:policy.policyHash,coordination});
  ready(await state.setPolicy(0,policy.policyHash,{}));
  const options = {storage,clock,profile:"north",confirm:() => true,verifyList,local,root:f.root};
  const file = profile => {
    const from = join(dir,"profile.json");
    const bytes = JSON.stringify(profile);
    writeFileSync(from,bytes,{mode:0o600});
    return {from,sha256:hash(bytes)};
  };
  if (different || uninstalled) ready(await installPolicy(file({...value,policy}),options));
  if (!different) value.policy = policy;
  const pin = file(value);
  if (!uninstalled) ready(await pinProfile(pin,options));
  const {session:name} = profileKeys("north",pin.sha256);
  function certificate(userId) {
    const cn = "north-reader-"+userId;
    const csr = execFileSync("openssl",["req","-new","-newkey","ec","-pkeyopt","ec_paramgen_curve:prime256v1",
      "-nodes","-subj","/CN="+cn,"-keyout","user.key"],{cwd:dir,stdio:"pipe"});
    const cert = issue(dir,csr,{cn},time.now);
    return {mode:"active",sourceId:value.sourceId,key:readFileSync(join(dir,"user.key"),"utf8"),cert,
      session:identity.session,userId,sha256:pin.sha256};
  }
  const first = certificate(123);
  const workspace = new X509Certificate(first.cert).fingerprint256;
  const data = plans();
  data.audience = hash(JSON.stringify(["git.north.example","17",123,workspace,identity.session]));
  for (const item of [data.rows[0].key,data.rows[0].stamp]) {
    item.project = value.policy.project;
    item.store = value.policy.store;
  }
  if (!uninstalled) ready(await storage.update(name,0,() => Buffer.from(JSON.stringify(first))));
  const shared = {...options};
  delete shared.root;
  const service = {get:() => reply(data)};
  options.transport = shared.transport = endpoint((...args) => service.get(...args));
  function switchUser() {
    const url = part => pathToFileURL(join(bin,"../../dist/application/core-registry-"+part+".mjs")).href;
    execFileSync(process.execPath,["--input-type=module","-e",`
      import {openState} from "${url("state")}";
      import {logout} from "${url("login")}";
      import {readFileSync} from "node:fs";
      const storage = openState(${JSON.stringify(location)});
      const result = await logout({profile:"north",storage,clock:{now:() => ${time.now}},
        transport:{withIdentity:() => ({request:() => ({statusCode:200,bytes:Buffer.from('{"revoked":true}')})})}});
      if (!result.value?.revoked) throw Error("logout");
      const next = await storage.update("${name}",3,() => readFileSync(0));
      if (next.status !== "READY") throw Error("replacement");
    `],{input:JSON.stringify(certificate(456))});
  }
  return {options,shared,value,policy,service,data,time,switchUser,file,first,name,location};
}

test("local first, logout before shared",async t => {
  const {options,service,switchUser,data} = await fixture(t);
  const response = Promise.withResolvers();
  const localReady = Promise.withResolvers();
  const started = Promise.withResolvers();
  service.get = () => { started.resolve(); return response.promise; };
  options.onLocal = section => {
    localReady.resolve(section.status);
    section.rows?.push({private:true});
  };
  const pending = list({scope:"all"},options);
  await started.promise;
  assert.equal(await localReady.promise,"READY");
  switchUser();
  response.resolve(reply(data));
  const result = await pending;
  assert.equal((await readSession(options)).value.pair.userId,456);
  assert.equal(result.status,"UNKNOWN");
  assert.equal(result.partial,true);
  assert.equal(result.shared.rows,undefined);
  assert.deepEqual(result.local.rows,[]);
  assert.doesNotMatch(JSON.stringify(result),/group-demo|PRIVATE KEY|private/);
});

test("logout between shared completion and local delivery",async t => {
  const {options,switchUser} = await fixture(t);
  const verified = Promise.withResolvers();
  options.verifyList = (...args) => { verified.resolve(); return verifyList(...args); };
  options.local = {...local,async readLocal(...args) {
    await verified.promise;
    return local.readLocal(...args);
  }};
  options.onLocal = switchUser;
  const result = await list({scope:"all"},options);
  assert.equal(result.shared.rows,undefined);
  assert.equal(result.partial,true);
  assert.equal(result.local.status,"READY",JSON.stringify(result.local.reasons));
});

test("different project never exposes local rows and preserves shared",async t => {
  const {options} = await fixture(t,{different:true});
  let localRowsExposed = 0;
  let localCalls = 0;
  options.local = {...local,async readLocal() {
    localCalls++;
    return {status:"READY",readAt:new Date().toISOString(),reasons:[],rows:[{private:true}]};
  }};
  options.onLocal = section => { localRowsExposed += section.rows?.length ?? 0; };
  const result = await list({scope:"all"},options);
  assert.equal(localRowsExposed,0);
  assert.equal(localCalls,0);
  assert.equal(result.local.status,"BLOCKED");
  assert.equal(result.shared.rows.length,1);
  assert.equal(result.status,"UNKNOWN");
});

test("shared outside Git never consults the checkout, all distinguishes two verified empty sections",async t => {
  const {options,shared,data} = await fixture(t);
  const exec = cp.execFileSync;
  let gitCalls = 0;
  cp.execFileSync = (name,...args) => { if (name === "git") gitCalls++; return exec(name,...args); };
  syncBuiltinESMExports();
  try {
    const result = await list({scope:"shared"},shared);
    assert.equal(result.shared.rows.length,1);
    assert.equal(result.local,undefined);
    assert.equal(gitCalls,0);
  } finally { cp.execFileSync = exec; syncBuiltinESMExports(); }
  data.rows = [];
  const result = await list({scope:"all"},options);
  assert.equal(result.local.status,"READY",JSON.stringify(result.local.reasons));
  assert.deepEqual(result.local.rows,[]);
  assert.deepEqual(result.shared.rows,[]);
  assert.equal(result.status,"READY");
  assert.equal(result.partial,false);
});

test("an uninstalled profile leaves confirmed local plans available, missing profile is invalid",async t => {
  const {options} = await fixture(t,{uninstalled:true});
  const result = await list({scope:"all"},options);
  assert.equal(result.local.status,"READY",JSON.stringify(result.local.reasons));
  assert.equal(result.shared.status,"UNKNOWN");
  assert.equal(result.partial,true);
  const {profile,transport,verifyList,...offline} = options;
  assert.equal((await list({scope:"local"},offline)).status,"READY");
  assert.equal((await list({scope:"all"},offline)).status,"BLOCKED");
});

test("owner, mine and history work on checked rows without merging duplicate ids across sources or generations",async t => {
  const {options,data} = await fixture(t);
  const item = data.rows[0];
  const lease = {unit:"T1",owner:"123",expiresAt:Date.now()+100000};
  item.leases = [lease,{...lease,unit:"T2",owner:"456"}];
  const generation = n => ({...item,key:{...item.key,generation:n},stamp:{...item.stamp,generation:n},leases:[]});
  data.rows.push({...generation(2),state:"draft"},{...generation(3),state:"completed"},
    {...generation(4),state:"completed",archived:true});
  const personal = {...generation(1),key:{...item.key,kind:"local",sourceId:"clone"}};
  options.local = {...local,async readLocal() {
    return {status:"READY",readAt:new Date().toISOString(),reasons:[],rows:[personal]};
  }};
  const select = filter => list({scope:"all",...filter},options);
  const result = await select({});
  assert.equal(result.local.rows.length,1);
  assert.deepEqual(result.shared.rows.map(row => row.key.generation),[1,2]);
  assert.ok(!("history" in result.shared.rows[0]));
  const mine = await select({mine:true,history:true});
  assert.deepEqual(mine.local.rows,[personal]);
  assert.deepEqual(mine.shared.rows,[{...item,leases:[lease]}]);
  const owner = await select({owner:"456"});
  assert.deepEqual(owner.local.rows,[]);
  assert.deepEqual(owner.shared.rows[0].leases,[item.leases[1]]);
  assert.deepEqual((await select({state:"completed"})).shared.rows.map(row => row.key.generation),[3]);
  assert.deepEqual((await select({archive:true})).shared.rows.map(row => row.key.generation),[4]);
  data.rows[3].leases = [{...lease,owner:"001"}];
  const invalid = await select({mine:true});
  assert.equal(invalid.shared.rows,undefined);
  assert.equal(invalid.local.rows.length,1);
});

test("invalid arguments stop before any local or network access",async () => {
  let calls = 0;
  const unexpected = () => { calls++; throw Error(); };
  const options = {storage:{snapshot:unexpected},clock:Date,profile:"north",local:{readLocal:unexpected},
    transport:endpoint(unexpected)};
  for (const input of [{},Object.defineProperty({},"scope",{value:"shared"}),
    Object.defineProperty({scope:"shared"},"owner",{value:"123"}),{scope:"shared",extra:"hi"},{scope:"all",owner:"1",mine:true},{scope:"local"},
    {scope:"all",state:"ready"},{scope:"invalid"},{scope:"shared",owner:" "},{scope:"all",archive:1}]) {
    assert.equal((await list(input,options)).status,"BLOCKED");
  }
  for (const [scope,extra] of [["shared",{root:"/tmp"}],["all",{root:"relative"}],["all",{profile:undefined}]])
    assert.equal((await list({scope},{...options,...extra})).status,"BLOCKED");
  assert.equal(calls,0);
});

test("only network loss in a current session can reuse memory and never actions",async t => {
  const {shared,service,data,time} = await fixture(t);
  const get = () => list({scope:"shared",history:true},{...shared});
  const original = await get();
  const readAt = original.shared.readAt;
  original.shared.rows[0].state = "changed";
  time.now++;
  const lost = () => { throw Object.assign(Error("sensitive"),{code:"ECONNRESET"}); };
  service.get = lost;
  const result = await get();
  assert.equal(result.status,"UNKNOWN");
  assert.equal(result.partial,true);
  assert.equal(result.shared.stale,true);
  assert.equal(result.shared.asOf,readAt);
  assert.equal(result.shared.occupancy,"UNKNOWN");
  assert.equal(result.shared.rows[0].state,"active");
  assert.ok(!("nextAction" in result.shared.rows[0]));
  assert.doesNotMatch(JSON.stringify(result),/sensitive/);
  for (const [response,status] of [[reply({},403),"BLOCKED"],[reply({},401),"BLOCKED"],
    [reply({},503),"UNKNOWN"],[reply({...data,audience:"other"}),"UNKNOWN"],
    [reply({...data,rows:[{...data.rows[0],state:"draft",archived:true,leases:[]}]}),"UNKNOWN"],
    [reply({...data,rows:[...data.rows,...data.rows]}),"UNKNOWN"]]) {
    service.get = () => reply(data);
    assert.equal((await get()).status,"READY");
    service.get = () => response;
    const failure = await get();
    assert.equal(failure.status,status);
    assert.equal(failure.shared.rows,undefined);
    service.get = lost;
    assert.equal((await get()).shared.rows,undefined);
  }
});

test("a superseded response cannot replace newer cached data from the same storage and profile",async t => {
  const {shared,service,data} = await fixture(t);
  const started = Promise.withResolvers(), delayed = Promise.withResolvers();
  service.get = () => { started.resolve(); return delayed.promise; };
  const get = () => list({scope:"shared"},{...shared});
  const old = get();
  await started.promise;
  service.get = () => reply({...data,rows:[]});
  assert.deepEqual((await get()).shared.rows,[]);
  delayed.resolve(reply(data));
  assert.equal((await old).shared.rows,undefined);
  service.get = () => { throw Object.assign(Error(),{code:"ETIMEDOUT"}); };
  assert.deepEqual((await get()).shared.rows,[]);
});

test("later refusal invalidates a delayed response across processes and prevents fallback after status --check",async t => {
  const {shared,service,data,location,time} = await fixture(t);
  const started = Promise.withResolvers(), delayed = Promise.withResolvers();
  service.get = () => { started.resolve(); return delayed.promise; };
  const get = () => list({scope:"shared"},shared);
  const old = get();
  await started.promise;
  const url = part => pathToFileURL(join(bin,"../../dist/application/core-registry-"+part+".mjs")).href;
  execFileSync(process.execPath,["--input-type=module","-e",`
    import {openState} from "${url("state")}";
    import {list} from "${url("list")}";
    const result = await list({scope:"shared"},{profile:"north",storage:openState(${JSON.stringify(location)}),
      clock:{now:() => ${time.now}},transport:{withIdentity:() => ({request:() => ({statusCode:403})})}});
    if (result.shared.reasons[0].code !== "ACCESS_DENIED") throw Error("not denied");
  `]);
  delayed.resolve(reply(data));
  assert.equal((await old).shared.rows,undefined);
  for (const check of [false,true]) {
    service.get = () => reply(data);
    assert.equal((await get()).status,"READY");
    service.get = () => reply({},403);
    const other = {...shared,storage:openState(location)};
    const refusal = check ? await status({check:true},other) : await list({scope:"shared"},other);
    assert.equal(refusal.status,"BLOCKED");
    service.get = () => { throw Object.assign(Error(),{code:"ECONNRESET"}); };
    assert.equal((await get()).shared.rows,undefined);
  }
});

test("offline request overlapping a denial never inherits stale rows",async t => {
  const {shared,service} = await fixture(t);
  const get = () => list({scope:"shared"},shared);
  assert.equal((await get()).status,"READY");
  const started = Promise.withResolvers(), delayed = Promise.withResolvers();
  const next = Promise.withResolvers(), other = Promise.withResolvers();
  service.get = () => { started.resolve(); return delayed.promise; };
  const first = get();
  await started.promise;
  service.get = () => { next.resolve(); return other.promise; };
  const second = get();
  await next.promise;
  delayed.resolve(reply({},403));
  assert.equal((await first).shared.rows,undefined);
  other.reject(Object.assign(Error(),{code:"ECONNRESET"}));
  assert.equal((await second).shared.rows,undefined);
});

test("expiration, cancellation and repeated consultations release credentials and listeners",async t => {
  const {shared,service,first,time,data} = await fixture(t);
  const controller = new AbortController();
  shared.signal = controller.signal;
  const get = () => list({scope:"shared"},shared);
  assert.equal((await get()).status,"READY");
  assert.equal(getEventListeners(controller.signal,"abort").length,0);
  service.get = () => {
    controller.abort();
    return new Promise(() => {});
  };
  assert.equal((await get()).shared.rows,undefined);
  delete shared.signal;
  service.get = () => { throw Object.assign(Error(),{code:"ECONNRESET"}); };
  assert.equal((await get()).shared.rows,undefined);
  service.get = () => reply(data);
  assert.equal((await get()).status,"READY");
  service.get = () => {
    time.now = new X509Certificate(first.cert).validToDate.getTime();
    throw Object.assign(Error(),{code:"ECONNRESET"});
  };
  assert.equal((await get()).shared.rows,undefined);
});

test("expired profile preserves local policy, changed policy never reaches onLocal",async t => {
  const {options,policy,value,file,time} = await fixture(t);
  const issued = time.now;
  time.now = value.expiresAt;
  const old = await list({scope:"all"},options);
  assert.equal(old.local.status,"READY");
  assert.equal(old.shared.rows,undefined);
  time.now = issued;
  options.local = {...local,async readLocal(...args) {
    const section = await local.readLocal(...args);
    ready(await installPolicy({...file({...value,policy:{...policy,revision:policy.revision+1}}),replacePolicy:true},options));
    return section;
  }};
  let callback;
  options.onLocal = section => { callback = section; };
  const result = await list({scope:"all"},options);
  assert.equal(callback.status,"BLOCKED");
  assert.equal(callback.rows,undefined);
  assert.equal(result.shared.rows,undefined);
});

test("failed local binding and access denial only affect their own section",async t => {
  const {options,service} = await fixture(t);
  const missing = await list({scope:"all"},{...options,root:join(options.root,"absent")});
  assert.equal(missing.shared.status,"READY");
  assert.equal(missing.status,"UNKNOWN");
  assert.equal(missing.partial,true);
  service.get = () => reply({},403);
  const denied = await list({scope:"all"},options);
  assert.equal(denied.shared.status,"BLOCKED");
  assert.equal(denied.local.status,"READY");
  assert.equal(denied.status,"UNKNOWN");
  assert.equal(denied.partial,true);
});

test("a delayed timer cannot turn a reply after five seconds into READY",async () => {
  let monotonic = 0;
  const result = await readShared(profile("north"),{...session,clock:{now:Date.now,monotonic:() => monotonic}},
    endpoint(() => { monotonic = 5000; return reply(plans()); }));
  assert.equal(result.status,"UNKNOWN");
  assert.equal(result.rows,undefined);
});

test("reserved identifiers are invalid even without naming conventions",() => {
  const value = {...profile("south"),conventions:{}};
  const data = wireExamples("south").plans.draft.valid;
  const row = data.rows[0];
  row.key.id = row.stamp.id = row.history[0].subject = "constructor";
  assert.equal(verifyList(reply(data).bytes,value,data.audience),false);
});

test("a superseded call delayed before reservation cannot invalidate the newest cache",async t => {
  const {shared,service} = await fixture(t);
  const started = Promise.withResolvers(), delayed = Promise.withResolvers();
  let hold = true;
  const storage = {...shared.storage,async snapshot(name) {
    if (hold) {
      hold = false;
      started.resolve();
      await delayed.promise;
    }
    return shared.storage.snapshot(name);
  }};
  const get = () => list({scope:"shared"},{...shared,storage});
  const old = get();
  await started.promise;
  assert.equal((await get()).status,"READY");
  delayed.resolve();
  assert.equal((await old).shared.rows,undefined);
  service.get = () => { throw Object.assign(Error(),{code:"ECONNRESET"}); };
  assert.equal((await get()).shared.stale,true);
});

test("simultaneous calls leave the latest reader able to issue the only GET",async t => {
  const {shared,service,data} = await fixture(t);
  let calls = 0;
  service.get = () => { calls++; return reply(data); };
  const get = () => list({scope:"shared"},{...shared});
  const [first,second] = await Promise.all([get(),get()]);
  assert.equal(first.shared.rows,undefined);
  assert.equal(second.status,"READY");
  assert.equal(calls,1);
});

test("the last session snapshot cannot race a newer 403 from another state handle",async t => {
  const {shared,service,data,name,location} = await fixture(t);
  let reading = false, previous, interleaved;
  service.get = () => { reading = true; return reply(data); };
  const storage = {...shared.storage,async snapshot(key) {
    if (reading && key === name && previous !== "registry:catalog" && previous && !interleaved) {
      const other = {...shared,storage:openState(location),transport:endpoint(() => reply({},403))};
      interleaved = await list({scope:"shared"},other);
    }
    const result = await shared.storage.snapshot(key);
    if (reading) previous = key;
    return result;
  }};
  const result = await list({scope:"shared"},{...shared,storage});
  assert.ok(interleaved);
  if (interleaved.shared.status === "BLOCKED") assert.equal(result.shared.rows,undefined);
  else {
    assert.equal(interleaved.shared.reasons[0].code,"STATE_BUSY");
    assert.equal(result.shared.status,"READY");
  }
});

for (const action of ["logout","status --check"])
test(action+" forgets cached rows immediately even when storage returns STATE_BUSY",async t => {
  const {shared,service} = await fixture(t);
  const get = () => list({scope:"shared"},shared);
  assert.equal((await get()).status,"READY");
  const {snapshot} = shared.storage;
  const paused = Promise.withResolvers();
  shared.storage.snapshot = () => paused.promise;
  const pending = action === "logout" ? logout(shared) : status({check:true},shared);
  shared.storage.snapshot = snapshot;
  service.get = () => { throw Object.assign(Error(),{code:"ECONNRESET"}); };
  const lost = await get();
  paused.resolve({status:"UNKNOWN",reasons:[{code:"STATE_BUSY"}]});
  assert.equal((await pending).status,"UNKNOWN");
  assert.equal(lost.shared.rows,undefined);
});

for (const stage of ["withIdentity","request","verifyList"])
test("synchronous abort and throw in "+stage+" do not escape the shared read",async () => {
  const controller = new AbortController();
  const fail = () => {
    controller.abort();
    throw Error("sensitive");
  };
  const transport = stage === "withIdentity" ? {withIdentity:fail} :
    endpoint(stage === "request" ? fail : () => reply(plans()));
  const result = await readShared(profile("north"),{...session,signal:controller.signal,
    verifyList:stage === "verifyList" ? fail : verifyList},transport);
  assert.equal(controller.signal.aborted,true);
  assert.equal(result.status,"UNKNOWN");
  assert.equal(result.rows,undefined);
  assert.doesNotMatch(JSON.stringify(result),/sensitive/);
  // Дать Node проверить необработанные отклонения в том же тесте.
  await new Promise(resolve => setImmediate(resolve));
});
