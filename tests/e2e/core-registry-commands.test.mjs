import assert from "node:assert/strict";
import test from "node:test";
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import {syncBuiltinESMExports} from "node:module";
import {join} from "node:path";
import {tmpdir} from "node:os";
import { installedModule } from "../helpers/openspec.mjs";
import { actions, hash, identity, profile, vectors, wireExamples } from "../helpers/registry-client.mjs";

const {validateCommand,validateApproval} = await installedModule("application/core-registry-commands");
const {validatePreview,validateReceipt} = await installedModule("application/core-registry-receipts");

function malformed(value,check,path = "") {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  check({...value,url:"https://untrusted.invalid/"},path+"url");
  for (const [field,item] of Object.entries(value)) {
    const copy = {...value};
    delete copy[field];
    check(copy,path+field);
    malformed(item,(bad,key) => check({...value,[field]:bad},key),path+field+".");
  }
}

for (const name of ["north","south"]) {
  const policy = profile(name);
  const {commands,reconciliation} = wireExamples(name);
  for (const action of actions) {
    const row = commands[action];
    const command = row.command.valid;
    const approved = row.approval.valid;
    test(name+" | action matrix | "+action,() => {
      const valid = validateCommand(command,policy);
      assert.equal(valid.status,"READY");
      assert.deepEqual(valid.value,command);
      assert.notEqual(valid.value.key,command.key);
      const reject = (bad,path) => assert.equal(validateCommand(bad,policy).status,"BLOCKED",path);
      reject(row.command.changed,"subject");
      malformed(command,reject);
      if (action === "attach") {
        reject({...command,expected:undefined});
        reject({...command,key:{...command.key,sourceId:policy.sourceId}});
      } else {
        for (const field of ["project","store","sourceId","id","generation","kind"])
          reject({...command,key:{...command.key,[field]:field === "generation" ? 2 : "other"}},field);
        for (const field of Object.keys(command.expected))
          reject({...command,expected:{...command.expected,[field]:["revision","policyRevision","stateVersion"].includes(field) ? 0 : "x"}},field);
      }
    });

    test(name+" | approval | "+action,() => {
      const valid = validateApproval(approved,structuredClone(approved),policy);
      assert.equal(valid.status,"READY");
      assert.deepEqual(valid.value,approved);
      const reject = (bad,path) => assert.equal(validateApproval(bad,approved,policy).status,"BLOCKED",path);
      reject(row.approval.changed,"confirmation");
      malformed(approved,reject);
      reject({...approved,digest:hash("different")});
      reject({...approved,digest:"bad"});
      reject({...approved,operationId:"bad"});
      reject({...approved,command:{...command,subject:action === "attach" ? "b".repeat(40) : {}}});
      if (approved.confirmation?.expected) {
        const {confirmation} = approved;
        reject({...approved,confirmation:{...confirmation,expected:{...confirmation.expected,revision:7}}});
      }
    });
  }

  test(name+" | only an allowed shared action and a closed subject grammar",() => {
    const check = (action,changes,settings = policy) => {
      const command = commands[action].command.valid;
      const result = validateCommand({...command,subject:{...command.subject,...changes}},settings);
      assert.equal(result.status,"BLOCKED",action+" "+JSON.stringify(changes));
    };
    check("claim",{unit:" "});
    check("claim",{leaseId:hash("lease")});
    check("renew",{leaseGeneration:"1"});
    check("release",{leaseId:"a"});
    check("begin",{branch:"../elsewhere"});
    check("begin",{head:hash("tree")});
    check("finish",{sha:1});
    check("recover",{operationId:"not-an-id"});
    check("complete",{verification:"not-an-id"});
    check("verify",{mode:"partial"});
    check("verify",{publication:{operationId:commands.complete.approval.valid.operationId}});
    assert.equal(validateCommand(reconciliation.verify.valid,policy).status,"READY");
    for (const writes of [undefined,{...policy.writes,ids:[]},{...policy.writes,actions:["begin"]}])
      check("claim",{},{...policy,writes});
    check("claim",{},{...policy,conventions:{prefix:"other-"}});
    const {command} = commands.claim.approval.valid;
    assert.equal(validateCommand({...command,action:"execute"},policy).status,"BLOCKED");
    let calls = 0;
    const getter = {...command,get subject() { calls++; return command.subject; }};
    assert.equal(validateCommand(getter,policy).status,"BLOCKED");
    assert.equal(calls,0);
    assert.equal(validateCommand(Object.create(command),policy).status,"BLOCKED");
    assert.equal(validateCommand({...command,[Symbol()]:true},policy).status,"BLOCKED");
    assert.equal(validateCommand(null,policy).status,"BLOCKED");
  });
}

function context(name) {
  const {finish} = wireExamples(name).commands;
  const settings = profile(name);
  const {operationId,command:{key,expected,subject:{unit,sha}}} = finish.approval.valid;
  return {
    profile:settings,
    pair:{...identity,audience:vectors[name].audience,sourceId:settings.sourceId},
    binding:{registryOrigin:settings.registryOrigin,sourceId:settings.sourceId,project:settings.policy.project,
      store:settings.policy.store,userId:identity.userId,audience:vectors[name].audience},
    lastGeneration:0,
    attachNotice:{storage:"Shared registry",readers:"Project members",publication:"Review required"},
    originalFinish:{operationId,key,expected,unit,sha,author:identity.userId,publication:finish.receipt.valid.publication},
  };
}

for (const name of ["north","south"]) {
  const session = context(name);
  const {commands} = wireExamples(name);
  test(name+" | attach compares every notice with independently trusted terms",() => {
    const {command,preview} = commands.attach;
    const check = (reply,attachNotice) => validatePreview(reply,command.valid,{...session,attachNotice}).status;
    const {attachNotice} = session;
    assert.equal(check(preview.valid,undefined),"UNKNOWN");
    assert.equal(check(preview.valid,{...attachNotice,extra:"unexpected"}),"UNKNOWN");
    for (const field of ["storage","readers","publication"]) {
      const missing = {...attachNotice};
      delete missing[field];
      assert.equal(check(preview.valid,missing),"UNKNOWN",field);
      const changed = {...attachNotice,[field]:name+" policy"};
      const reply = {...preview.valid,route:{...preview.valid.route,...changed}};
      assert.equal(check(reply,attachNotice),"UNKNOWN",field);
      assert.equal(check(preview.valid,changed),"UNKNOWN",field);
      assert.equal(check(reply,changed),"READY",field);
    }
  });
  for (const action of actions) {
    const row = commands[action];
    const {valid:command} = row.command;
    const {valid:approved} = row.approval;
    const phases = {
      preview:(body,ctx) => validatePreview(body,command,ctx),
      receipt:(body,ctx) => validateReceipt(body,approved,ctx,1),
    };
    for (const [phase,validate] of Object.entries(phases)) {
      test(name+" | "+phase+" | "+action,() => {
        const {valid,changed} = row[phase];
        const good = validate(valid,session);
        assert.equal(good.status,"READY");
        if (phase === "preview") assert.deepEqual(good.value,approved);
        else {
          assert.equal(good.value.operationId,approved.operationId);
          assert.deepEqual(good.value.stamp,valid.stamp);
          assert.notEqual(good.value.canEdit,true);
        }
        const reject = (bad,path) => {
          const result = validate(bad,session);
          assert.equal(result.status,"UNKNOWN",path);
          assert.doesNotMatch(JSON.stringify(result),/untrusted/);
        };
        reject(changed,"P1 pair");
        malformed(valid,reject);
        reject({...valid,status:"BLOCKED"});
        reject({...valid,sourceId:"other"});
        reject({...valid,audience:vectors[name].next});
        for (const swap of [{session:"42600000-0000-4000-8000-000000000003"},{sourceId:"other"},
          {userId:345},{workspace:Array(32).fill("90").join(":")},{audience:vectors[name].next}])
          assert.equal(validate(valid,{...session,pair:{...session.pair,...swap}}).status,"UNKNOWN");
        if (phase === "preview") {
          reject({...valid,approved:row.approval.changed});
          reject({...valid,route:{...valid.route,key:{...valid.route.key,id:"unknown"}}});
          reject({...valid,approved:{...approved,command:row.command.changed}});
          if (valid.terms) reject({...valid,terms:{...valid.terms,userId:543}});
        } else {
          reject({...valid,digest:hash("other")});
          reject({...valid,operationId:identity.session});
          reject({...valid,action:"other"});
          reject({...valid,stamp:{...valid.stamp,stateVersion:valid.stamp.stateVersion+1}});
          reject({...valid,stamp:{...valid.stamp,id:"other"}});
          reject({...valid,stamp:{...valid.stamp,generation:5}});
          assert.equal(validateReceipt(valid,row.approval.changed,session,1).status,"UNKNOWN");
          assert.equal(validateReceipt(valid,undefined,session,1).status,"UNKNOWN");
        }
      });
    }
  }
}

const cases = wireExamples("north").commands;
const north = context("north");
const checked = (action,changes,ctx = north,elapsed = 0) => {
  const {receipt,approval} = cases[action];
  return validateReceipt({...receipt.valid,...changes},approval.valid,ctx,elapsed);
};

test("attach uses the last generation, activate and revise preserve the policy counter",() => {
  const {stamp} = cases.attach.receipt.valid;
  assert.equal(checked("attach",{},{...north,lastGeneration:undefined}).status,"UNKNOWN");
  assert.equal(checked("attach",{},{...north,lastGeneration:1}).status,"UNKNOWN");
  assert.equal(checked("attach",{stamp:{...stamp,generation:2}},{...north,lastGeneration:1}).status,"READY");
  for (const action of ["activate","revise"]) {
    const {stamp} = cases[action].receipt.valid;
    for (const changes of [{revision:3},{policyRevision:1},{project:"other"}])
      assert.equal(checked(action,{stamp:{...stamp,...changes}}).status,"UNKNOWN");
  }
});

test("activate advances the revision only for a changed intent, revise always advances it",() => {
  for (const [action,changed,revision] of [
    ["activate",false,1],["activate",true,2],["revise",false,2],["revise",true,2],
  ]) {
    const row = cases[action];
    const intent = changed ? hash("updated") : row.command.valid.expected.intent;
    const stamp = {...row.receipt.valid.stamp,intent,revision};
    assert.equal(checked(action,{stamp}).status,"READY",action+" changed="+changed);
    for (const wrong of [revision-1,revision+1])
      assert.equal(checked(action,{stamp:{...stamp,revision:wrong}}).status,"UNKNOWN");
    assert.equal(checked(action,{stamp:{...stamp,stateVersion:stamp.stateVersion+1}}).status,"UNKNOWN");
  }
});

test("lease periods, fence and elapsed time never grant editing through a receipt",() => {
  const {lease,current} = cases.begin.receipt.valid;
  for (const elapsed of [-1,NaN,Infinity,1800000,1800001])
    assert.equal(checked("begin",{},north,elapsed).status,"UNKNOWN");
  assert.equal(checked("begin",{},north,1799999.5).status,"READY");
  for (const change of [{leaseId:hash("other")},{leaseGeneration:2},{unit:"T2"},{renewAt:lease.renewAt-1}])
    assert.equal(checked("begin",{lease:{...lease,...change}}).status,"UNKNOWN");
  for (const change of [{now:current.now-1},{expiresAt:lease.expiresAt+1},{now:current.expiresAt},
    {stamp:{...current.stamp,revision:2}},{stamp:{...current.stamp,stateVersion:3}}])
    assert.equal(checked("begin",{current:{...current,...change}}).status,"UNKNOWN");
  for (const action of ["claim","renew","release"]) assert.equal(checked(action,{canEdit:true}).status,"UNKNOWN");
  assert.equal(checked("begin",{replayed:true}).status,"UNKNOWN");
  for (const action of ["claim","begin","renew","release"]) {
    const result = checked(action,{replayed:true,canEdit:false});
    assert.equal(result.status,"READY");
    assert.notEqual(result.value.canEdit,true);
  }
  const short = checked("begin",{current:{...current,now:current.expiresAt-1}},north,1);
  assert.equal(short.status,"UNKNOWN");
});

test("finish authenticates both snapshots and accepts only one task mark on the expected line",() => {
  const {publication} = cases.finish.receipt.valid;
  for (const change of [{sha:"b".repeat(40)},{beforeHash:hash("other")},{afterHash:hash("other")},
    {unit:"T2"},{operationId:identity.session},{branch:"other"},{path:"tasks.md"},{state:"delivered"}])
    assert.equal(checked("finish",{publication:{...publication,...change}}).status,"UNKNOWN");
  for (const [before,after] of [
    [publication.before,publication.after+"!"],
    [publication.before.repeat(2),publication.after.repeat(2)],
    ["- [ ] 1.1 T2 Example","- [x] 1.1 T2 Example"],
    ["- [ ]\n1.1 T1 Example","- [x]\n1.1 T1 Example"],
    ["[ ] 1.1 T1 Example","[x] 1.1 T1 Example"],
    [publication.before,publication.after.replace("[x]","[X]")],
  ]) assert.equal(checked("finish",{publication:{...publication,before,after,beforeHash:hash(before),afterHash:hash(after)}}).status,"UNKNOWN");
  assert.equal(checked("finish",{}).value.publication.state,"pending");
});

test("recover requires the original completion even if another coordinator publishes it",() => {
  const {publication} = cases.recover.receipt.valid;
  for (const change of [{author:4},{sha:"c".repeat(40)},{unit:"T2"},{publisher:0}])
    assert.equal(checked("recover",{publication:{...publication,...change}}).status,"UNKNOWN");
  const {originalFinish} = north;
  for (const wrong of [undefined,{...originalFinish,author:345},{...originalFinish,approved:cases.begin.approval.valid},
    {...originalFinish,publication:{...originalFinish.publication,beforeHash:hash("other")}}])
    assert.equal(checked("recover",{},{...north,originalFinish:wrong}).status,"UNKNOWN");
  const other = {...north,originalFinish:{...originalFinish,author:456,
    publication:{...originalFinish.publication,author:456}}};
  assert.equal(checked("recover",{publication:{...publication,author:456}},other).status,"READY");
});

test("complete requires a byte-preserving move and exact spec delta even with a recomputed archive hash",() => {
  const {preview,command} = cases.complete;
  const original = preview.valid;
  const invalid = archive => {
    const approved = {...original.approved,confirmation:{archiveHash:hash(JSON.stringify(archive))}};
    assert.equal(validatePreview({...original,archive,approved},command.valid,north).status,"UNKNOWN");
  };
  const {archive} = original;
  for (const omit of [0,1,6,7,8])
    invalid({...archive,changes:archive.changes.filter((_,index) => index !== omit)});
  invalid({...archive,changes:[...archive.changes,archive.changes[0]]});
  for (const [index,patch] of [[0,{before:hash("other")}],[1,{content:"AA=="}],
    [1,{path:archive.path+"/../tasks.md"}],[8,{path:"openspec/specs/other/spec.md"}]])
    invalid({...archive,changes:archive.changes.map((item,i) => i === index ? {...item,...patch} : item)});
  const reordered = {path:archive.path,base:archive.base,changes:archive.changes};
  assert.equal(validatePreview({...original,archive:reordered},command.valid,north).status,"UNKNOWN");
  for (const changes of [{verification:identity.session},{archiveHash:hash("other")},{receipt:{sha256:"x",id:"sha256:x"}}])
    assert.equal(checked("complete",changes).status,"UNKNOWN");
});

test("verify binds a published parent and no operation can be its own parent",() => {
  const {preview,receipt,command} = cases.verify;
  const publication = {operationId:cases.complete.approval.valid.operationId,digest:cases.complete.approval.valid.digest};
  const linked = {...command.valid,subject:{mode:"final",publication}};
  const approved = {...preview.valid.approved,command:linked};
  assert.equal(validatePreview({...preview.valid,approved},linked,north).status,"READY");
  assert.equal(validateReceipt({...receipt.valid,publication},approved,north,0).status,"READY");
  assert.equal(validateReceipt(receipt.valid,approved,north,0).status,"UNKNOWN");
  assert.equal(validatePreview({...preview.valid,approved:{...approved,operationId:publication.operationId}},linked,north).status,"UNKNOWN");
});

test("passive checks can verify a saved intent under a read-only profile without enabling another POST",() => {
  const readOnly = {...north,profile:{...north.profile,writes:undefined}};
  const row = cases.begin;
  assert.equal(validateApproval(row.approval.valid,row.approval.valid,readOnly.profile).status,"BLOCKED");
  const result = checked("begin",{replayed:true,canEdit:false},readOnly);
  assert.equal(result.status,"READY");
  assert.notEqual(result.value.canEdit,true);
  assert.equal(checked("recover",{},readOnly).status,"READY");
  const changed = {...readOnly,profile:{...readOnly.profile,policy:{...readOnly.profile.policy,store:"other"}}};
  assert.equal(checked("recover",{},changed).status,"UNKNOWN");
});

test("recover requires the same minimal evidence at preview and apply, without another user's lease",() => {
  const row = cases.recover;
  const {publication,...minimal} = north.originalFinish;
  const {key,expected} = minimal;
  const check = (originalFinish,status) => {
    const session = {...north,originalFinish};
    assert.equal(validatePreview(row.preview.valid,row.command.valid,session).status,status);
    assert.equal(checked("recover",{},session).status,status);
  };
  check(minimal,"READY");
  check(undefined,"UNKNOWN");
  malformed(minimal,bad => check(bad,"UNKNOWN"));
  for (const patch of [
    {approved:cases.finish.approval.valid},{leaseId:hash("lease")},{operationId:identity.session},
    {key:{...key,generation:3}},{key:{...key,sourceId:"another"}},{expected:{...expected,policyRevision:1}},
    {expected:{...expected,stateVersion:0}},{expected:{...expected,stateVersion:6}},
    {author:0},{sha:"bad"},{unit:""},{publication:{...publication,author:345}},
    {publication:{...publication,beforeHash:hash("other")}},
  ]) check({...minimal,...patch},"UNKNOWN");
  for (const patch of [{sha:"b".repeat(40)},{author:345},{unit:"T2"}])
    assert.equal(checked("recover",{},{...north,originalFinish:{...minimal,...patch}}).status,"UNKNOWN");
  const prior = row.receipt.valid.publication;
  check({...minimal,publication:prior},"READY");
  for (const patch of [{head:"d".repeat(40)},{publisher:789}])
    assert.equal(checked("recover",{publication:{...prior,...patch}},
      {...north,originalFinish:{...minimal,publication:prior}}).status,"UNKNOWN");
  const recovering = {...row.command.valid,expected};
  const approved = {...row.approval.valid,command:recovering,confirmation:{...row.approval.valid.confirmation,expected}};
  assert.equal(validateReceipt(row.receipt.valid,approved,north,0).status,"READY");
  assert.equal(validateReceipt({...row.receipt.valid,stamp:expected},approved,north,0).status,"UNKNOWN");
});

test("archive cannot contain both a file and its descendant even when both hashes and moves agree",() => {
  const row = cases.complete;
  const preview = row.preview.valid;
  const archive = structuredClone(preview.archive);
  for (const change of archive.changes.slice(0,2)) archive.changes.push({...change,path:change.path+"/child"});
  const approved = {...preview.approved,confirmation:{archiveHash:hash(JSON.stringify(archive))}};
  assert.equal(validatePreview({...preview,approved,archive},row.command.valid,north).status,"UNKNOWN");
});

test("the saved recipient and origin are mandatory even for attach and a valid new session",() => {
  for (const changes of [{binding:undefined},{profile:{...north.profile,registryOrigin:"https://other.invalid"}},
    {binding:{...north.binding,userId:987}},{binding:{...north.binding,audience:vectors.north.next}}])
    assert.equal(checked("attach",{},{...north,...changes}).status,"UNKNOWN");
});

const {checkCheckout} = await installedModule("application/core-registry-checkout");

function checkoutFixture(t,name="south") {
  const {commands}=wireExamples(name);
  const begin=commands.begin.command.valid, finish=commands.finish.command.valid;
  const dir=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),"registry git ")));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const root=join(dir,"root");
  const path="openspec/changes/"+begin.key.id;
  const file=path+"/tasks.md";
  fs.mkdirSync(join(root,path),{recursive:true});
  const git=(...args)=>execFileSync("git",args,{cwd:root,encoding:"utf8",
    env:{PATH:process.env.PATH,HOME:dir,GIT_CONFIG_NOSYSTEM:"1",GIT_ALLOW_PROTOCOL:""}}).trim();
  git("init","-q","-b",begin.subject.branch);
  fs.writeFileSync(join(root,file),"- [ ] T1\n");
  fs.writeFileSync(join(root,".gitignore"),"*.tmp\n");
  fs.writeFileSync(join(root,".gitattributes"),"*.md filter=check\n");
  git("add",".");
  git("-c","user.name=Test","-c","user.email=t@example.invalid","commit","-qm","Materials");
  begin.subject.head=finish.subject.sha=git("rev-parse","HEAD");
  begin.subject.materials=git("rev-parse","HEAD:"+path);
  return {dir,root,path,file,git,begin,finish};
}

test("checkout matches HEAD for finish and additionally branch and material tree for begin",t=>{
  const {dir,root,path,file,git,begin,finish}=checkoutFixture(t);
  for(const command of [begin,finish]) {
    assert.equal(checkCheckout(root,command).status,"READY");
    const wrong=structuredClone(command);
    wrong.subject[command===begin?"head":"sha"]="0".repeat(40);
    assert.notEqual(checkCheckout(root,wrong).status,"READY");
  }
  for(const change of [{branch:"other"},{materials:git("rev-parse","HEAD:"+file)}])
    assert.notEqual(checkCheckout(root,{...begin,subject:{...begin.subject,...change}}).status,"READY");
  fs.symlinkSync(root,join(dir,"link"));
  for(const invalid of [join(dir,"link"),join(root,path),dir])
    for(const command of [begin,finish]) assert.notEqual(checkCheckout(invalid,command).status,"READY");

  const peer=join(dir,"peer");
  git("worktree","add","--quiet","--detach",peer);
  assert.notEqual(checkCheckout(peer,begin).status,"READY");
  const original=checkCheckout(root,finish), linked=checkCheckout(peer,finish);
  assert.equal(linked.status,"READY");
  assert.match(original.value.sourceId,/^[a-f0-9]{64}$/);
  assert.equal(original.value.sourceId,linked.value.sourceId);
  assert.notEqual(original.value.root,linked.value.root);
  assert.notEqual(original.value.git,linked.value.git);
  assert.equal(linked.value.head,finish.subject.sha);
  fs.writeFileSync(join(root,".git/worktrees/peer/gitdir"),
    join(root,".git")+"\n");
  assert.notEqual(checkCheckout(peer,finish).status,"READY");
});

test("checkout rejects a dirty index, hidden paths, working edits and ignored materials",t=>{
  const {root,path,file,git,begin,finish}=checkoutFixture(t,"north");
  const task=join(root,file), index=join(root,".git/index");
  const original=fs.readFileSync(task);
  function verify(ready,hint) {
    const bytes=fs.readFileSync(index);
    for(const command of [begin,finish]) {
      const result=checkCheckout(root,command);
      assert.equal(result.status,ready?"READY":"BLOCKED",hint+" "+command.action);
      assert.deepEqual(fs.readFileSync(index),bytes);
    }
  }
  fs.writeFileSync(join(root,"build.tmp"),"ignored outside materials");
  verify(true,"clean");
  for(const flag of ["assume-unchanged","skip-worktree"]) {
    git("update-index","--"+flag,".gitignore");
    verify(false,flag);
    git("update-index","--no-"+flag,".gitignore");
  }
  for(const extra of ["untracked",path+"/notes.md",path+"/notes.tmp",path+"/.git"]) {
    fs.writeFileSync(join(root,extra),"extra");
    verify(false,extra);
    fs.rmSync(join(root,extra));
  }
  fs.writeFileSync(task,"- [x] T1\n");
  verify(false,"modified");
  git("add",file);
  fs.writeFileSync(task,original);
  verify(false,"only the index differs");
  git("restore","--staged",file);
  fs.rmSync(task);
  verify(false,"missing");
  fs.symlinkSync("../.gitignore",task);
  verify(false,"symlink");
});

test("begin binds a linked branch and an independent clone using local registry fingerprints",t=>{
  const {root,dir,git,begin}=checkoutFixture(t);
  fs.symlinkSync(".gitignore",join(root,"ignore-link"));
  git("add","ignore-link");
  git("-c","user.name=Test","-c","user.email=t@example.invalid","commit","-qm","Link outside materials");
  begin.subject.head=git("rev-parse","HEAD");
  const peer=join(dir,"peer"), clone=join(dir,"clone");
  git("worktree","add","--quiet","-b","work/peer",peer);
  execFileSync("git",["clone","--quiet","--no-hardlinks",root,clone],{cwd:dir,
    env:{PATH:process.env.PATH,HOME:dir,GIT_CONFIG_NOSYSTEM:"1",GIT_ALLOW_PROTOCOL:"file"}});
  function fingerprint(path) {
    const {dev,ino,birthtimeNs}=fs.lstatSync(path,{bigint:true});
    return hash(JSON.stringify([path,String(dev),String(ino),String(birthtimeNs)]));
  }
  const original=checkCheckout(root,begin);
  const copy=checkCheckout(clone,begin);
  const linked=checkCheckout(peer,{...begin,subject:{...begin.subject,branch:"work/peer"}});
  for(const result of [original,copy,linked]) assert.equal(result.status,"READY");
  assert.equal(original.value.sourceId,fingerprint(join(root,".git")));
  assert.equal(copy.value.sourceId,fingerprint(join(clone,".git")));
  assert.notEqual(copy.value.sourceId,original.value.sourceId);
  assert.deepEqual(linked.value,{sourceId:original.value.sourceId,root:fingerprint(peer),
    git:fingerprint(join(root,".git/worktrees/peer")),head:begin.subject.head});
});

test("checkout isolates Git and avoids hooks, filters, fsmonitor, replacement objects and index writes",t=>{
  const {root,dir,git,file,path,begin}=checkoutFixture(t);
  const marker=join(dir,"ran"), index=join(root,".git/index");
  const sideEffect='touch "' + marker + '"';
  const script="#!/bin/sh\n"+sideEffect+"\nexit 1\n";
  for(const name of ["git","post-index-change","monitor"]) fs.writeFileSync(join(dir,name),script,{mode:0o755});
  git("replace",git("rev-parse","HEAD^{tree}"),begin.subject.materials);
  assert.doesNotMatch(git("ls-tree","HEAD"),/openspec/);
  git("config","core.hooksPath",dir);
  git("config","core.fsmonitor",'"'+join(dir,"monitor")+'"');
  fs.writeFileSync(join(root,file),"- [ ] T1\n");
  const before=fs.readFileSync(index), last=fs.statSync(index,{bigint:true}).mtimeNs;
  const env=process.env;
  try {
    process.env={...env,PATH:dir+":"+env.PATH,GIT_DIR:dir,GIT_INDEX_FILE:marker,GIT_CONFIG_COUNT:"broken"};
    assert.equal(checkCheckout(root,begin).status,"READY");
  } finally {process.env=env;}
  const config=join(root,".git/config");
  fs.appendFileSync(config,'\n[filter "check"]\n  clean = '+sideEffect.replaceAll('"','\\"')+' && cat\n');
  fs.writeFileSync(join(root,file),"- [x] T1\n");
  assert.notEqual(checkCheckout(root,begin).status,"READY");
  assert.equal(fs.existsSync(marker),false);
  assert.deepEqual(fs.readFileSync(index),before);
  assert.equal(fs.statSync(index,{bigint:true}).mtimeNs,last);
  assert.deepEqual(fs.readdirSync(join(root,path)),["tasks.md"]);
  assert.equal(fs.readFileSync(join(root,file),"utf8"),"- [x] T1\n");
});

test("checkout refuses opaque Git settings and missing configuration without disclosing paths",t=>{
  const {root,dir,git,finish}=checkoutFixture(t);
  const config=join(root,".git/config");
  const original=fs.readFileSync(config);
  for(const [key,value] of [["include.path",join(dir,"secret")],["remote.origin.promisor","true"]]) {
    git("config",key,value);
    const result=checkCheckout(root,finish);
    assert.notEqual(result.status,"READY",key);
    assert.ok(!JSON.stringify(result).includes(dir));
    fs.writeFileSync(config,original);
  }
  fs.rmSync(config);
  assert.notEqual(checkCheckout(root,finish).status,"READY");
});

test("checkout rechecks index and branch after reading files",t=>{
  const {root,git,begin,finish,file}=checkoutFixture(t);
  const original=fs.readFileSync;
  git("branch","peer");
  function duringRead(command,change) {
    let changed=false;
    fs.readFileSync=(path,...args)=>{
      const bytes=original(path,...args);
      if(!changed && path===join(root,file)) {
        changed=true;
        change();
      }
      return bytes;
    };
    syncBuiltinESMExports();
    try {
      const result=checkCheckout(root,command);
      assert.ok(changed);
      assert.notEqual(result.status,"READY",command.action);
    } finally {
      fs.readFileSync=original;
      syncBuiltinESMExports();
    }
  }
  duringRead(finish,()=>git("update-index","--assume-unchanged",file));
  git("update-index","--no-assume-unchanged",file);
  duringRead(begin,()=>git("symbolic-ref","HEAD","refs/heads/peer"));
});

for(const change of ["ignored material","index flag","index replacement"]) {
  test("checkout catches late "+change+" during the final file check",t=>{
    const {root,git,begin,finish,file,path}=checkoutFixture(t);
    const original=fs.lstatSync;
    let checks=0;
    fs.lstatSync=(target,...args)=>{
      const info=original(target,...args);
      if(target===join(root,file) && ++checks===2) {
        if(change==="ignored material") fs.writeFileSync(join(root,path,"extra.tmp"),"late");
        else if(change==="index flag") git("update-index","--assume-unchanged",file);
        else {
          const index=join(root,".git/index");
          fs.copyFileSync(index,index+".copy");
          fs.renameSync(index+".copy",index);
        }
      }
      return info;
    };
    syncBuiltinESMExports();
    try {
      const result=checkCheckout(root,change==="ignored material"?begin:finish);
      assert.ok(checks>=2);
      assert.notEqual(result.status,"READY");
    } finally {
      fs.lstatSync=original;
      syncBuiltinESMExports();
    }
  });
}

test("checkout rejects skip-worktree even when sparse checkout masks the bit",t=>{
  const {root,git,begin,file}=checkoutFixture(t);
  git("update-index","--skip-worktree",file);
  git("config","core.sparseCheckout","true");
  assert.notEqual(checkCheckout(root,begin).status,"READY");
});

test("checkout refuses split index before Git can refresh its shared file",t=>{
  const {root,git,finish}=checkoutFixture(t);
  git("update-index","--split-index");
  const shared=join(root,git("rev-parse","--shared-index-path"));
  fs.utimesSync(shared,1,1);
  const old=fs.statSync(shared,{bigint:true}).mtimeNs;
  const result=checkCheckout(root,finish);
  assert.equal(fs.statSync(shared,{bigint:true}).mtimeNs,old);
  assert.notEqual(result.status,"READY");
});
