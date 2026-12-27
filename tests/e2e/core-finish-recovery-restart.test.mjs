import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {cpSync,mkdirSync,readFileSync,renameSync,rmdirSync,statSync} from "node:fs";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
import {ready} from "../helpers/core-public.mjs";
import {confirmation,interruptedFinish} from "../helpers/interrupted-finish.mjs";
import {bin} from "../helpers/packed.mjs";

test("Подмена служебного каталога связанного дерева после просмотра отменяет подтверждение",async t=>{
  const {preview,apply,bytes,git,env}=await interruptedFinish(t,{linked:true});
  const before=bytes(),view=ready(await preview());
  const admin=git("rev-parse","--absolute-git-dir"),old=join(env.HOME,"admin");
  renameSync(admin,old);
  cpSync(old,admin,{recursive:true});
  assert.notEqual((await apply(view)).status,"READY");
  assert.deepEqual(bytes(),before);
  ready(await apply(ready(await preview())));
});

test("Пустая блокировка не доказывает остановку владельца",async t=>{
  const {dir,bytes,preview,apply}=await interruptedFinish(t);
  const before=bytes(),view=ready(await preview());
  const lock=join(dir,"clock-lock");
  mkdirSync(lock);
  const ino=statSync(lock).ino;
  assert.notEqual((await apply(view)).status,"READY");
  assert.equal(statSync(lock).ino,ino);
  rmdirSync(lock);
  assert.deepEqual(bytes(),before);
});

test("Новый процесс продолжает запись после гибели владельца всех блокировок",async t=>{
  const {root,env,options,witness,preview,apply,dir,anchor,pending,pkg}=await interruptedFinish(t,{linked:true});
  const view=ready(await preview());
  const script=`
    import fs from "node:fs";
    import {syncBuiltinESMExports} from "node:module";
    import {recoverLocalFinish} from ${JSON.stringify(pathToFileURL(join(bin,"../../dist/index.js")).href)};
    const {options,request,witness,cut,anchor,dir}=JSON.parse(fs.readFileSync(0,"utf8"));
    const rename=fs.renameSync;
    fs.renameSync=(from,to)=>{
      rename(from,to);
      const step=to===anchor?(fs.readFileSync(anchor,"utf8").startsWith("recover-finish:")?"intent":"close"):
        to===dir+"/clock"?"clock":to===dir+"/project.json"?"journal":
        to.endsWith(".receipt")?"receipt":to.endsWith(".manifest")?"manifest":
        to.startsWith(dir+"/finish-")?"backup":from===options.root+"/planstage-core-mode-lock" &&
          to.startsWith(options.root+"/.lock-")?"unlock":null;
      if(step===cut) process.kill(process.pid,"SIGKILL");
    };
    syncBuiltinESMExports();
    const result=await recoverLocalFinish({...options,finishWitness:()=>witness},request);
    console.error(JSON.stringify(result.reasons));
  `;
  function interrupt(cut,view,extra={}) {
    const child=spawnSync(process.execPath,["--input-type=module","-e",script],{cwd:root,env,encoding:"utf8",
      input:JSON.stringify({options:{...options,...extra},witness,anchor,dir,cut,request:confirmation(view.digest)}),timeout:30000});
    assert.equal(child.signal,"SIGKILL",cut+" "+child.stderr);
  }
  for(const cut of ["backup","manifest","intent"]) interrupt(cut,view);
  assert.match(readFileSync(anchor,"utf8"),/^recover-finish:/);
  assert.notEqual(pkg.rebindLocalRegistry(options,{mode:"preview"}).status,"READY");
  const extra={actor:{...options.actor,session:"after-kill"}};
  const next=ready(await preview(extra));
  assert.notEqual(next.digest,view.digest);
  for(const cut of ["clock","journal","receipt","close","unlock"]) interrupt(cut,next,extra);
  ready(await apply(next,extra));
  assert.equal(pending().proof.reconciledBy.session,options.actor.session);
  assert.equal(pending().result.status,"BLOCKED");
});
