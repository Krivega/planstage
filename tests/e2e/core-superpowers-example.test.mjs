import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {realpathSync,cpSync,readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {emptyProject} from "../helpers/packed.mjs";
import {call,ready} from "../helpers/core-public.mjs";
import {connectDesign} from "../../examples/core/superpowers/design.mjs";

async function draft() {
  const root=realpathSync(emptyProject().cwd);
  cpSync("examples/core/spec-driven",root,{recursive:true});
  const input=JSON.parse(readFileSync(join(root,"attach.json"),"utf8"));
  const {id}=input;
  const api=connectDesign(root);
  const {stamp}=await call(api,{...input,action:"attach"});
  const activate={id,action:"activate",expected:stamp};
  const preview=ready(await api.preview(activate));
  ready(preview.scope.admission);
  return {api,id,activate,preview,root};
}

test("Superpowers · активация без голосов, правка требует нового просмотра",async()=>{
  const {api,id,activate,preview,root}=await draft();
  const {stamp:expected}=await call(api,activate);
  const revise={action:"revise",id,expected};
  writeFileSync(join(root,"openspec/changes",id,"design.md"),"## Решение\nОтделить поиск от фильтрации.\n");
  const changed=ready(await api.preview(revise));
  assert.notEqual(changed.scope.target,preview.scope.target);
  const apply=()=>api.apply({...revise,operationId:changed.operationId,digest:changed.digest});
  writeFileSync(join(root,"openspec/changes",id,"design.md"),"## Решение\nДополнить проверку.\n");
  assert.equal((await apply()).status,"BLOCKED");
  const current=await call(api,revise);
  assert.ok(current.stamp.revision>expected.revision);
  assert.equal(ready(await api.read({action:"status",id})).plan.status,"active");
  assert.equal(ready(await api.read({action:"next",id})).choice.id,"T-01");
});

test("Superpowers · черновик и активация подтверждаются отдельно",()=>{
  const demo=input=>JSON.parse(execFileSync(process.execPath,["examples/core/superpowers/demo.mjs"],{
    input,encoding:"utf8",stdio:["pipe","pipe","pipe"]}));
  assert.deepEqual(demo("нет\n"),{plan:null});
  assert.deepEqual(demo("записать\nнет\n"),{plan:"draft"});
  assert.deepEqual(demo("записать\nзаписать\n"),{plan:"active"});
});
