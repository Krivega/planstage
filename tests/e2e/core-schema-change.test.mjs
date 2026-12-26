import test from "node:test";
import assert from "node:assert/strict";
import {cpSync,readFileSync} from "node:fs";
import {join} from "node:path";
import {catalog,call,ready} from "../helpers/core-public.mjs";
import {temp} from "../helpers/packed.mjs";

test("Н04. Явный пересмотр смены схемы сверяет источник, версию, привязки и подтверждение точной редакции",async t=>{
  const {request,id,unit,path,put,root,open}=await catalog(t);
  const api=open();
  const draft=await call(api,request);
  const activate={id,action:"activate",expected:draft.stamp};
  const {stamp:expected}=await call(api,activate);
  const schema="openspec/schemas/team",file=schema+"/schema.yaml";
  cpSync(join(temp,"node_modules/@fission-ai/openspec/schemas/spec-driven"),join(root,schema),{recursive:true});
  const team=readFileSync(join(root,file),"utf8").replace("name: spec-driven","name: team");
  put(file,team);
  put(path+".openspec.yaml","schema: team\nskip_specs: true\n");
  const status=await api.read({action:"status",id});
  assert.equal(status.reasons[0]?.code,"OPENSPEC_CHANGED");
  assert.ok(status.nextActions.includes("revise"));
  assert.equal((await api.preview({action:"begin",id,unit,expected})).reasons[0].code,"OPENSPEC_CHANGED");
  const revise={action:"revise",id,expected,graph:request.graph};
  const preview=ready(await api.preview(revise));
  assert.equal(preview.scope.admission.status,"READY");
  const {before,after}=preview.schemaChange;
  assert.equal(before.schema,"spec-driven");
  assert.equal(after.schema,"team");
  assert.notEqual(before.source,after.source);
  for(const entry of [before,after]) {
    assert.equal(entry.version,"2.4.2");
    assert.equal(entry.schemaVersion,1);
    assert.equal(entry.tracks,"tasks.md");
    assert.equal(entry.tasks[0].unitId,unit);
  }
  const input={...revise,operationId:preview.operationId,digest:preview.digest};
  assert.equal((await api.apply({...input,digest:"0".repeat(64)})).status,"BLOCKED");
  put(file,team+"\n# другой источник\n");
  assert.equal((await api.apply(input)).status,"BLOCKED");
  put(file,team);
  const updated=ready(await api.apply(input));
  assert.equal(updated.stamp.revision,expected.revision+1);
  assert.equal(ready(await api.read({action:"status",id})).binding.schema,"team");
  await call(api,{action:"begin",id,unit,expected:updated.stamp});
});

test("Обновление CLI сохраняет только точно подтверждённую привязку OpenSpec 2.4.1",async()=>{
  const {bindingProof}=await import("../../dist/application/core-change-files.mjs");
  const {digest}=await import("../../dist/kernel/hash.mjs");
  const source=join(temp,"node_modules/@fission-ai/openspec/schemas/spec-driven/schema.yaml");
  const schema="spec-driven",schemaHash="a".repeat(64);
  const fingerprint=version=>digest({version,source,chosen:schema,sha256:schemaHash});
  const binding={store:temp,id:"counter",source,schema,schemaHash,schemaVersion:1,
    taskFormat:schema,apply:{tracks:"tasks.md"},fingerprint:fingerprint("2.4.2")};
  const current=bindingProof(binding);
  assert.equal(current.version,"2.4.2");
  const prior={...current,version:"2.4.1",fingerprint:fingerprint("2.4.1")};
  assert.deepEqual(bindingProof(binding,schemaHash,prior),prior);
  for(const delta of [{source:source+".copy"},{schemaHash:"b".repeat(64)},{schemaVersion:2},
    {fingerprint:current.fingerprint},{tracks:"other.md"},{version:"2.4.0"},{storeId:"other"}])
    assert.deepEqual(bindingProof(binding,schemaHash,{...prior,...delta}),current);
  const local={...binding,source:join(temp,"openspec/schemas/team/schema.yaml"),schema:"team"};
  const saved={...bindingProof(local),version:"2.4.1"};
  assert.deepEqual(bindingProof(local,schemaHash,saved),saved);
  assert.notDeepEqual(bindingProof(local,"b".repeat(64),saved),saved);
});
