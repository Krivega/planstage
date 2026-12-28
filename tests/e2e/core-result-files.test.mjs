import test from "node:test";
import assert from "node:assert/strict";
import {chmodSync,writeFileSync,mkdirSync,realpathSync,symlinkSync,unlinkSync} from "node:fs";
import {join} from "node:path";
import {execFileSync} from "node:child_process";
import {emptyProject} from "../helpers/packed.mjs";
import {installedModule} from "../helpers/openspec.mjs";

test("Полная разница до локального HEAD",async()=>{
  const {resultFiles}=await installedModule("application/core-result-files");
  const {resultFingerprint}=await installedModule("application/core-workspace");
  const {cwd,git,commit,env}=emptyProject(),root=realpathSync(cwd);
  const scope=["src/base"],file=p=>join(root,"src/base",p),put=(p,s)=>writeFileSync(file(p),s);
  const save=()=>{git("add","-A","src");commit("-qm","Snapshot");return git("rev-parse","HEAD");};
  mkdirSync(file(""),{recursive:true});
  put("a","original");
  const input=save(),finish={result:resultFingerprint(root,scope,[])};
  const delivery={input,output:input,targetHead:input};
  const check=(patch={},paths=scope)=>resultFiles(root,paths,[],{...delivery,...patch},finish);
  const denied=(...args)=>assert.notEqual(check(...args).status,"READY");
  assert.deepEqual(check().value.paths,[]);
  denied({reverted:true});
  const shallow=join(root,".git/shallow");
  writeFileSync(shallow,input+"\n");
  assert.equal(git("rev-parse","--is-shallow-repository"),"true");
  denied();
  unlinkSync(shallow);
  put("a","local");
  put("b","more");
  const head=save();
  const {value}=check();
  assert.equal(value.head,head);
  assert.equal(value.tree,git("rev-parse","HEAD^{tree}"));
  assert.deepEqual(value.paths,["src/base/a","src/base/b"]);
  assert.equal(value.result,resultFingerprint(root,scope,[]));
  assert.deepEqual(check({targetHead:head}).value.paths,value.paths);
  denied({input:head});
  denied({output:head});
  denied({output:"1".repeat(40)});
  denied({input:"HEAD"});
  denied({},[]);
  denied({},["../src/base"]);
  writeFileSync(join(root,"outside"),"ok");
  put("c","untracked");denied();unlinkSync(file("c"));
  writeFileSync(join(root,".gitignore"),"c\n");
  put("c","ignored");denied();unlinkSync(file("c"));
  if(process.platform==="linux") {
    const raw=Buffer.concat([Buffer.from(file("x")),Buffer.from([255])]);
    writeFileSync(join(root,".gitignore"),"x*\n");
    writeFileSync(raw,"ignored");
    denied();unlinkSync(raw);
  }
  symlinkSync("a",file("c"));denied();unlinkSync(file("c"));
  chmodSync(file("a"),0o755);denied();chmodSync(file("a"),0o644);
  put("a","dirty");denied();git("add","src/base/a");put("a","local");denied();
  git("reset","-q","HEAD","src");
  const blob=git("rev-parse","HEAD:src/base/a");
  execFileSync("git",["update-index","--index-info"],{cwd,env,input:
    "0 "+"0".repeat(40)+"\tsrc/base/a\n100644 "+blob+" 2\tsrc/base/a\n"});
  denied();git("reset","-q","HEAD","src");
  assert.deepEqual(check().value.paths,value.paths);
  git("mv","src/base/b","src/base/d");
  git("rm","-q","src/base/a");
  const targetHead=save();
  git("restore","--source",head,"--staged","--worktree","src");
  const restored=save();
  assert.deepEqual(check({output:head,targetHead}).value.paths,["src/base/a","src/base/b","src/base/d"]);
  git("checkout","-q","--detach",input+"^");
  git("restore","--source",input,"--worktree","src");
  git("add","src");commit("-qm","Squash");
  const squash=git("rev-parse","HEAD");
  assert.notEqual(squash,input);
  assert.deepEqual(check({output:squash,targetHead:squash,method:"squash",contentVerified:true}).value.paths,[]);
  denied({targetHead:restored});
  chmodSync(file("a"),0o755);
  git("update-index","--chmod=+x","src/base/a");
  commit("-qm","Executable");
  assert.deepEqual(check({output:squash,targetHead:squash}).value.paths,["src/base/a"]);
  denied({output:squash,targetHead:squash,revoked:true});
  git("rm","-q","src/base/a");commit("-qm","Delete");
  const single=["src/base/a"],merged={output:squash,targetHead:squash};
  assert.equal(check(merged,single).status,"READY");
  git("update-index","--add","--cacheinfo","100644,"+blob+",src/base");
  denied(merged,single);
});

test("Сверка четырёх разных коммитов не запускает rev-parse для каждого объекта",async t=>{
  const {resultFiles,resultHead}=await installedModule("application/core-result-files");
  const {resultFingerprint}=await installedModule("application/core-workspace");
  const {cwd,git,commit}=emptyProject(),root=realpathSync(cwd),paths=["files"];
  const dir=join(root,"files");
  mkdirSync(dir);
  const save=text=>{
    writeFileSync(join(dir,"a"),text);
    git("add","files");
    commit("-qm",text);
    return git("rev-parse","HEAD");
  };
  const input=save("initial"),finish={result:resultFingerprint(root,paths,[])};
  const output=save("merged"),targetHead=save("target"),head=save("head");
  const proof={input,output,targetHead};
  const run=row=>resultFiles(root,paths,[],row,finish);
  const tree=git("rev-parse","HEAD^{tree}");
  assert.throws(()=>resultHead(dir));
  assert.deepEqual(resultHead(root),{head,tree});
  for(const key of Object.keys(proof)) {
    for(const invalid of [tree,git("rev-parse","HEAD:files/a"),"a".repeat(40),"--help","HEAD"])
      assert.equal(run({...proof,[key]:invalid}).status,"UNKNOWN");
  }
  const {default:child}=await import("node:child_process");
  const {syncBuiltinESMExports}=await import("node:module");
  const spawn=child.spawnSync;
  let calls=0;
  t.mock.method(child,"spawnSync",function(file,args,...rest) {
    if(file==="git" && args.includes("rev-parse")) calls++;
    return spawn(file,args,...rest);
  });
  syncBuiltinESMExports();
  try {
    const {value}=run(proof);
    assert.deepEqual(value.paths,["files/a"]);
    assert.equal(new Set(value.manifests).size,4);
    assert.equal(value.head,head);
    assert.equal(value.tree,tree);
    // В начале и конце сверяем HEAD и корень, отдельно все SHA и глубину.
    // На проверку рабочей копии остаются до трёх вызовов.
    assert.ok(calls>0 && calls<=6,"Число вызовов rev-parse: "+calls);
  } finally {t.mock.restoreAll();syncBuiltinESMExports();}
});

test("Сверка результатов других копий заново проверяет группу после каждой смены файлов",async t=>{
  const {unsyncedResults}=await installedModule("application/core-actions");
  const {resultFingerprint}=await installedModule("application/core-workspace");
  const {default:child}=await import("node:child_process");
  const {syncBuiltinESMExports}=await import("node:module");
  const {cwd,git,commit}=emptyProject(),root=realpathSync(cwd);
  const binding={root,store:root},units=["a","b","c"].map(id=>({id,paths:[id]}));
  for(const {id} of units) writeFileSync(join(root,id),id);
  git("add","a","b","c");
  commit("-qm","Initial");
  const events=units.map(({id,paths})=>({unit:id,result:resultFingerprint(root,paths,[])}));
  const read=()=>unsyncedResults(binding,{units,tasks:[]},events);
  const spawn=child.spawnSync;
  let calls=0,edit=false;
  t.mock.method(child,"spawnSync",function(file,args,...rest) {
    const output=spawn(file,args,...rest);
    if(file==="git" && args.includes("ls-files")) {
      calls++;
      if(edit) {edit=false;git("add","b");}
    }
    return output;
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(read(),[]);
    assert.equal(calls,4);
    writeFileSync(join(root,"b"),"new");
    assert.deepEqual(read(),["b"]);
    edit=true;
    assert.throws(read,/WORKSPACE_CHANGED/);
    assert.deepEqual(read(),["b"]);
  } finally {t.mock.restoreAll();syncBuiltinESMExports();}
});
