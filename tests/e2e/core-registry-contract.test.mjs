import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { now, pinned, profile, proof, identity, relogin, vectors, wireExamples } from "../helpers/registry-client.mjs";
import { parseProfile, loginBytes, audience } from "../../dist/application/core-registry-contract.mjs";

function parse(value, raw) {
  const { bytes, pin } = pinned(value, raw);
  return parseProfile(bytes, pin, now);
}

test("profile rejects substitutions", () => {
  for (const name of ["north", "south"]) {
    const value = profile(name);
    const parsed = parse(value);
    assert.equal(parsed.status, "READY");
    assert.deepEqual(parsed.value, value);
    const json = JSON.stringify(value);
    for (const raw of [
      '{"name":"changed",' + json.slice(1),
      json.replace('"server":', '"s\\u0065rver":"other.example","server":'),
      json.replace('"owner":', '"owner":"text","owner":'),
      json.padEnd(65537),
      'export default ' + json,
    ]) assert.notEqual(parse(value, raw).status, "READY");
    assert.equal(parse(value, json.padEnd(65536)).status, "READY");
    const { bytes, pin } = pinned(value);
    bytes[bytes.indexOf(name)] = 97;
    assert.notEqual(parseProfile(bytes, pin, now).status, "READY");
  }
});

test("pin, size and digest are checked before profile contents", () => {
  const value = profile("north");
  const { bytes, pin } = pinned(value);
  function blocked(raw, changes, code) {
    assert.deepEqual(parseProfile(raw, { ...pin, ...changes }, now),
      {status: "BLOCKED", reasons: [{code}]});
  }
  blocked(new Uint8Array(65537), {from: ""}, "PROFILE_SIZE");
  for (const from of ["relative", "../file", "//other/file", "/tmp/../other", "/tmp//file",
    "/tmp/file\0", "/tmp/.git/config", "/tmp/file/", "file:///tmp/file", "http://example.org/a",
    "https://user@org.example/a", "https://org.example/a?", "https://org.example/a#",
    "https://org.example/../a", "https://org.example/a%2Fb", "https://org.example:0/a"])
    blocked(new Uint8Array([0xff]), {from}, "PROFILE_PIN");
  blocked(bytes, { unexpected: true }, "PROFILE_PIN");
  blocked(bytes, { sha256: pin.sha256.toUpperCase() }, "PROFILE_PIN");
  blocked(new Uint8Array([0xff]), {}, "PROFILE_DIGEST");
  for (const changes of [{name:"other"}, {version:2}, {revision:value.revision+1}, {revision:0}])
    assert.equal(parseProfile(bytes, {...pin,...changes}, now).status, "BLOCKED");
  assert.equal(parseProfile(bytes, {...pin,from:"/opt/example/policy.json"}, now).status, "READY");
  for (const time of [NaN, Infinity, value.expiresAt, Date.UTC(2020,0,1)])
    assert.equal(parseProfile(bytes, pin, time).status, "BLOCKED");
  assert.equal(parseProfile(bytes, pin, value.expiresAt - 1).status, "READY");
  for (const prefix of [[0xef,0xbb,0xbf],[0xff],[0xc0,0x80]])
    assert.equal(parse(value, Buffer.concat([Buffer.from(prefix),bytes])).status, "BLOCKED");
});

test("profile size uses the actual view before allocating or hashing a copy", () => {
  const value = profile("north");
  const {bytes,pin} = pinned(value,JSON.stringify(value).padEnd(65537));
  const oversized = new Uint8Array(bytes);
  Object.defineProperty(oversized,"byteLength",{value:1});
  assert.deepEqual(parseProfile(oversized,pin,now),{status:"BLOCKED",reasons:[{code:"PROFILE_SIZE"}]});
  const data = new Uint8Array(65540);
  data.set(bytes,2);
  const view = data.subarray(2,65538);
  const actualPin = {...pin,sha256:createHash("sha256").update(view).digest("hex")};
  Object.defineProperty(view,"byteLength",{value:65540});
  assert.equal(parseProfile(view,actualPin,now).status,"READY");
});

test("profile v1 has closed groups and literal settings", () => {
  for (const name of ["north","south"]) {
    const value = profile(name);
    const {writes, ...readOnly} = value;
    assert.equal(parse({...readOnly,conventions:{}}).status, "READY");
    for (const group of [[],["policy"],["policy","delivery"],["identity"],["conventions"],["writes"]]) {
      const field = (target) => group.reduce((row, key) => row[key],target);
      const extra = structuredClone(value);
      field(extra).script = "throw Error('private detail')";
      assert.deepEqual(parse(extra), {status:"BLOCKED", reasons:[{code:"PROFILE_INVALID"}]});
      if (group[0] === "conventions") continue;
      for (const key of Object.keys(field(value))) {
        if (group.length === 0 && key === "writes") continue;
        const missing = structuredClone(value);
        delete field(missing)[key];
        assert.equal(parse(missing).status, "BLOCKED", [...group,key].join("."));
      }
    }
    const cases = {
      version: [2], protocol: ["1", 2], revision: [-1, 0.1], name:[".", "..", "p/q"],
      expiresAt:[now, "tomorrow"], sourceId:["", "a\n"], serviceRevision:[""],
      registryOrigin:["https://user@org.example", "https://org.example/path", "http://org.example"],
      loginOrigin:["https://org.example/", "https://org.example?a", "https://org.example#"],
      ca:[value.clientCa, value.ca + value.clientCa, "not PEM"], clientCa:[value.ca, value.clientCa + "extra"],
      "identity.server":["https://host.example", "wrong.example"],
      "identity.authorizationUrl":["https://evil.example/oauth/authorize", "https://" + value.identity.server,
        value.identity.authorizationUrl + "?state=x", value.identity.authorizationUrl + "#"],
      "identity.redirectUri":["https://example.org/login", "http://localhost:3000/callback",
        "http://127.0.0.1/callback", "http://127.0.0.1:0/callback", value.identity.redirectUri + "?"],
      "identity.project":[0, "17", 2**53], "identity.scope":["admin"], "identity.clientId":[""],
      "identity.context":["() => process.exit()"], "identity.certificatePrefix":["/CN=bad"],
      "identity.maxLifetimeSeconds":[0,28801], "policy.project":["/root"],
      "policy.version":[2], "policy.revision":[0], "policy.registry":["shared"],
      "policy.settingsVersion":[5], "policy.exclusivity":["none"],
      "policy.projectHash":["bad"], "policy.policyHash":["b".repeat(63)],
      "policy.coreVersions":[[], ["*"], ["1.0.0", "1.0.0"]], "policy.delivery.strategy":["unknown"],
      "policy.delivery.dependency":["*","done","completed"], "policy.delivery.stageDependency":["unknown","done"],
      "policy.delivery.server":["https://host.example"], "policy.delivery.target":["../main"],
      "conventions.prefix":[".*", "^demo-", "import('module')"], "conventions.owner":["/./"],
      "writes.actions":[[], ["run"], ["begin","begin"]], "writes.ids":[[], ["other-id"], ["*"]],
    };
    for (const [path, invalid] of Object.entries(cases)) for (const input of invalid) {
      const bad = structuredClone(value);
      const parts = path.split(".");
      const key = parts.pop();
      parts.reduce((row,k) => row[k],bad)[key] = input;
      assert.equal(parse(bad).status, "BLOCKED", path + " " + input);
    }
    const json = JSON.stringify(value);
    assert.equal(parse(value, json.replace('"protocol":1', '"protocol":1.0000000000000001')).status, "BLOCKED");
  }
});

test("login bytes keep the CSR newline and numeric project", () => {
  for (const [name, vector] of Object.entries(vectors)) {
    const {value} = parse(profile(name));
    const expected = new TextEncoder().encode(vector.signed);
    assert.deepEqual(loginBytes(value, proof), expected);
    assert.notDeepEqual(loginBytes(value, {...proof, csr:proof.csr.trimEnd()}), expected);
  }
});

test("audience uses a string project and exact upper-case X.509 fingerprint", () => {
  for (const [name, vector] of Object.entries(vectors)) {
    const {value} = parse(profile(name));
    assert.equal(audience(value, identity), vector.audience);
    assert.equal(audience(value, relogin), vector.next);
    for (const workspace of [identity.workspace.toLowerCase(), identity.workspace.replaceAll(":","")])
      assert.throws(() => audience(value, {...identity, workspace}), /INVALID_IDENTITY/);
  }
});

// Второй набор ожиданий описывает именно передаваемые объекты, без импорта
// валидаторов P6. В частности, тип числа, лишнее поле и отсутствие поля различимы.
function compare(pair, valid, changed) {
  assert.notDeepEqual(valid,changed);
  assert.deepEqual(pair,{valid,changed});
}

test("pair comparison rejects missing or unrelated negative specimens", () => {
  const valid = {code:200,status:"READY"};
  const mismatched = {code:503,status:"READY"};
  for (const changed of [undefined, {code:503,status:"UNKNOWN"}])
    assert.throws(() => compare({valid,changed},valid,mismatched),assert.AssertionError);
});

const archiveHashes = {
  north:"32ee826ab6299ff5772f7049234e4bcfad96054177678b6fc9baa19c9b12a540",
  south:"d54d467e78c43021bf67c78db53f76bd4e97ae58ff505b7cf8d62273a3da46fb",
};
const receiptHash = "6f32860910ca0fb2a20c7fda143666b09dbf8db5238195c90a586fb542ff0cad";
const leaseId = "b544a7686d1186680a9d8f24ff542b00d8ae60da4dd2613a38f6292a8337cc37";
const fingerprint = data => createHash("sha256").update(data).digest("hex");

for (const name of ["north","south"]) {
  const {commands, plans, operation, reconciliation, http} = wireExamples(name);
  test(name + " | registered plan history follows prepare, activate, begin and finish", () => {
    assert.equal(commands.attach.receipt.valid.stamp.stateVersion,2);
    assert.deepEqual(plans.complete.valid.rows[0].history.map(row => row.type),["prepare"]);
    for (const [action,before,after] of [
      ["activate",2,3],["revise",3,4],["claim",3,3],["begin",3,4],["renew",3,3],["release",3,3],
      ["finish",4,5],["recover",5,5],["verify",5,5],["complete",5,6],
    ]) {
      assert.equal(commands[action].command.valid.expected.stateVersion,before,action);
      assert.equal(commands[action].receipt.valid.stamp.stateVersion,after,action);
    }
    const [active] = plans.active.valid.rows;
    assert.deepEqual(active.history.map(row => row.type),["prepare","activate","begin","finish"]);
    assert.deepEqual(active.stamp,commands.verify.command.valid.expected);
  });
  const {value} = parse(profile(name));
  const {project, store} = value.policy;
  const {sourceId,serviceRevision} = value;
  const id = name === "north" ? "group-demo" : "unit-demo";
  const key = {kind:"shared",project,store,id,sourceId,generation:1};
  const stamp = stateVersion => ({project,store,id,generation:1,policyRevision:2,revision:1,stateVersion,intent:fingerprint(id)});
  const recipient = {sourceId,audience:audience(value,identity)};
  const complete = {operationId:"12345678-0000-4000-8000-000000000011",digest:fingerprint("operation/complete")};
  const binding = {...complete,sourceId,action:"complete",audience:audience(value,relogin)};
  const verification = "12345678-0000-4000-8000-000000000010";
  const finishId = "12345678-0000-4000-8000-000000000008";
  const archiveHash = archiveHashes[name];
  const receipt = {id:"sha256:" + receiptHash,sha256:receiptHash};
  const closure = {status:"READY",...recipient,...complete,action:"complete",stamp:stamp(6),receipt,verification,archiveHash};

  test(name + " | command, approval, preview and receipt pairs", () => {
    const sha = "a".repeat(40);
    const unit = "T1";
    const lease = {unit,leaseGeneration:1,leaseId};
    const subjects = {
      attach:sha, activate:sha, revise:sha, claim:{unit}, begin:{...lease,branch:"work/" + id,head:sha,materials:"b".repeat(40)},
      renew:lease, release:lease, finish:{...lease,sha}, recover:{operationId:finishId}, verify:{mode:"final"}, complete:{verification},
    };
    const truncated = "a".repeat(39);
    const missing = {
      attach:truncated,activate:truncated,revise:truncated,claim:{},begin:{...lease,branch:"work/" + id,head:sha},
      renew:{unit,leaseId},release:{unit,leaseId},finish:lease,recover:{},verify:{},complete:{},
    };
    const priorVersions = {activate:2,revise:3,claim:3,begin:3,renew:3,release:3,finish:4,recover:5,verify:5,complete:5};
    const versions = {attach:2,activate:3,revise:4,claim:3,begin:4,renew:3,release:3,finish:5,recover:5,verify:5,complete:6};
    assert.deepEqual(Object.keys(commands).sort(), Object.keys(subjects).sort());
    const identifiers = new Set();
    for (const [action,subject] of Object.entries(subjects)) {
      const row = commands[action];
      const {operationId,digest} = row.approval.valid;
      assert.match(operationId,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      assert.equal(identifiers.has(operationId),false);
      identifiers.add(operationId);
      assert.equal(digest,fingerprint("operation/" + action));
      const expected = stamp(priorVersions[action]);
      const command = action === "attach" ? {action,subject,key:{kind:"shared",id}} : {action,key,subject,expected};
      compare(row.command,command,{...command,subject:missing[action]});
      const approved = {command,operationId,digest};
      if (["begin","finish","recover"].includes(action)) approved.confirmation = {operationId,digest,expected};
      if (action === "complete") approved.confirmation = {archiveHash};
      const extra = action === "attach" ? {operationId,digest} : {operationId,digest,expected};
      const wrongConfirmation = action === "complete" ? {archiveHash:fingerprint("bad")} :
        approved.confirmation ? {...extra,digest:fingerprint("bad")} : extra;
      compare(row.approval,approved,{...approved,confirmation:wrongConfirmation});
      const base = {status:"READY",...recipient};
      if (!["verify","complete"].includes(action)) base.reasons = [];
      const route = {status:"READY",reasons:[],key:command.key};
      if (action === "attach") Object.assign(route,{storage:"Shared registry",readers:"Project members",publication:"Review required"});
      const preview = {...base,route,approved};
      const response = {...base,action,operationId,digest,stamp:stamp(versions[action])};
      if (action === "revise") response.stamp = {...stamp(4),revision:2,intent:fingerprint(id + "-updated")};
      if (["claim","begin","renew","release"].includes(action)) {
        preview.terms = {userId:123,leaseSeconds:1800,renewAfterSeconds:600};
        response.canEdit = action === "begin";
        if (action !== "release") {
          const period = {renewAt:now + 600*1000,expiresAt:now + 1800*1000};
          response.lease = {...lease,...period};
          response.current = {...period,now,stamp:response.stamp};
        }
      }
      if (action === "finish" || action === "recover") {
        response.publication = {
          state:"pending",unit,operationId:finishId,author:123,sha,
          branch:"plans/" + id + "/progress",path:"openspec/changes/" + id + "/tasks.md",
          before:"- [ ] 1.1 T1 Example\n",after:"- [x] 1.1 T1 Example\n",
          beforeHash:"3d1b41f7b8bc48f4147ad0ad26601cf26c9ba36a25ddf43011f5955351a17b44",
          afterHash:"8e95a96ac10c73a2ec7347d33dfd1cb40dbeb0ead35cae68e2468803c037cb37",
        };
        if (action === "recover") Object.assign(response.publication,{state:"confirmed",publisher:123,head:"c".repeat(40)});
        else assert.equal(operationId,finishId);
      }
      if (action === "verify") assert.equal(operationId,verification);
      if (action === "complete") {
        preview.archive = row.preview.valid.archive;
        assert.equal(fingerprint(JSON.stringify(preview.archive)),archiveHash);
        assert.notEqual(fingerprint(JSON.stringify(row.preview.changed.archive)),archiveHash);
      }
      const wrongPreview = {...preview,route:{...route,key:{...route.key,id:"wrong"}}};
      if (preview.terms) Object.assign(wrongPreview,{route,terms:{userId:123,leaseSeconds:600,renewAfterSeconds:600}});
      if (action === "complete") Object.assign(wrongPreview,{route,archive:{...preview.archive,
        changes:preview.archive.changes.filter(change => change.path !== "openspec/specs/demo/spec.md")}});
      compare(row.preview,preview,wrongPreview);

      const changes = {
        attach:() => ({stamp:{...stamp(2),generation:0}}),
        activate:() => ({stamp:{...stamp(3),policyRevision:3}}),
        revise:() => ({stamp:{...response.stamp,id:"wrong"}}),
        claim:() => ({current:{...response.current,now:now + 1800*1000}}),
        begin:() => ({stamp:stamp(3)}),
        renew:() => ({lease:{...response.lease,leaseGeneration:2}}),
        release:() => ({lease:{...lease,renewAt:now + 600*1000,expiresAt:now + 1800*1000}}),
        finish:() => ({publication:{...response.publication,author:456}}),
        recover:() => ({publication:{...response.publication,operationId}}),
        verify:() => ({stamp:stamp(6)}),
        complete:() => ({receipt:{...receipt,id:"sha256:" + fingerprint("changed")}}),
      };
      const correct = action === "complete" ? closure : response;
      compare(row.receipt,correct,{...correct,...changes[action]()});
    }
  });

  test(name + " | HTTP status, complete draft and passive reading after login", () => {
    compare(http[0],{code:200,status:"READY"},{code:503,status:"READY"});
    compare(http[1],{code:403,status:"BLOCKED"},{code:200,status:"BLOCKED"});
    compare(http[2],{code:503,status:"UNKNOWN"},{code:403,status:"UNKNOWN"});
    assert.equal(plans.path,"/v1/plans");
    const prepare = {type:"prepare",subject:id,actor:"123"};
    const draft = {key,state:"draft",archived:false,leases:[],history:[prepare],nextAction:"history"};
    const list = {status:"READY",reasons:[],...recipient,complete:true,serviceRevision,operationReadVersion:2,
      rows:[{...draft,stamp:stamp(2)}]};
    compare(plans.complete,list,{...list,complete:false});
    compare(plans.draft,list,{...list,rows:[draft]});
    compare(plans.revision,list,{...list,serviceRevision:"older"});
    compare(plans.version,list,{...list,operationReadVersion:1});
    const active = {...draft,state:"active",history:[prepare,{...prepare,type:"activate"},
      {...prepare,type:"begin"},{...prepare,type:"finish"}]};
    compare(plans.active,{...list,rows:[{...active,stamp:stamp(5)}]},{...list,rows:[{...active,stamp:stamp(4)}]});
    assert.equal(operation.path,"/v2/operations/" + complete.operationId);
    compare(operation.full,closure,{...closure,audience:binding.audience});
    const summary = {...binding,status:"READY",visibility:"summary"};
    compare(operation.summary,summary,{...summary,receipt});
    const pending = {...binding,status:"UNKNOWN",reasons:[{code:"OPERATION_PENDING"}]};
    compare(operation.pending,pending,{...pending,status:"READY"});
    assert.deepEqual(operation.summaryResult,{status:"UNKNOWN",partial:true,blocked:true});
  });

  test(name + " | relogin binds summary to a new certificate and session of the same user", () => {
    assert.equal(relogin.userId,identity.userId);
    assert.notEqual(relogin.session,identity.session);
    assert.notEqual(relogin.workspace,identity.workspace);
    const stale = audience(value,{...relogin,workspace:identity.workspace});
    assert.equal(stale,vectors[name].oldWorkspace);
    assert.notEqual(stale,binding.audience);
    const summary = {...binding,status:"READY",visibility:"summary"};
    compare(operation.relogin,summary,{...summary,audience:stale});
  });

  test(name + " | separate S-08 decisions and verification of the same publication", () => {
    const expected = stamp(5);
    const intent = {...binding,owner:123,key,expected};
    const confirmed = {...intent,decision:"confirmed",evidence:receiptHash};
    compare(reconciliation.confirmed,confirmed,{...confirmed,owner:456});
    const absent = {...intent,decision:"noEffect",inactive:true,revoked:true,
      evidence:"9a45c8e946fabd72d1f098eafb1c17b5f97832ae902546f2b437b69672765ae9"};
    compare(reconciliation.noEffect,absent,{...absent,revoked:false});
    const published = {...intent,decision:"verificationRequired",phase:"published",
      target:"d".repeat(40),evidence:"28ae4c7034be6cba49233e6e694543864416a2e45552c4c235049f45e4f9e9ec"};
    compare(reconciliation.verificationRequired,published,{...published,phase:"pending"});
    const verify = {action:"verify",key,expected,subject:{mode:"final",publication:complete}};
    compare(reconciliation.verify,verify,{...verify,subject:{mode:"final",publication:{...complete,digest:fingerprint("other")}}});
  });
}
