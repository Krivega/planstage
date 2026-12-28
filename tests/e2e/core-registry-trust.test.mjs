import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, linkSync, mkdirSync, mkdtempSync,
  readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { hash, now, pinned, profile } from "../helpers/registry-client.mjs";

const data = text => Buffer.from(text);
const reason = result => result.reasons?.[0].code;
const snapshot = (generation, text) => ({ status:"READY", value:{generation,bytes:data(text)} });

async function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(),"planstage-trust-")));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  // Настоящие модули из сборки загружаются вне репозитория. Тестовый
  // путь к пакету в доверенные параметры клиента не передаётся.
  const pkg = join(root,"installed");
  for (const file of ["package.json", "dist/kernel/hash.mjs", "dist/kernel/migration-guard.mjs",
    "dist/config/roots.mjs", "dist/storage/transactions.mjs", "dist/storage/git-files.mjs",
    ...["contract","state","trust"].map(part => "dist/application/core-registry-" + part + ".mjs")]) {
    const target = join(pkg,file);
    mkdirSync(dirname(target),{recursive:true});
    const original = join(import.meta.dirname,"../..",file);
    copyFileSync(original,target);
  }
  const moduleUrl = part => pathToFileURL(join(pkg,"dist/application/core-registry-" + part + ".mjs")).href;
  const state = await import(moduleUrl("state"));
  const location = join(root,"state");
  const storage = state.openState(location);
  return { ...state, pkg, location, moduleUrl, root, storage };
}

test("state uses generations, private files and independent names", async t => {
  const {storage,location} = await fixture(t);
  assert.deepEqual(await storage.snapshot("login"), snapshot(0,""));
  assert.deepEqual(await storage.update("login",0,() => data("key")),snapshot(1,"key"));
  assert.deepEqual(await storage.snapshot("Login"),snapshot(0,""));
  assert.equal(reason(await storage.update("login",0,() => data("stale"))),"STATE_CHANGED");
  assert.deepEqual(await storage.snapshot("login"),snapshot(1,"key"));
  assert.equal(statSync(location).mode & 0o777,0o700);
  for (const name of readdirSync(location)) assert.equal(statSync(join(location,name)).mode & 0o777,0o600);
});

test("state rejects links, Git, package, permissive modes and replaced parents", async t => {
  const {storage,openState,location,root,pkg} = await fixture(t);
  await storage.update("login",0,() => data("key"));
  assert.equal((await openState(join(pkg,"state")).snapshot("login")).status,"BLOCKED");
  const file = join(location,readdirSync(location)[0]);
  const alias = join(root,"alias");
  const blocked = async () => {
    const result = await storage.snapshot("login");
    assert.equal(result.status,"BLOCKED");
    assert.doesNotMatch(JSON.stringify(result),/planstage-trust|key/);
  };
  chmodSync(location,0o750);
  await blocked();
  chmodSync(location,0o700);
  chmodSync(file,0o640);
  await blocked();
  chmodSync(file,0o600);
  linkSync(file,alias);
  await blocked();
  rmSync(alias);
  renameSync(file,alias);
  symlinkSync(alias,file);
  await blocked();
  rmSync(file);
  renameSync(alias,file);
  writeFileSync(join(location,".git"),"gitdir: ../elsewhere");
  await blocked();
  rmSync(join(location,".git"));
  symlinkSync(location,join(root,"link"));
  assert.equal((await openState(join(root,"link")).snapshot("login")).status,"BLOCKED");
  const result = await storage.update("login",1,() => {
    renameSync(location,alias);
    mkdirSync(location,{mode:0o700});
    return data("other");
  });
  assert.notEqual(result.status,"READY");
  assert.deepEqual(readdirSync(location),[]);
  await blocked();
});

test("a second process cannot change a held record or profile, crash leaves old generation", async t => {
  const {storage,moduleUrl,location} = await fixture(t);
  assert.deepEqual(await storage.update("login",0,() => data("key")),snapshot(1,"key"));
  const child = script => spawnSync(process.execPath,["--input-type=module","-e",`
    import fs from "node:fs";
    import {syncBuiltinESMExports} from "node:module";
    import {openState} from ${JSON.stringify(moduleUrl("state"))};
    const store = openState(${JSON.stringify(location)});
    ${script}`],{encoding:"utf8",timeout:10000});
  const busy = script => {
    const proc = child(script);
    assert.equal(proc.status,0,proc.stderr);
    assert.equal(JSON.parse(proc.stdout).status,"UNKNOWN");
  };
  const mutation = 'console.log(JSON.stringify(await store.update("login",1,() => Buffer.from("stale"))))';
  assert.deepEqual(await storage.update("login",1,() => {
    busy(mutation);
    return data("next");
  }),snapshot(2,"next"));
  assert.equal((await storage.exclusive("north",async () => {
    busy('console.log(JSON.stringify(await store.exclusive("north",async () => ({status:"READY"}))))');
    return {status:"READY"};
  })).status,"READY");
  const proc = child(`
    const rename = fs.renameSync;
    fs.renameSync = (from,to) => {
      if (fs.statSync(from).isFile()) process.exit(79);
      rename(from,to);
    };
    syncBuiltinESMExports();
    await store.update("login",2,() => Buffer.from("interrupted"));
  `);
  assert.equal(proc.status,79,proc.stderr);
  assert.deepEqual(await storage.snapshot("login"),snapshot(2,"next"));
  assert.deepEqual(await storage.update("login",2,() => data("last")),snapshot(3,"last"));
  assert.deepEqual(readdirSync(location).filter(name => name.startsWith(".pending-")),[]);
});

function local(root,value,file = value.name + ".json",raw = JSON.stringify(value)) {
  const from = join(root,file);
  writeFileSync(from,raw,{mode:0o600});
  return {from,sha256:hash(raw)};
}

async function setup(t) {
  const f = await fixture(t);
  const trust = await import(f.moduleUrl("trust"));
  const options = {storage:f.storage,profile:"north",clock:{now:() => now},confirm:async () => true};
  return {...f,...trust,options};
}

test("untrusted path before secrets", async t => {
  const {pinProfile,options,root,pkg} = await setup(t);
  let secretReads = 0, requests = 0, confirmations = 0;
  const opts = {...options,storage:{
    snapshot() { secretReads++; },
    update() { assert.fail(); },
  },bootstrap() { requests++; },confirm() { confirmations++; }};
  const input = local(root,profile("north"));
  const link = join(root,"link");
  const deny = async (target,code) => {
    const result = await pinProfile(target,opts);
    assert.deepEqual(result,{status:"BLOCKED",reasons:[{code}]});
    assert.equal(secretReads,0);
    assert.equal(requests + confirmations,0);
  };
  for (const from of ["relative","http://first.example/sample","https://user@first.example/sample",
    "https://first.example/a#","https://first.example/no/../path", undefined]) {
    await deny({...input,from},"PROFILE_PIN");
  }
  await deny({from:"https://first.example/a",sha256:"x"},"PROFILE_PIN");
  symlinkSync(input.from,link);
  await deny({...input,from:link},"PROFILE_PATH");
  rmSync(link);
  linkSync(input.from,link);
  await deny(input,"PROFILE_PATH");
  rmSync(link);
  const git = join(root,"repo");
  mkdirSync(git);
  writeFileSync(join(git,".git"),"gitdir: ../git");
  await deny(local(git,profile("north")),"PROFILE_PATH");
  await deny({...input,sha256:"0".repeat(64)},"PROFILE_DIGEST");
  await deny(local(root,profile("north"),"bad.json","{"),"PROFILE_INVALID");
  mkdirSync(join(pkg,".git"));
  await deny(input,"INSTALLATION_PATH");
});

test("install policy offline", async t => {
  const {installPolicy,readPolicy,readProfile,root,options} = await setup(t);
  const value = profile("north");
  const input = local(root,value);
  let networkCalls = 0, oauthCalls = 0;
  const summaries = [];
  const opts = {...options,bootstrap(){ networkCalls++; },transport:{request(){ networkCalls++; }},
    browser:{open(){ oauthCalls++; }},confirm(summary) { summaries.push(summary); return true; }};
  assert.deepEqual(await installPolicy(input,opts),{status:"READY",value:value.policy});
  assert.deepEqual([networkCalls,oauthCalls],[0,0]);
  assert.equal(summaries.length,1);
  assert.deepEqual(summaries[0].policy,value.policy);
  assert.equal(summaries[0].registryOrigin,value.registryOrigin);
  assert.equal(summaries[0].loginOrigin,value.loginOrigin);
  assert.equal(summaries[0].name,"north");
  assert.doesNotMatch(JSON.stringify(summaries),/CERTIFICATE|planstage-trust/);
  assert.deepEqual(await readPolicy(value.policy,opts),{status:"READY",value:value.policy});
  assert.equal(reason(await readProfile(opts)),"PROFILE_MISSING");
});

test("first login without install-policy saves the whole local declaration before OAuth", async t => {
  const {pinProfile,readPolicy,readProfile,root,options} = await setup(t);
  for (const name of ["north","south"]) {
    const value = profile(name);
    const input = local(root,value);
    const opts = {...options,profile:name};
    assert.equal(reason(await pinProfile(input,{...opts,confirm:() => false})),"CONFIRMATION_REQUIRED");
    assert.equal(reason(await readPolicy(value.policy,opts)),"POLICY_MISSING");
    const result = await pinProfile(input,opts);
    assert.deepEqual(result,{status:"READY",value});
    const policySavedBeforeOAuth = (await readPolicy(value.policy,opts)).status === "READY";
    assert.equal(policySavedBeforeOAuth,true);
    // Вход отменён сразу после закрепления. Исходного файла больше нет.
    rmSync(input.from);
    assert.deepEqual(await readProfile(opts),{status:"READY",value});
    const expired = {...opts,clock:{now:() => value.expiresAt}};
    assert.equal((await readProfile(expired)).status,"BLOCKED");
    assert.deepEqual(await readPolicy(value.policy,expired),{status:"READY",value:value.policy});
    const next = {...value,revision:value.revision+1,expiresAt:value.expiresAt+60000};
    const newer = {...local(root,next),replaceProfile:true};
    assert.deepEqual(await pinProfile(newer,expired),{status:"READY",value:next});
  }
});

test("a profile replacement requires new bytes and revision, no session or possible issuance", async t => {
  const {pinProfile,readProfile,root,options,profileKeys,storage} = await setup(t);
  const value = profile("north");
  const original = local(root,value);
  assert.equal((await pinProfile(original,options)).status,"READY");
  const next = {...value,revision:value.revision+1};
  const proposed = local(root,next);
  assert.equal(reason(await pinProfile(proposed,options)),"PROFILE_REPLACEMENT_REQUIRED");
  for (const change of [local(root,value,"new.json"),local(root,{...value,revision:value.revision-1},"older.json"),
    local(root,value,"north.json",JSON.stringify(value)+"\n")]) {
    assert.equal(reason(await pinProfile({...change,replaceProfile:true},options)),"PROFILE_REVISION");
  }
  const input = {...local(root,next),replaceProfile:true};
  const {session,pending} = profileKeys("north",original.sha256);
  for (const key of [session,pending]) {
    assert.equal((await storage.update(key,0,() => data("active"))).status,"READY");
    assert.equal(reason(await pinProfile(input,options)),"LOGOUT_REQUIRED");
    assert.deepEqual(await readProfile(options),{status:"READY",value});
    await storage.update(key,1,() => data(""));
  }
  assert.deepEqual(await pinProfile(input,options),{status:"READY",value:next});
});

test("two profiles cannot roll back or silently change the same local declaration", async t => {
  const {pinProfile,readProfile,readPolicy,root,options} = await setup(t);
  const north = profile("north");
  const south = {...profile("south"),policy:{...north.policy,coreVersions:["2.0.0"]}};
  const opts = {...options,profile:"south"};
  assert.equal((await pinProfile(local(root,north),options)).status,"READY");
  const propose = () => ({...local(root,south),replacePolicy:true});
  assert.equal(reason(await pinProfile(propose(),opts)),"POLICY_REVISION");
  south.policy.revision++;
  assert.equal(reason(await pinProfile(local(root,south),opts)),"POLICY_REPLACEMENT_REQUIRED");
  assert.equal(reason(await readProfile(opts)),"PROFILE_MISSING");
  assert.equal((await pinProfile(propose(),opts)).status,"READY");
  assert.equal(reason(await pinProfile({...local(root,north),replacePolicy:true},options)),"POLICY_REVISION");
  assert.deepEqual(await readPolicy(north.policy,options),{status:"READY",value:south.policy});
  assert.equal(reason(await readProfile(options)),"POLICY_CONFLICT");
});

test("parent replacement during initialization and failed callbacks never publish", async t => {
  const {storage,moduleUrl,root} = await fixture(t);
  const parent = join(root,"parent");
  mkdirSync(parent);
  const proc = spawnSync(process.execPath,["--input-type=module","-e",`
    import fs from "node:fs";
    import {syncBuiltinESMExports} from "node:module";
    import {openState} from ${JSON.stringify(moduleUrl("state"))};
    const mkdir = fs.mkdirSync, parent = ${JSON.stringify(parent)};
    fs.mkdirSync = (path,options) => {
      if (path === parent + "/state") {
        fs.renameSync(parent,parent + "-old");
        mkdir(parent);
      }
      return mkdir(path,options);
    };
    syncBuiltinESMExports();
    console.log(JSON.stringify(await openState(parent + "/state").snapshot("login")));
  `],{encoding:"utf8"});
  assert.equal(proc.status,0,proc.stderr);
  assert.equal(JSON.parse(proc.stdout).status,"BLOCKED");
  assert.equal((await storage.update("login",0,() => { throw null; })).status,"UNKNOWN");
  assert.deepEqual(await storage.snapshot("login"),snapshot(0,""));
});

test("bootstrap uses HTTPS only by explicit choice, rejects redirects and limits received bytes", async t => {
  const {bootstrapHttps,installPolicy,options} = await setup(t);
  const {default:https} = await import("node:https");
  const {Readable} = await import("node:stream");
  const {EventEmitter} = await import("node:events");
  const value = profile("north");
  const {pin,bytes} = pinned(value);
  const input = {from:pin.from,sha256:pin.sha256};
  const calls = [];
  let statusCode = 302, parts = [bytes];
  t.mock.method(https,"get",(url,settings,receive) => {
    calls.push({url,settings});
    const response = Readable.from(parts);
    response.statusCode = statusCode;
    response.headers = { location:"https://another.example/redirect" };
    queueMicrotask(() => receive(response));
    return new EventEmitter();
  });
  assert.equal(reason(await installPolicy(input,options)),"BOOTSTRAP_REQUIRED");
  assert.equal(calls.length,0);
  const opts = {...options,bootstrap:bootstrapHttps};
  assert.notEqual((await installPolicy(input,opts)).status,"READY");
  assert.equal(calls.length,1);
  statusCode = 200;
  parts = [data("a".repeat(32768)),data("b".repeat(32769))];
  assert.equal(reason(await installPolicy(input,opts)),"PROFILE_SIZE");
  parts = [bytes];
  assert.deepEqual(await installPolicy(input,opts),{status:"READY",value:value.policy});
  assert.equal(calls.length,3);
  for (const {url,settings} of calls) {
    assert.equal(url,pin.from);
    assert.deepEqual(Object.keys(settings).sort(),["agent","rejectUnauthorized","signal"]);
    assert.equal(settings.agent,false);
    assert.equal(settings.rejectUnauthorized,true);
    assert.ok(settings.signal instanceof AbortSignal);
  }
});

test("two processes cannot commit stale approval of one policy or publish half a pin", async t => {
  const {pinProfile,readProfile,readPolicy,root,options,location,moduleUrl} = await setup(t);
  const north = profile("north");
  const south = {...profile("south"),policy:{...north.policy,coreVersions:["2.0.0"]}};
  const other = {...options,profile:"south"};
  const competing = local(root,south);
  function child(input,interrupt = false) {
    return spawnSync(process.execPath,["--input-type=module","-e",`
      import {openState} from ${JSON.stringify(moduleUrl("state"))};
      import {pinProfile} from ${JSON.stringify(moduleUrl("trust"))};
      const storage = openState(${JSON.stringify(location)});
      const {update} = storage;
      storage.update = (key,...rest) => {
        if (${interrupt} && key === "registry:catalog") process.exit(81);
        return update(key,...rest);
      };
      console.log(JSON.stringify(await pinProfile(${JSON.stringify(input)},
        {profile:"south",storage,clock:{now:()=>${now}},confirm:()=>true})));
    `],{encoding:"utf8",timeout:10000});
  }
  let winner;
  const loser = await pinProfile(local(root,north),{...options,confirm() {
    winner = child(competing);
    return true;
  }});
  assert.equal(winner.status,0,winner.stderr);
  assert.equal(JSON.parse(winner.stdout).status,"READY");
  assert.equal(reason(loser),"STATE_CHANGED");
  assert.equal(reason(await readProfile(options)),"PROFILE_MISSING");
  const newer = {...south,revision:south.revision+1,policy:{...south.policy,revision:south.policy.revision+1}};
  const replacement = {...local(root,newer),replaceProfile:true,replacePolicy:true};
  const dead = child(replacement,true);
  assert.equal(dead.status,81,dead.stderr);
  assert.deepEqual(await readPolicy(north.policy,options),{status:"READY",value:south.policy});
  assert.deepEqual(await readProfile(other),{status:"READY",value:south});
  assert.deepEqual(await pinProfile(replacement,other),{status:"READY",value:newer});
  assert.deepEqual(await readPolicy(north.policy,options),{status:"READY",value:newer.policy});
});

test("replaced source parent during confirmation cannot publish", async t => {
  const {pinProfile,readProfile,root,options} = await setup(t);
  const source = join(root,"original");
  mkdirSync(source);
  const input = local(source,profile("north"));
  const result = await pinProfile(input,{...options,confirm() {
    renameSync(source,join(root,"renamed"));
    mkdirSync(source);
    local(source,profile("north"));
    return true;
  }});
  assert.notEqual(result.status,"READY");
  assert.equal(reason(await readProfile(options)),"PROFILE_MISSING");
});

test("pinning the same profile cannot accept damaged pinned bytes", async t => {
  const {pinProfile,readProfile,root,options,storage} = await setup(t);
  const input = local(root,profile("north"));
  assert.equal((await pinProfile(input,options)).status,"READY");
  const changed = await storage.update("registry:object:" + input.sha256,1,() => data("wrong"));
  assert.equal(changed.status,"READY");
  assert.equal(reason(await readProfile(options)),"OBJECT_INVALID");
  assert.equal(reason(await pinProfile(input,options)),"OBJECT_INVALID");
});

test("state can hold a complete preview with its metadata and reject oversize payloads", async t => {
  const {storage} = await fixture(t);
  const payload = Buffer.alloc(32*1024*1024+1024,23);
  const large = await storage.update("intent",0,() => payload);
  assert.equal(large.status,"READY");
  assert.ok(payload.equals((await storage.snapshot("intent")).value.bytes));
  const result = await storage.update("intent",1,() => Buffer.alloc(65*1024*1024));
  assert.notEqual(result.status,"READY");
  assert.equal((await storage.snapshot("intent")).value.generation,1);
});

test("pin metadata survives source removal, approval identifies both public sources", async t => {
  const {pinProfile,readPinnedProfile,root,options} = await setup(t);
  const value = profile("north");
  const input = local(root,value);
  assert.equal((await pinProfile(input,options)).status,"READY");
  rmSync(input.from);
  assert.deepEqual(await readPinnedProfile(options),{status:"READY",value:{profile:value,sha256:input.sha256}});
  const newer = {...value,revision:value.revision+1};
  const {pin,bytes} = pinned(newer);
  let approval;
  const result = await pinProfile({from:pin.from,sha256:pin.sha256,replaceProfile:true},{
    ...options,bootstrap:async () => ({status:"READY",value:bytes}),
    confirm:summary => { approval = summary; return true; },
  });
  assert.equal(result.status,"READY");
  assert.equal(approval.source,pin.from);
  assert.equal(approval.previousSource,"file");
  assert.equal(approval.previousSha256,input.sha256);
  assert.doesNotMatch(JSON.stringify(approval),/CERTIFICATE|planstage-trust/);
});

test("state trust is checked before bootstrap, foreign file owner before reading any bytes", async t => {
  const {pinProfile,location,root,options} = await setup(t);
  const {default:fs} = await import("node:fs");
  const {syncBuiltinESMExports} = await import("node:module");
  const {pin,bytes} = pinned(profile("north"));
  const file = local(root,profile("north"));
  const original = fs.lstatSync;
  const read = fs.readSync;
  let secretReads = 0, requests = 0;
  try {
    t.mock.method(fs,"lstatSync",(path,settings) => {
      const info = original(path,settings);
      if (path === file.from) info.uid = BigInt(process.getuid()) + 1n;
      return info;
    });
    t.mock.method(fs,"readSync",(...args) => { secretReads++; return read(...args); });
    syncBuiltinESMExports();
    assert.equal(reason(await pinProfile(file,options)),"PROFILE_PATH");
    assert.equal(secretReads,0);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  chmodSync(location,0o755);
  const result = await pinProfile({from:pin.from,sha256:pin.sha256},{...options,bootstrap:async () => {
    requests++;
    return {status:"READY",value:bytes};
  }});
  assert.equal(result.status,"BLOCKED");
  assert.equal(requests,0);
});

test("replacement rechecks source and expiry after confirmation before access to old credentials", async t => {
  const {pinProfile,profileKeys,storage,root,options} = await setup(t);
  const old = profile("north");
  const input = local(root,old);
  assert.equal((await pinProfile(input,options)).status,"READY");
  const keys = Object.values(profileKeys(old.name,input.sha256));
  const next = {...old,revision:old.revision+1};
  const source = join(root,"incoming");
  mkdirSync(source);
  const replacement = {...local(source,next),replaceProfile:true};
  let secretReads = 0, time = now;
  const opts = {...options,clock:{now:() => time},storage:{...storage,snapshot(key) {
    if (keys.includes(key)) secretReads++;
    return storage.snapshot(key);
  }}};
  const result = await pinProfile(replacement,{...opts,confirm() { time = next.expiresAt; return true; }});
  assert.notEqual(result.status,"READY");
  assert.equal(secretReads,0);
  time = now;
  const changed = await pinProfile(replacement,{...opts,confirm() {
    renameSync(source,join(root,"old"));
    mkdirSync(source);
    local(source,next);
    return true;
  }});
  assert.notEqual(changed.status,"READY");
  assert.equal(secretReads,0);
});

test("package inside Git cannot borrow a trusted state module through a link", async t => {
  const {root,options} = await setup(t);
  const pkg = join(root,"checkout");
  cpSync(join(root,"installed"),pkg,{recursive:true});
  mkdirSync(join(pkg,".git"));
  const file = join(pkg,"dist/application/core-registry-state.mjs");
  rmSync(file);
  symlinkSync(join(root,"installed/dist/application/core-registry-state.mjs"),file);
  const {pinProfile} = await import(pathToFileURL(join(pkg,"dist/application/core-registry-trust.mjs")));
  assert.equal(reason(await pinProfile(local(root,profile("north")),options)),"INSTALLATION_PATH");
});
