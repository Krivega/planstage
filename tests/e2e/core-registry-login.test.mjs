import { authority, issue } from "../helpers/registry-client-certificates.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, randomBytes, verify, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, get } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { hash, now, profile } from "../helpers/registry-client.mjs";

async function installed(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(),"planstage-login-")));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const pkg = join(root,"installed");
  for (const file of ["package.json","dist/kernel/hash.mjs","dist/kernel/migration-guard.mjs",
    "dist/config/roots.mjs","dist/storage/transactions.mjs","dist/storage/git-files.mjs",
    ...["contract","state","trust","login","https"].map(part => "dist/application/core-registry-" + part + ".mjs")]) {
    const target = join(pkg,file);
    mkdirSync(dirname(target),{recursive:true});
    copyFileSync(join(import.meta.dirname,"../..",file),target);
  }
  const moduleUrl = part => pathToFileURL(join(pkg,"dist/application/core-registry-" + part + ".mjs")).href;
  const {openState} = await import(moduleUrl("state"));
  const trust = await import(moduleUrl("trust"));
  const location = join(root,"state");
  const storage = openState(location);
  const time = {now};
  const options = {storage,profile:"north",clock:{now:() => time.now,monotonic:() => performance.now(),skewMs:2000},
    confirm:async () => true};
  function file(value) {
    const from = join(root,value.name + ".json");
    const bytes = JSON.stringify(value);
    writeFileSync(from,bytes,{mode:0o600});
    return {from,sha256:hash(bytes)};
  }
  return {root,moduleUrl,location,trust,options,time,file};
}

test("original pin remains available only for revocation after expiry and policy change", async t => {
  const {trust,options,time,file} = await installed(t);
  const original = profile("north");
  const pin = file(original);
  assert.equal((await trust.pinProfile(pin,options)).status,"READY");
  const changed = structuredClone(original);
  changed.policy.revision++;
  assert.equal((await trust.installPolicy({...file(changed),replacePolicy:true},options)).status,"READY");
  for (time.now of [now,original.expiresAt]) {
    assert.equal((await trust.readPinnedProfile(options)).status,"BLOCKED");
    const revoke = await trust.readRevocationProfile(options);
    assert.equal(revoke.status,"READY");
    assert.equal(revoke.value.sha256,pin.sha256);
    assert.deepEqual(revoke.value.profile,original);
  }
});

function authorization(profile,state,challenge) {
  const {clientId,redirectUri,authorizationUrl} = profile.identity;
  return {state,url:authorizationUrl+"?"+new URLSearchParams({
    response_type:"code",client_id:clientId,scope:"read_user",redirect_uri:redirectUri,
    state,code_challenge:challenge,code_challenge_method:"S256",
  })};
}

function visit(url,host) {
  return new Promise((resolve,reject) => {
    get(url,{agent:false,headers:host ? {Host:host} : {}},res => {
      res.resume();
      resolve({status:res.statusCode,url:res.headers.location});
    }).once("error",reject);
  });
}

async function setup(t) {
  const f = await installed(t);
  const {moduleUrl,root,options,time,file} = f;
  const auth = await import(moduleUrl("login"));
  const value = profile("north");
  value.ca = authority(root,"server");
  value.clientCa = authority(root,"client");
  writeFileSync(join(root,"server.pem"),value.ca);
  writeFileSync(join(root,"client.pem"),value.clientCa);
  time.now = Date.now()+60000;
  value.expiresAt = time.now+86400000;
  const port = createServer().listen(0,"127.0.0.1");
  await once(port,"listening");
  value.identity.redirectUri = "http://127.0.0.1:"+port.address().port+"/return";
  await new Promise(resolve => port.close(resolve));
  const pin = file(value);
  const session = "42600000-0000-4000-8000-000000000001";
  const state = randomBytes(32).toString("base64url");
  const code = "one-time-code";
  const log = {calls:[],identities:[],callbacks:[],lists:0};
  const faults = {};
  const reply = (data,statusCode=200) => ({statusCode,bytes:Buffer.from(JSON.stringify(data))});
  const callback = value.identity.redirectUri+"?state="+state+"&code="+code;
  options.browser = {async open(url) {
    log.start = url;
    const redirect = await visit(url);
    log.redirect = redirect;
    if (faults.open) return faults.open(url,callback);
    log.callbacks.push((await visit(callback)).status);
  }};
  options.transport = {
    async request(profile,route,bytes) {
      log.calls.push(route);
      const body = JSON.parse(bytes);
      if (route === "/login/begin") {
        log.begin = body;
        const result = authorization(profile,state,body.challenge);
        return reply(faults.begin?.(result) ?? result);
      }
      if (route === "/login/confirm") {
        log.confirm = body;
        const cert = issue(root,body.csr,faults.cert,time.now);
        log.cert = cert;
        return reply({session,sourceId:value.sourceId,userId:123,cert,...faults.confirm});
      }
      throw Error();
    },
    withIdentity(pair) {
      log.identities.push(pair);
      return {async request(profile,route,bytes) {
        log.calls.push(route);
        if (route === "/login/logout") {
          log.logout = JSON.parse(bytes);
          log.origin = profile.loginOrigin;
          if (faults.logout) return faults.logout();
          return reply({revoked:true});
        }
        if (route === "/v1/plans" && bytes === undefined) {
          const workspace = new X509Certificate(pair.cert).fingerprint256;
          const audience = hash(JSON.stringify(["git.north.example","17",123,workspace,session]));
          const data = {status:"READY",reasons:[],sourceId:value.sourceId,audience,complete:true,
            serviceRevision:value.serviceRevision,operationReadVersion:2,rows:[]};
          return reply(await faults.list?.(data) ?? data);
        }
        throw Error();
      }};
    },
  };
  options.verifyList = (bytes,profile,audience) => {
    log.lists++;
    const data = JSON.parse(bytes);
    return data.audience === audience && data.sourceId === profile.sourceId &&
      data.complete === true && data.rows.length === 0;
  };
  return {...f,auth,value,session,pin,code,state,log,faults,reply};
}

test("FR-05 reports missing v2 on login only after confirmed revocation",async t => {
  for (const confirmed of [true,false]) {
    const {auth,options,pin,log,faults,reply} = await setup(t);
    faults.list = data => ({...data,operationReadVersion:undefined});
    if (!confirmed) faults.logout = () => reply({revoked:false});
    const result = await auth.login(pin,options);
    assert.deepEqual(log.calls,["/login/begin","/login/confirm","/v1/plans","/login/logout"]);
    assert.equal(result.status,confirmed ? "BLOCKED" : "UNKNOWN");
    assert.equal(result.reasons[0].code,confirmed ? "OPERATION_READ_V2_REQUIRED" : "REVOCATION_UNCONFIRMED");
    assert.equal((await auth.status({},options)).value.session,confirmed ? "absent" : "revoking");
  }
});

test("FR-05 a later status check supersedes an incompatible reply in flight",async t => {
  const {auth,options,pin,faults} = await setup(t);
  assert.equal((await auth.login(pin,options)).status,"READY");
  let newer;
  faults.list = async data => {
    delete faults.list;
    newer = await auth.status({check:true},options);
    return {...data,operationReadVersion:undefined};
  };
  const earlier = await auth.status({check:true},options);
  assert.equal(newer.status,"READY");
  assert.deepEqual(earlier.reasons,[{code:"REQUEST_CHANGED"}]);
  faults.list = data => ({...data,complete:undefined,rows:[null]});
  assert.deepEqual((await auth.status({check:true},options)).reasons,[{code:"LIST_INVALID"}]);
});

test("login signs the CSR and proof, verifies the recipient, status does not return credentials", async t => {
  const {auth,options,pin,value,log,state,code,root} = await setup(t);
  const result = await auth.login(pin,options);
  assert.equal(result.status,"READY",JSON.stringify({result,calls:log.calls}));
  assert.deepEqual(log.calls,["/login/begin","/login/confirm","/v1/plans"]);
  assert.deepEqual(Object.keys(log.begin).sort(),["challenge","csr"]);
  const {csr,challenge} = log.begin;
  assert.match(csr,/-----END CERTIFICATE REQUEST-----\n$/);
  const pub = execFileSync("openssl",["req","-verify","-noout","-pubkey","-subject","-nameopt","RFC2253"],
    {cwd:root,input:csr,encoding:"utf8",stdio:"pipe"});
  assert.match(pub,/subject=\s*CN=north-reader(?:\n|$)/);
  assert.equal(createPublicKey(pub).asymmetricKeyDetails.namedCurve,"prime256v1");
  const {verifier,signature,...proof} = log.confirm;
  assert.deepEqual(proof,{csr,state,code});
  assert.equal(createHash("sha256").update(verifier).digest("base64url"),challenge);
  assert.match(verifier,/^[\w-]{43}$/);
  assert.match(signature,/^[\w-]+$/);
  const message = ["north-login-v1","git.north.example",17,state,hash(csr),hash(code),hash(verifier)];
  assert.ok(verify("sha256",Buffer.from(JSON.stringify(message)),pub,Buffer.from(signature,"base64url")));
  assert.equal(new URL(log.start).origin,new URL(value.identity.redirectUri).origin);
  assert.deepEqual(log.redirect,{status:302,url:authorization(value,state,challenge).url});
  assert.ok(new X509Certificate(log.cert).checkPrivateKey(createPrivateKey(log.identities[0].key)));
  const local = await auth.status({},options);
  assert.equal(local.value.remote,"notChecked");
  assert.equal(local.value.session,"active");
  assert.equal(local.value.userId,123);
  assert.equal(log.lists,1);
  const remote = await auth.status({check:true},options);
  assert.equal(remote.value.remote,"checked");
  assert.equal(log.lists,2);
  assert.doesNotMatch(JSON.stringify([result,local,remote]),/BEGIN|rows|one-time-code|verifier|https?:|42600000/);
});

function crash(f,point) {
  const {root,moduleUrl,location,value,time,pin} = f;
  const script = `
    import {execFileSync} from "node:child_process";
    import {writeFileSync,appendFileSync} from "node:fs";
    import {join} from "node:path";
    import {openState} from "${moduleUrl("state")}";
    import {login,logout} from "${moduleUrl("login")}";
    const storage = openState(${JSON.stringify(location)});
    const root = ${JSON.stringify(root)};
    const now = ${time.now};
    const profile = ${JSON.stringify(value)};
    const state = "a".repeat(42)+"A";
    const issue = ${issue};
    const authorization = ${authorization};
    const stop = where => { if (where === ${JSON.stringify(point)}) process.exit(79); };
    const update = storage.update;
    const wrapped = {...storage,async update(...args) {
      const result = await update(...args);
      if (result.value?.bytes?.toString().includes('"mode":"revoking"')) stop("revoking");
      return result;
    }};
    const browser = {async open(url) {
      await fetch(url,{redirect:"manual"});
      await fetch(profile.identity.redirectUri+"?state="+state+"&code=ephemeral");
    }};
    const reply = data => ({statusCode:200,bytes:Buffer.from(JSON.stringify(data))});
    const transport = {
      async request(p,route,bytes) {
        const {challenge,csr} = JSON.parse(bytes);
        if (route === "/login/begin") return reply(authorization(p,state,challenge));
        if (route === "/login/confirm") {
          appendFileSync(join(root,"calls"),"1");
          stop("confirm");
          const cert = issue(root,csr,{},now);
          return reply({cert,userId:123,session:"42600000-0000-4000-8000-000000000001",sourceId:p.sourceId});
        }
      },
      withIdentity() { return {async request(p,route) { stop(route); throw Error(); }}; }
    };
    const options = {storage:wrapped,browser,transport,profile:"north",confirm:async () => true,
      verifyList:() => false,clock:{now:() => now,monotonic:() => performance.now(),skewMs:2000}};
    if (${JSON.stringify(point)} === "active") {
      options.transport.withIdentity = () => ({request() { stop("active"); }});
      await logout(options);
    } else await login(${JSON.stringify(pin)},options);
  `;
  const proc = spawnSync(process.execPath,["--input-type=module","-e",script],{encoding:"utf8",timeout:10000});
  assert.equal(proc.status,79,proc.stderr);
  assert.equal(proc.stdout,"");
}

test("session survives interruption safely",async t => {
  const f = await setup(t);
  const {auth,options,time,root,log} = f;
  crash(f,"confirm");
  const lastIssueAt = time.now+300000;
  time.now = lastIssueAt+8*3600000+options.clock.skewMs-1;
  const retry = await auth.login({},options);
  const confirmCalls = readFileSync(join(root,"calls"),"utf8").length+
    log.calls.filter(route => route === "/login/confirm").length;
  assert.equal(confirmCalls,1);
  assert.notEqual(retry.status,"READY");
  assert.equal((await auth.status({},options)).value.session,"pending");
  time.now++;
  assert.equal((await auth.login({},options)).status,"READY");
});

test("unknown skew and an unconfirmed response block another issue indefinitely",async t => {
  const {auth,pin,options,time,log,trust} = await setup(t);
  delete options.clock.skewMs;
  const original = options.transport.request;
  options.transport.request = async (profile,route,bytes) => {
    if (route === "/login/confirm") {
      log.calls.push(route);
      throw Error("ephemeral");
    }
    return original(profile,route,bytes);
  };
  const lost = await auth.login(pin,options);
  assert.equal(lost.status,"UNKNOWN");
  assert.doesNotMatch(JSON.stringify(lost),/ephemeral/);
  const {pending} = trust.profileKeys(options.profile,pin.sha256);
  const raw = (await options.storage.snapshot(pending)).value.bytes.toString();
  const pub = execFileSync("openssl",["req","-noout","-pubkey"],{input:log.begin.csr});
  assert.ok(raw.includes(hash(createPublicKey(pub).export({format:"der",type:"spki"}))));
  assert.doesNotMatch(raw,/BEGIN|verifier|one-time-code/);
  time.now += 12*3600000;
  options.clock.skewMs = 0;
  assert.notEqual((await auth.login({},options)).status,"READY");
  assert.equal(log.calls.length,2);
});

test("late login A cannot overwrite a replacement",async t => {
  const {auth,options,value,pin,trust,file,log} = await setup(t);
  assert.equal((await trust.pinProfile(pin,options)).status,"READY");
  const publicStatus = () => auth.status({},options);
  const waiting = Promise.withResolvers(), resume = Promise.withResolvers();
  const delayed = auth.login({}, {...options,storage:{...options.storage,async exclusive(...args) {
    waiting.resolve();
    await resume.promise;
    return options.storage.exclusive(...args);
  }}});
  await waiting.promise;
  value.revision++;
  value.loginOrigin = "https://new.example";
  assert.equal((await trust.pinProfile({...file(value),replaceProfile:true},options)).status,"READY");
  const beforeB = await publicStatus();
  resume.resolve();
  assert.notEqual((await delayed).status,"READY");
  assert.deepEqual(await publicStatus(),beforeB);
  assert.deepEqual(log.calls,[]);
  assert.deepEqual(log.identities,[]);
});

test("occupied callback and substituted authorization URLs stop before the browser",async t => {
  const {auth,options,pin,value,log,faults} = await setup(t);
  const {port} = new URL(value.identity.redirectUri);
  const busy = createServer().listen(Number(port),"127.0.0.1");
  await once(busy,"listening");
  try {
    assert.equal((await auth.login(pin,options)).reasons[0].code,"CALLBACK_UNAVAILABLE");
    assert.deepEqual(log.calls,[]);
  } finally { await new Promise(resolve => busy.close(resolve)); }
  for (const change of [url => url+"&other=1",url => url.replace("S256","plain"),
    url => url.replace("read_user","api"),url => url.replace("git.north","other"),
    url => url.replace(/(response_type=code)&(client_id=north-app)/,"$2&$1")]) {
    faults.begin = data => ({...data,url:change(data.url)});
    assert.equal((await auth.login({},options)).reasons[0].code,"AUTHORIZATION_INVALID");
  }
  assert.equal(log.start,undefined);
});

test("single local redirect, exact Host, path and state, no duplicates, denial stops waiting",async t => {
  const {auth,options,log,pin,faults} = await setup(t);
  faults.open = async (url,callback) => {
    for (const target of [url,callback.replace("/return","/else"),callback.replace("state=","state=wrong"),
      callback+"&code=again",callback+"&state=x"]) log.callbacks.push((await visit(target)).status);
    log.callbacks.push((await visit(callback,"localhost")).status);
    await visit(callback.replace("&code=one-time-code","&error=access_denied&error_description=deny"));
  };
  options.signal = AbortSignal.timeout(3000);
  assert.equal((await auth.login(pin,options)).reasons[0].code,"LOGIN_DENIED");
  assert.deepEqual(log.callbacks,[400,400,400,400,400,400]);
  assert.deepEqual(log.calls,["/login/begin"]);
});

test("no confirmation if durable marker cannot be saved or list validation is absent",async t => {
  const {auth,options,pin,log,trust} = await setup(t);
  assert.equal((await trust.pinProfile(pin,options)).status,"READY");
  assert.notEqual((await auth.login({},{...options,verifyList:undefined})).status,"READY");
  assert.deepEqual(log.calls,[]);
  const broken = {...options.storage,async update() { throw Error("disk"); }};
  assert.notEqual((await auth.login({},{...options,storage:broken})).status,"READY");
  assert.deepEqual(log.calls,["/login/begin"]);
});

test("logout invalidates before network and retries only the same session even with expired profile",async t => {
  const {auth,options,pin,log,value,session,faults,time,trust,file} = await setup(t);
  value.expiresAt = time.now+30000;
  assert.equal((await auth.login(file(value),options)).status,"READY");
  let during;
  faults.logout = async () => {
    during = await auth.status({check:true},options);
    throw Error("lost");
  };
  assert.equal((await auth.logout(options)).status,"UNKNOWN");
  assert.notEqual(during.status,"READY");
  assert.deepEqual(log.logout,{session});
  assert.equal((await auth.status({},options)).value.session,"revoking");
  assert.notEqual((await auth.login({},options)).status,"READY");
  value.revision++;
  value.loginOrigin = "https://new.example";
  assert.equal((await trust.pinProfile({...file(value),replaceProfile:true},options)).status,"BLOCKED");
  value.policy.revision++;
  assert.equal((await trust.installPolicy({...file(value),replacePolicy:true},options)).status,"READY");
  time.now += 31000;
  delete faults.logout;
  const result = await auth.logout(options);
  assert.equal(result.value.revoked,true);
  assert.equal(log.origin,"https://login.north.example");
  assert.equal(log.calls.filter(route => route === "/login/logout").length,2);
  assert.deepEqual(log.identities.at(-1),log.identities[0]);
});

test("recipient mismatch forces revocation without publishing a usable session",async t => {
  const {auth,options,pin,log,faults,reply,time} = await setup(t);
  faults.list = data => ({...data,audience:hash("wrong")});
  faults.logout = () => reply({revoked:true},201);
  assert.equal((await auth.login(pin,options)).status,"UNKNOWN");
  assert.equal(log.calls.at(-1),"/login/logout");
  assert.equal((await auth.status({},options)).value.session,"revoking");
  time.now += 3600000;
  const expired = await auth.logout(options);
  assert.deepEqual(expired.value,{expired:true,revoked:false});
  assert.equal((await auth.status({},options)).value.session,"absent");
  assert.equal(log.calls.length,4);
});

test("late login A with explicit digest cannot follow B installed just after the pin",async t => {
  const {auth,options,value,pin,trust,file,log} = await setup(t);
  const wrapped = {...options.storage,async exclusive(...args) {
    const result = await options.storage.exclusive(...args);
    value.revision++;
    value.loginOrigin = "https://new.example";
    await trust.pinProfile({...file(value),replaceProfile:true},options);
    return result;
  }};
  const delayed = await auth.login(pin,{...options,storage:wrapped});
  assert.equal(delayed.reasons[0].code,"PROFILE_CHANGED");
  assert.deepEqual(log.calls,[]);
  assert.equal((await auth.status({},options)).value.revision,value.revision);
});

test("cancel after issuance or during list verification revokes with an independent deadline",async t => {
  for (const stage of ["confirm","list"]) {
    const {auth,options,pin,log} = await setup(t);
    const controller = new AbortController();
    options.signal = controller.signal;
    if (stage === "confirm") {
      const request = options.transport.request;
      options.transport.request = async (...args) => {
        const response = await request(...args);
        if (args[1] === "/login/confirm") controller.abort();
        return response;
      };
    } else options.verifyList = () => { controller.abort(); return true; };
    const result = await auth.login(pin,options);
    assert.notEqual(result.status,"READY");
    assert.equal(log.calls.at(-1),"/login/logout");
    assert.equal((await auth.status({},{...options,signal:undefined})).value.session,"absent");
  }
});

test("a concurrent logout between snapshots prevents sending the previous identity",async t => {
  const {auth,options,pin,log,trust} = await setup(t);
  assert.equal((await auth.login(pin,options)).status,"READY");
  const {pending} = trust.profileKeys(options.profile,pin.sha256);
  const wrapped = {...options.storage,async snapshot(name) {
    if (name === pending) await auth.logout(options);
    return options.storage.snapshot(name);
  }};
  assert.notEqual((await auth.status({check:true},{...options,storage:wrapped})).status,"READY");
  assert.equal(log.calls.at(-1),"/login/logout");
});

test("confirmed pair survives an interruption only for revocation",async t => {
  for (const point of ["revoking","/v1/plans","/login/logout","active"]) {
    const f = await setup(t);
    const {auth,options,log} = f;
    if (point === "active") {
      assert.equal((await auth.login(f.pin,options)).status,"READY");
      log.calls.length = 0;
    }
    crash(f,point);
    assert.equal((await auth.status({},options)).value.session,"revoking");
    assert.notEqual((await auth.readSession(options)).status,"READY");
    assert.notEqual((await auth.login({},options)).status,"READY");
    assert.equal((await auth.logout(options)).value.revoked,true);
    assert.deepEqual(log.calls,["/login/logout"]);
  }
});

test("source, user, session, leaf, issuer, purpose and lifetime must all match",async t => {
  for (const fault of [{confirm:{sourceId:"other"}},{confirm:{userId:"123"}},
    {confirm:{session:"42600000-0000-3000-8000-000000000001"}},
    {cert:{cn:"other"}},{cert:{issuer:"server"}},{cert:{usage:"clientAuth,serverAuth"}},
    {cert:{duration:28801}},{confirm:{cert:"malformed"}}]) {
    const {auth,options,pin,log,faults} = await setup(t);
    Object.assign(faults,fault);
    const result = await auth.login(pin,options);
    assert.equal(result.status,"UNKNOWN");
    assert.equal((await auth.status({},options)).value.session,"pending");
    assert.deepEqual(log.calls,["/login/begin","/login/confirm"]);
    assert.deepEqual(log.identities,[]);
  }
});

test("a second callback and profile replacement fail throughout the login lock",async t => {
  const {auth,options,pin,log,faults,trust,file,value,code,state} = await setup(t);
  let replacement;
  faults.list = async data => {
    const target = value.identity.redirectUri+"?state="+state+"&code="+code;
    log.callbacks.push((await visit(target)).status);
    replacement = await trust.pinProfile({...file({...value,revision:value.revision+1}),replaceProfile:true},options);
    return data;
  };
  assert.equal((await auth.login(pin,options)).status,"READY");
  assert.equal(replacement.reasons[0].code,"STATE_BUSY");
  assert.equal(log.callbacks.at(-1),400);
  assert.equal(log.calls.filter(route => route === "/login/confirm").length,1);
});

test("five minute deadline also checks the injected monotonic clock",async t => {
  const {auth,options,pin,log,faults} = await setup(t);
  let elapsed = 0;
  options.clock.monotonic = () => elapsed;
  faults.open = (_,callback) => {
    elapsed = 300000;
    return visit(callback);
  };
  assert.equal((await auth.login(pin,options)).reasons[0].code,"LOGIN_TIMED_OUT");
  assert.deepEqual(log.calls,["/login/begin"]);
});

test("uncertain issuance also requires a current bound on clock skew",async t => {
  const f = await setup(t);
  const {auth,options,time,log} = f;
  crash(f,"confirm");
  time.now += 300000+8*3600000+options.clock.skewMs;
  delete options.clock.skewMs;
  assert.notEqual((await auth.login({},options)).status,"READY");
  options.clock.skewMs = 10000;
  assert.notEqual((await auth.login({},options)).status,"READY");
  assert.deepEqual(log.calls,[]);
  time.now += 8000;
  assert.equal((await auth.login({},options)).status,"READY");
});

test("delayed logout cannot revoke a later session of the same profile",async t => {
  const {auth,options,pin,log} = await setup(t);
  assert.equal((await auth.login(pin,options)).status,"READY");
  const waiting = Promise.withResolvers(), resume = Promise.withResolvers();
  const late = auth.logout({...options,storage:{...options.storage,async exclusive(...args) {
    waiting.resolve();
    await resume.promise;
    return options.storage.exclusive(...args);
  }}});
  await waiting.promise;
  assert.equal((await auth.logout(options)).value.revoked,true);
  assert.equal((await auth.login({},options)).status,"READY");
  resume.resolve();
  assert.notEqual((await late).status,"READY");
  assert.equal(log.calls.filter(route => route === "/login/logout").length,1);
  assert.equal((await auth.status({},options)).value.session,"active");
});

test("list observer cannot redirect cleanup to an unpinned endpoint",async t => {
  const {auth,options,pin,log,value} = await setup(t);
  options.verifyList = (_,profile) => {
    profile.loginOrigin = "https://new.example";
    return false;
  };
  assert.notEqual((await auth.login(pin,options)).status,"READY");
  assert.equal(log.origin,value.loginOrigin);
});

test("a known cancellation before confirm leaves no possible issue",async t => {
  const {auth,options,pin,log,trust} = await setup(t);
  const controller = new AbortController();
  const {pending} = trust.profileKeys(options.profile,pin.sha256);
  const storage = {...options.storage,async update(...args) {
    const result = await options.storage.update(...args);
    if (args[0] === pending) controller.abort();
    return result;
  }};
  assert.notEqual((await auth.login(pin,{...options,storage,signal:controller.signal})).status,"READY");
  assert.deepEqual(log.calls,["/login/begin"]);
  assert.equal((await auth.status({},options)).value.session,"absent");
});

function tlsLeaf(root,p,name,usage,expired=false) {
  const client = name==="client";
  writeFileSync(join(root,name+".pem"),client ? p.clientCa : p.ca);
  const csr = execFileSync("openssl",["req","-new","-newkey","ec","-pkeyopt",
    "ec_paramgen_curve:prime256v1","-nodes","-keyout",name+".leaf","-subj","/CN=localhost"],
    {cwd:root,encoding:"utf8",stdio:["ignore","pipe","pipe"]});
  const cert = issue(root,csr,{issuer:name,usage,cn:"localhost"},Date.now()-(expired?7200000:0));
  return {cert,key:readFileSync(join(root,name+".leaf"),"utf8")};
}

test("HTTPS sends credentials only to the pinned endpoint and enforces streaming limits", async t => {
  const {root,moduleUrl} = await installed(t);
  const {createServer: tlsServer} = await import("node:https");
  const {request,transport} = await import(moduleUrl("https"));
  const {decode} = await import(moduleUrl("contract"));
  assert.deepEqual(decode(Buffer.from('{"revoked":true,"other":[false,null]}')),
    {revoked:true,other:[false,null]});
  assert.throws(() => decode(Buffer.from('{"revoked":false,"revoked":true}')));
  const p = profile("north");
  p.ca = authority(root,"server");
  p.clientCa = authority(root,"client");
  const identity = tlsLeaf(root,p,"client","clientAuth");
  const calls = [];
  let mode = "ok";
  async function endpoint(name,pair) {
    const server = tlsServer({...pair,ca:p.clientCa,requestCert:true,rejectUnauthorized:false},(req,res) => {
      calls.push([name,req.url,req.method,req.socket.authorized]);
      req.resume();
      if (mode==="hang") return;
      if (mode==="redirect") res.writeHead(307,{location:"/login/confirm"});
      if (mode==="large") res.write("x");
      res.end("1234");
    });
    t.after(() => { server.closeAllConnections(); server.close(); });
    server.listen(0,"127.0.0.1");
    await once(server,"listening");
    return "https://127.0.0.1:"+server.address().port;
  }
  const pair = tlsLeaf(root,p,"server","serverAuth\nsubjectAltName = IP:127.0.0.1");
  p.loginOrigin = await endpoint("login",pair);
  p.registryOrigin = await endpoint("registry",pair);
  const bytes = Buffer.from("{}");
  const limits = {timeoutMs:2000,maxBytes:4};
  const signal = new AbortController().signal;
  const start = () => request(p,"/login/begin",bytes,limits,signal);
  assert.deepEqual(await start(),{statusCode:200,bytes:Buffer.from("1234")});
  mode = "redirect";
  const refused = promise => assert.rejects(promise,error => error.message==="REGISTRY_HTTPS");
  await refused(start());
  assert.equal(calls.length,2);
  mode = "large";
  await refused(start());
  mode = "hang";
  await refused(request(p,"/login/begin",bytes,{...limits,timeoutMs:50},signal));
  mode = "ok";
  const auth = transport.withIdentity(identity,p);
  await auth.request(p,"/v1/plans",undefined,limits,signal);
  await auth.request(p,"/login/logout",bytes,limits,signal);
  const operation = "/v2/operations/42600000-0000-4000-8000-000000000001";
  await auth.request(p,operation,undefined,limits,signal);
  assert.deepEqual(calls.slice(-3),[
    ["registry","/v1/plans","GET",true],["login","/login/logout","POST",true],
    ["registry",operation,"GET",true],
  ]);
  assert.deepEqual(calls[0],["login","/login/begin","POST",false]);
  const count = calls.length;
  for (const path of [p.registryOrigin+"/v1/plans","/v1/plans?next=x","/v1/operations/a",
      operation+"/..","/login/confirm","/v2/operations/unknown"]) {
    await refused(auth.request(p,path,undefined,limits,signal));
  }
  await refused(request(p,"/v1/plans",undefined,limits,signal));
  await refused(auth.request({...p,registryOrigin:p.loginOrigin},"/v1/plans",undefined,limits,signal));
  await refused(request(p,"/login/begin",Buffer.alloc(1024*1024+1),limits,signal));
  await refused(request(p,"/login/begin",bytes,limits,AbortSignal.abort()));
  await refused(request({...p,ca:p.clientCa},"/login/begin",bytes,limits,signal));
  const wrongName = await endpoint("wrong-name",tlsLeaf(root,p,"server","serverAuth"));
  const expired = await endpoint("expired",tlsLeaf(root,p,"server","serverAuth\nsubjectAltName = IP:127.0.0.1",true));
  for (const loginOrigin of [wrongName,expired,p.loginOrigin+"/other","http://127.0.0.1"]) {
    await refused(request({...p,loginOrigin},"/login/begin",bytes,limits,signal));
  }
  assert.equal(calls.length,count);
});

test("login, status and logout use the issued identity over mutual TLS", async t => {
  const {root,options,auth,log,file,value,time,moduleUrl,session} = await setup(t);
  const {createServer: tlsServer} = await import("node:https");
  const {transport} = await import(moduleUrl("https"));
  const handlers = options.transport;
  const serverKey = tlsLeaf(root,value,"server","serverAuth\nsubjectAltName = IP:127.0.0.1");
  const received = [];
  const server = tlsServer({...serverKey,ca:value.clientCa,requestCert:true,rejectUnauthorized:false},
    async (req,res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const authenticated = req.url === "/v1/plans" || req.url === "/login/logout";
      const {raw} = req.socket.getPeerCertificate();
      received.push([req.method,req.url,req.socket.authorized]);
      if (authenticated) {
        assert(req.socket.authorized);
        assert(raw.equals(new X509Certificate(log.cert).raw));
      } else assert.equal(raw,undefined);
      const provider = authenticated ? handlers.withIdentity({cert:log.cert}) : handlers;
      const response = await provider.request(value,req.url,chunks.length ? Buffer.concat(chunks) : undefined);
      res.writeHead(response.statusCode,{"Content-Type":"application/json"});
      res.end(response.bytes);
    });
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  time.now = Date.now();
  value.loginOrigin = value.registryOrigin = "https://127.0.0.1:"+server.address().port;
  options.transport = transport;
  assert.equal((await auth.login(file(value),options)).status,"READY");
  assert.equal((await auth.status({check:true},options)).status,"READY");
  assert.equal((await auth.logout(options)).status,"READY");
  assert.deepEqual(log.logout,{session});
  assert.deepEqual(received,[
    ["POST","/login/begin",false],["POST","/login/confirm",false],
    ["GET","/v1/plans",true],["GET","/v1/plans",true],["POST","/login/logout",true],
  ]);
});


test("cancellation during the final snapshot cannot report an active login or checked session",async t => {
  for (const stage of ["login","check"]) {
    const {auth,options,pin,log} = await setup(t);
    if (stage === "check") assert.equal((await auth.login(pin,options)).status,"READY");
    const controller = new AbortController();
    const storage = options.storage;
    let cancel = false;
    options.signal = controller.signal;
    options.storage = {...storage,
      async update(...args) {
        const result = await storage.update(...args);
        if (result.value?.bytes?.toString().includes('"mode":"active"')) cancel = true;
        return result;
      },
      async snapshot(name) {
        const result = await storage.snapshot(name);
        if (name === "registry:catalog" && (cancel || (stage === "check" && log.lists === 2))) controller.abort();
        return result;
      },
    };
    const result = stage === "login" ? await auth.login(pin,options) : await auth.status({check:true},options);
    assert(controller.signal.aborted);
    assert.notEqual(result.status,"READY");
    if (stage === "login") assert.equal(log.calls.at(-1),"/login/logout");
  }
});

test("issuer exceeding the lifetime bound invalidates automatic expiry of pending issuance",async t => {
  const {auth,options,pin,time,faults,log} = await setup(t);
  faults.cert = {duration:43200};
  assert.equal((await auth.login(pin,options)).status,"UNKNOWN");
  time.now += 300000+8*3600000+options.clock.skewMs;
  delete faults.cert;
  assert.notEqual((await auth.login({},options)).status,"READY");
  assert.deepEqual(log.calls,["/login/begin","/login/confirm"]);
});

test("profile expiry during the last session snapshot invalidates the checked result",async t => {
  const {auth,options,trust,time,value,file,log} = await setup(t);
  value.expiresAt = time.now+10000;
  const pin = file(value);
  assert.equal((await auth.login(pin,options)).status,"READY");
  const {session} = trust.profileKeys(options.profile,pin.sha256);
  const wrapped = {...options.storage,async snapshot(name) {
    const snapshot = await options.storage.snapshot(name);
    if (name === session && log.lists === 2) time.now = value.expiresAt;
    return snapshot;
  }};
  const result = await auth.status({check:true},{...options,storage:wrapped});
  assert.equal(log.lists,2);
  assert.notEqual(result.status,"READY");
});

test("cancellation releases the login lock when the list verifier stalls", {timeout:5000}, async t => {
  const {auth,options,pin,log} = await setup(t);
  const controller = new AbortController();
  options.signal = controller.signal;
  options.verifyList = () => {
    queueMicrotask(() => controller.abort());
    return new Promise(() => {});
  };
  assert.notEqual((await auth.login(pin,options)).status,"READY");
  assert.equal(log.calls.at(-1),"/login/logout");
  assert.equal((await auth.status({},{...options,signal:undefined})).value.session,"absent");
});
