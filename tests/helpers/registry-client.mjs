import { createHash } from "node:crypto";

export const now = Date.UTC(2028, 0, 1);
export const hash = data => createHash("sha256").update(data).digest("hex");

// Одноразовые синтетические УЦ. Для разбора профиля нужны только открытые сертификаты.
const certificates = [
  `-----BEGIN CERTIFICATE-----
MIIBgzCCASmgAwIBAgIUIm2A36Tl/ARydYIW/sa90bF5V1EwCgYIKoZIzj0EAwIw
FzEVMBMGA1UEAwwMbm9ydGgtc2VydmVyMB4XDTI2MTIyODEyMTE0MVoXDTM2MTIy
NTEyMTE0MVowFzEVMBMGA1UEAwwMbm9ydGgtc2VydmVyMFkwEwYHKoZIzj0CAQYI
KoZIzj0DAQcDQgAErXbNh9l/tA/UZRZGqBiEYImxYb3B41xawWKkS+i2sC/QWLR7
OOd40inp0jAmHWRyE/jTIi/pnFMA+GNMXhZQUaNTMFEwHQYDVR0OBBYEFA9DTlrn
J6qy/aY6nlsAk/nOJI1eMB8GA1UdIwQYMBaAFA9DTlrnJ6qy/aY6nlsAk/nOJI1e
MA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDSAAwRQIhAMRAg4sjnbwuLvuo
7GqH02bUxSXJZWeu2HWvVntBRNJvAiAQERbd5Yw6RkvmStvqj15Zk7/likFjssZj
g3haBlRmxQ==
-----END CERTIFICATE-----
`,
  `-----BEGIN CERTIFICATE-----
MIIBgzCCASmgAwIBAgIUabHrz7Arw9l37Q/wSgW0ga6b7OYwCgYIKoZIzj0EAwIw
FzEVMBMGA1UEAwwMbm9ydGgtY2xpZW50MB4XDTI2MTIyODEyMTE0MVoXDTM2MTIy
NTEyMTE0MVowFzEVMBMGA1UEAwwMbm9ydGgtY2xpZW50MFkwEwYHKoZIzj0CAQYI
KoZIzj0DAQcDQgAEIP5mz+4+JvXYAEolrll4y6GBGWx3HjEPY0Lx7s+rulpiKHx8
KiHDlk3gaDhd9enc3LRUrtisnN4LR29HNfXwLKNTMFEwHQYDVR0OBBYEFPKlpHop
7uA5+Yh12h7JiLzUyhAOMB8GA1UdIwQYMBaAFPKlpHop7uA5+Yh12h7JiLzUyhAO
MA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDSAAwRQIgZQrmV2PWMkCL8Bfm
wwbz771NHypPdg4EYu8qQOIcn6kCIQCnU/AKh6A7lz4Qi09o4oDbCQ4efbMLSxL6
7T7peG5Q5g==
-----END CERTIFICATE-----
`,
  `-----BEGIN CERTIFICATE-----
MIIBgzCCASmgAwIBAgIUWPliG5sdV1KC2AGr7LEb0X36fYkwCgYIKoZIzj0EAwIw
FzEVMBMGA1UEAwwMc291dGgtc2VydmVyMB4XDTI2MTIyODEyMTE0MVoXDTM2MTIy
NTEyMTE0MVowFzEVMBMGA1UEAwwMc291dGgtc2VydmVyMFkwEwYHKoZIzj0CAQYI
KoZIzj0DAQcDQgAEzPqSmVdMsTaDBce/9QgYCQ9n+Fs4mX7C1RddI6F7LGsLLnzV
R+Z0phO7UxL9m7NtGEKjHrehJUXI2tix7VznF6NTMFEwHQYDVR0OBBYEFALccDzB
4UXg9x80H2RDCYO9dToBMB8GA1UdIwQYMBaAFALccDzB4UXg9x80H2RDCYO9dToB
MA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDSAAwRQIgd6eds4q8MF5VVILL
8yjNwxqb2sIa9Srt2SR/JyGZ4JsCIQDzHDxSv2Dsi1374tbGiqW6myEbrHbfyKOt
SBExxKPLWQ==
-----END CERTIFICATE-----
`,
  `-----BEGIN CERTIFICATE-----
MIIBgzCCASmgAwIBAgIUD1iFQnkataoaulawXRbOuXTrFE0wCgYIKoZIzj0EAwIw
FzEVMBMGA1UEAwwMc291dGgtY2xpZW50MB4XDTI2MTIyODEyMTE0MVoXDTM2MTIy
NTEyMTE0MVowFzEVMBMGA1UEAwwMc291dGgtY2xpZW50MFkwEwYHKoZIzj0CAQYI
KoZIzj0DAQcDQgAE8zdkw/l5PTVxyiL/wEmzWK5R9t6vqT5VK5gOiWP+OE7uCnds
dxMRRVcvmPfCIf7MGrq7xWUPjaJ8ieDk30LnGKNTMFEwHQYDVR0OBBYEFEuo+GZY
kZJQXrzKzlMrcY8mg8fgMB8GA1UdIwQYMBaAFEuo+GZYkZJQXrzKzlMrcY8mg8fg
MA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDSAAwRQIhALggynWkJalPhDv9
Krv0P9Lf0DbKelGEuYWB0ukb1V7HAiAZzp1A+/LKjxZ7rz8UOAo5horUn/V0OMmy
xsfo9IuRWQ==
-----END CERTIFICATE-----
`,
];

export const actions = ["attach", "activate", "revise", "claim", "begin", "renew", "release",
  "finish", "recover", "verify", "complete"];

export function profile(name) {
  const north = name === "north";
  const server = `git.${name}.example`;
  const prefix = north ? "group-" : "unit-";
  return {
    version: 1, name, revision: north ? 4 : 11, protocol: 1, expiresAt: now + 86400000,
    sourceId: `${name}-shared`, serviceRevision: hash(name + "-service"),
    policy: {
      version: 1, revision: 3, project: name + "-project", store: north ? "primary" : "secondary",
      settingsVersion: 4, coreVersions: ["1.0.0-beta.2"], registry: "local", exclusivity: "task",
      projectHash: hash(name + "-settings"), policyHash: hash(name + "-policy"),
      delivery: { strategy: "stage", dependency: "delivered", stageDependency: "delivered",
        target: north ? "trunk" : "integration", server },
    },
    loginOrigin: `https://login.${name}.example`, registryOrigin: `https://plans.${name}.example:8443`,
    ca: certificates[north ? 0 : 2], clientCa: certificates[north ? 1 : 3],
    identity: {
      server, project: north ? 17 : 317, authorizationUrl: `https://${server}/oauth/authorize`,
      redirectUri: `http://127.0.0.1:${north ? 4041 : 4042}/callback`,
      clientId: name + "-app", scope: "read_user", context: name + "-login-v1",
      certificatePrefix: name + "-reader-", maxLifetimeSeconds: 28800,
    },
    conventions: { prefix, owner: north ? "decimal" : "text" },
    writes: { ids: [prefix + "demo"], actions: [...actions] },
  };
}

export function pinned(value, raw = JSON.stringify(value)) {
  const bytes = Buffer.from(raw);
  const {name, version, revision} = value;
  const pin = { name, version, revision, from: `https://config.${name}.example/profile.json`, sha256: hash(bytes) };
  return { bytes, pin };
}

export const proof = {
  state: "one-state", code: "one-code", verifier: "v".repeat(43),
  csr: "-----BEGIN CERTIFICATE REQUEST-----\nZGVtbw==\n-----END CERTIFICATE REQUEST-----\n",
};
export const identity = {
  userId: 123, workspace: Array(16).fill("AB:CD").join(":"),
  session: "42600000-0000-4000-8000-000000000001",
};
export const relogin = {
  userId: identity.userId, workspace: Array(16).fill("EF:90").join(":"),
  session: "42600000-0000-4000-8000-000000000002",
};

// Литералы рассчитаны независимо в Python (hashlib, json.dumps с separators=(',',':')).
export const vectors = {
  north: {
    signed: '["north-login-v1","git.north.example",17,"one-state","57a34d4099cbe3ec6f9ae3c2a702ef821f041ce757674861855b3ca878675c33","3e0f70b4b28ba039941f61589199a3c299a80c7f4ea05381fc38cf136b13ce66","ef0fd8345f4349f21d3dffe94634aaeb8ebf90fafedbea3d340975e891a085d3"]',
    audience: "06b1e38eda5c4e6a2388565164a4cdaaf6ee4a701050f2e4e589a2e9ed592669",
    next: "a66ea7c6775a7ace66a53ea7e1aaba8c07b29e250c7f9bcc0eff7df0eab7b3d8",
    oldWorkspace: "311e454ed48fe0af5758c6babacae4fc0f36a727ee9f0a3bfe7f790edf8e9db9",
  },
  south: {
    signed: '["south-login-v1","git.south.example",317,"one-state","57a34d4099cbe3ec6f9ae3c2a702ef821f041ce757674861855b3ca878675c33","3e0f70b4b28ba039941f61589199a3c299a80c7f4ea05381fc38cf136b13ce66","ef0fd8345f4349f21d3dffe94634aaeb8ebf90fafedbea3d340975e891a085d3"]',
    audience: "31201dae84d1d81f5fcf25089f2c61981feac10b36b07ab6b2715919552e3b1c",
    next: "750a8994ffa50aa0ffca579cc907c36a1b61d45ca6bcd5b8c077448d51df08cd",
    oldWorkspace: "ed9f1b7b5eb9820f4780cb847f4fbf8a17a6994f0959dc856ac8c3d8573e8aca",
  }
};

// Каждый пример — отдельный снимок, не последовательность изменений одного плана.
// Digest операции задаёт служба. Хеши содержимого считаются по точным байтам.
const pair = (valid, changes) => ({ valid, changed: { ...valid, ...changes } });
const sha = "a".repeat(40);
const before = "- [ ] 1.1 T1 Example\n";
const after = "- [x] 1.1 T1 Example\n";
const reference = action => ({
  operationId: "12345678-0000-4000-8000-" + (actions.indexOf(action)+1).toString().padStart(12,"0"),
  digest: hash("operation/" + action),
});

function archiveFor(id) {
  const path = "openspec/changes/archive/2028-01-01-" + id;
  const changes = [];
  for (const [file, text] of [
    ["tasks.md",after], ["proposal.md","# Example\n"], ["stages.yaml","version: 1\n"],
    ["specs/demo/spec.md","## ADDED Requirements\n"],
  ]) {
    const content = Buffer.from(text).toString("base64");
    changes.push({ path:"openspec/changes/" + id + "/" + file, before:hash(text), after:null, content:null });
    changes.push({ path:path + "/" + file, before:null, after:hash(text), content });
  }
  changes.push({ path:"openspec/specs/demo/spec.md", before:null, after:hash("# Demo\n"), content:"IyBEZW1vCg==" });
  return {base:sha, path, changes};
}

export function wireExamples(name) {
  const {sourceId, policy:{project,store}, writes:{ids:[id]}, serviceRevision} = profile(name);
  const {audience, next, oldWorkspace} = vectors[name];
  const key = {kind:"shared", project, store, id, generation:1, sourceId};
  // Версия 1 существует только до фиксации prepare. В этом сценарии
  // recover публикует уже сохранённый finish, verify не меняет версию.
  const prepared = {project, store, id, generation:1, revision:1, policyRevision:2, intent:hash(id), stateVersion:2};
  const activated = {...prepared,stateVersion:3};
  const started = {...activated,stateVersion:4};
  const finished = {...started,stateVersion:5};
  const completed = {...finished,stateVersion:6};
  const initial = {
    activate:prepared, revise:activated, claim:activated, begin:activated, renew:activated, release:activated,
    finish:started, recover:finished, verify:finished, complete:finished,
  };
  const fence = {unit:"T1",leaseId:hash("lease"),leaseGeneration:1};
  const period = {renewAt:now+600000,expiresAt:now+1800000};
  const terms = {userId:identity.userId, leaseSeconds:1800, renewAfterSeconds:600};
  const archive = archiveFor(id);
  const archiveHash = hash(JSON.stringify(archive));
  const publication = {
    state:"pending", unit:fence.unit, operationId:reference("finish").operationId, author:identity.userId, sha,
    branch:"plans/" + id + "/progress", path:"openspec/changes/" + id + "/tasks.md",
    before, after, beforeHash:hash(before), afterHash:hash(after),
  };
  const subjects = {
    attach:sha, activate:sha, revise:sha, claim:{unit:fence.unit},
    begin:{...fence,branch:"work/" + id,head:sha,materials:"b".repeat(40)}, renew:fence, release:fence,
    finish:{...fence,sha}, recover:{operationId:publication.operationId},
    verify:{mode:"final"}, complete:{verification:reference("verify").operationId},
  };
  const responses = {
    // Для attach, activate и revise в V1 сверяется проекция полей.
    // Действующая служба возвращает дополнительные поля вне протокола C6.
    attach:{stamp:prepared}, activate:{stamp:activated},
    revise:{stamp:{...activated,stateVersion:4,revision:2,intent:hash(id + "-updated")}},
    finish:{stamp:finished, publication},
    recover:{stamp:finished, publication:{...publication,state:"confirmed",publisher:123,head:"c".repeat(40)}},
    verify:{stamp:finished},
    complete:{stamp:completed,archiveHash,verification:subjects.complete.verification,
      receipt:{id:"sha256:" + hash("receipt"),sha256:hash("receipt")}},
  };
  for (const action of ["claim","begin","renew","release"]) {
    const stamp = action === "begin" ? started : activated;
    responses[action] = {stamp, canEdit:action === "begin", ...(action !== "release" && {
      lease:{...fence,...period}, current:{stamp,now,...period},
    })};
  }
  const invalid = {
    attach:{stamp:{...prepared,generation:0}}, activate:{stamp:{...activated,policyRevision:3}},
    revise:{stamp:{...responses.revise.stamp,id:"wrong"}}, claim:{current:{...responses.claim.current,now:period.expiresAt}},
    begin:{stamp:activated}, renew:{lease:{...responses.renew.lease,leaseGeneration:2}},
    release:{lease:responses.claim.lease}, finish:{publication:{...publication,author:456}},
    recover:{publication:{...responses.recover.publication,operationId:reference("recover").operationId}},
    verify:{stamp:completed}, complete:{receipt:{...responses.complete.receipt,id:"sha256:" + hash("changed")}},
  };
  const commands = {};
  for (const action of actions) {
    const ref = reference(action);
    const expected = initial[action];
    const route = {status:"READY",reasons:[],key};
    if (action === "attach") Object.assign(route, {key:{kind:"shared",id},
      storage:"Shared registry", readers:"Project members", publication:"Review required"});
    const command = {action,key:route.key,subject:subjects[action],...(action !== "attach" && {expected})};
    const confirmation = ["begin","finish","recover"].includes(action) ? {...ref,expected} :
      action === "complete" ? {archiveHash} : undefined;
    const approved = {command,...ref,...(confirmation && {confirmation})};
    const base = {status:"READY",sourceId,audience,...(!["verify","complete"].includes(action) && {reasons:[]})};
    const preview = {...base,route,approved,...(["claim","renew","release","begin"].includes(action) && {terms}),
      ...(action === "complete" && {archive})};
    const receipt = {...base,action,...ref,...responses[action]};
    const badSubject = typeof command.subject === "string" ? sha.slice(1) : {...command.subject};
    if (typeof badSubject === "object") delete badSubject[Object.keys(badSubject).at(-1)];
    commands[action] = {
      command:pair(command,{subject:badSubject}),
      approval:pair(approved,{confirmation:action === "complete" ? {archiveHash:hash("bad")} :
        confirmation ? {...confirmation,digest:hash("bad")} : {...ref,...(expected && {expected})}}),
      preview:pair(preview,preview.terms ? {terms:{...terms,leaseSeconds:600}} :
        action === "complete" ? {archive:{...archive,changes:archive.changes.slice(0,-1)}} :
        {route:{...route,key:{...route.key,id:"wrong"}}}),
      receipt:pair(receipt,invalid[action]),
    };
  }
  const history = ["prepare","activate","begin","finish"].map(type => ({type,subject:id,actor:String(identity.userId)}));
  const draft = {key,stamp:prepared,state:"draft",archived:false,leases:[],history:history.slice(0,1),nextAction:"history"};
  const active = {...draft,stamp:finished,state:"active",history};
  const plans = {status:"READY",reasons:[],sourceId,audience,complete:true,serviceRevision,
    operationReadVersion:2,rows:[draft]};
  const {stamp,...withoutStamp} = draft;
  const ref = reference("complete");
  const owner = identity.userId;
  const binding = {sourceId, audience:next, action:"complete", ...ref};
  const decision = {...binding,owner,key,expected:finished};
  const full = commands.complete.receipt.valid;
  const summary = {...binding,visibility:"summary",status:"READY"};
  const pending = {...binding,status:"UNKNOWN",reasons:[{code:"OPERATION_PENDING"}]};
  const confirmed = {...decision,decision:"confirmed",evidence:full.receipt.sha256};
  const noEffect = {...decision,decision:"noEffect",revoked:true,inactive:true,evidence:hash("absence-proof")};
  const verificationRequired = {...decision,decision:"verificationRequired",phase:"published",
    target:"d".repeat(40),evidence:hash("publication-proof")};
  return structuredClone({
    commands,
    http:[pair({code:200,status:"READY"},{code:503}),pair({code:403,status:"BLOCKED"},{code:200}),
      pair({code:503,status:"UNKNOWN"},{code:403})],
    plans:{path:"/v1/plans",complete:pair(plans,{complete:false}),draft:pair(plans,{rows:[withoutStamp]}),
      active:pair({...plans,rows:[active]},{rows:[{...active,stamp:started}]}),
      revision:pair(plans,{serviceRevision:"older"}),version:pair(plans,{operationReadVersion:1})},
    operation:{path:"/v2/operations/" + ref.operationId,full:pair(full,{audience:next}),
      summary:pair(summary,{receipt:full.receipt}),pending:pair(pending,{status:"READY"}),
      relogin:pair(summary,{audience:oldWorkspace}),
      summaryResult:{status:"UNKNOWN",partial:true,blocked:true}},
    reconciliation:{
      confirmed:pair(confirmed,{owner:456}),noEffect:pair(noEffect,{revoked:false}),
      verificationRequired:pair(verificationRequired,{phase:"pending"}),
      verify:pair({...commands.verify.command.valid,subject:{mode:"final",publication:ref}},
        {subject:{mode:"final",publication:{...ref,digest:hash("other")}}}),
    },
  });
}
