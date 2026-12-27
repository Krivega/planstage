import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {syncBuiltinESMExports} from "node:module";
import {digest} from "../../src/kernel/hash.mjs";
import {recoverySource,settleFinish} from "../../src/kernel/local-finish-recovery.mjs";

function fixture(t) {
  const base=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),"recovery-")));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const directory=join(base,"area"),anchor=directory+".registered";
  fs.mkdirSync(directory);
  const old=digest("previous"),area={base,name:"area",identity:digest("new")};
  fs.writeFileSync(anchor,old);
  fs.writeFileSync(join(directory,"clock"),JSON.stringify({time:10,checksum:digest([old,10])}));
  const state={version:5,registry:{entries:[{expiresAt:20}]}};
  const journal=join(directory,"project.json");
  fs.writeFileSync(journal,JSON.stringify({state,checksum:digest(state)}));
  const read=path=>fs.readFileSync(path,"utf8");
  const evidence={workHash:digest("work")};
  function run(request={mode:"preview"},session="first",actor="owner") {
    const operator={actor,session,workspace:"one"};
    const scope={project:"p",store:"main",session:digest(operator),operator};
    const source=recoverySource(area,request,scope);
    const next={version:6,proof:source.reconciledBy};
    const candidate={version:5,observed:10,envelope:{state:next,checksum:digest(next)}};
    return settleFinish(source,area,request,scope,candidate,()=>({...evidence}),()=>{});
  }
  return {directory,read,run,anchor,journal,old,evidence};
}

function interrupt(f,view,at,after) {
  const rename=fs.renameSync;
  let step=0;
  try {
    fs.renameSync=(...args)=>{
      if(++step!==at) return rename(...args);
      if(after) {rename(...args);after();}
      throw Object.assign(Error("interruption"),{code:"ENOSPC"});
    };
    syncBuiltinESMExports();
    assert.throws(()=>f.run({mode:"apply",digest:view.digest}),/interruption/);
  } finally {fs.renameSync=rename;syncBuiltinESMExports();}
}

test("После каждой долговечной замены восстановление продолжает то же решение",t=>{
  for(let step=1;step<=7;step++) {
    const f=fixture(t),view=f.run(),old=f.read(f.journal);
    interrupt(f,view,step,()=>{});
    if(step===7) {
      assert.equal(f.run({mode:"apply",digest:view.digest}).recovered,true);
      assert.throws(()=>f.run({mode:"apply",digest:view.digest},"other"));
      continue;
    }
    if(step>=3) {
      assert.match(f.read(f.anchor),/^recover-finish:/);
      assert.throws(()=>f.run(undefined,"second","other"));
    }
    const resume=f.run(undefined,"second");
    assert.notEqual(resume.digest,view.digest);
    const request={mode:"apply",digest:resume.digest};
    const done=f.run(request,"second");
    assert.deepEqual(f.run(request,"second"),done);
    assert.equal(f.read(f.anchor),f.old);
    assert.equal(f.read(join(done.backup,"project.json")),old);
    assert.equal(JSON.parse(f.read(f.journal)).state.proof.session,step>=3?"first":"second");
    assert.equal(JSON.parse(f.read(join(f.directory,"clock"))).time,20);
  }
});

test("Ошибка записи, подмена описи, копии, квитанции или рабочего дерева не даёт подтверждения",t=>{
  const f=fixture(t),view=f.run(),before=f.read(f.journal);
  interrupt(f,view,1);
  assert.equal(f.read(f.anchor),f.old);
  interrupt(f,view,3,()=>{});
  const intent=f.read(f.anchor);
  f.evidence.workHash=digest("changed");
  assert.throws(()=>f.run());
  assert.equal(f.read(f.anchor),intent);
  assert.equal(f.read(f.journal),before);
  f.evidence.workHash=digest("work");
  const backup=join(view.backup,"project.json");
  fs.appendFileSync(backup," ");
  assert.throws(()=>f.run());
  fs.writeFileSync(backup,before);
  const request={mode:"apply",digest:view.digest};
  assert.equal(f.run(request).recovered,true);
  for(const name of fs.readdirSync(f.directory).filter(n=>n.endsWith(".receipt")||n.endsWith(".manifest"))) {
    const path=join(f.directory,name),bytes=f.read(path);
    fs.appendFileSync(path," ");
    assert.throws(()=>f.run(request));
    fs.writeFileSync(path,bytes);
  }
});

test("Снимок сверяет Git без доверия к флагам и кэшу индекса",async t=>{
  const {committedWork}=await import("../../dist/application/core-workspace.mjs");
  const {execFileSync}=await import("node:child_process");
  const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),"clean-work-")));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const git=(...args)=>execFileSync("git",args,{cwd:root});
  const file=join(root,"source");
  git("init","-q");
  fs.writeFileSync(file,"work");
  fs.writeFileSync(join(root,"run"),"execute");
  fs.chmodSync(join(root,"run"),0o700);
  git("add","source","run");
  git("-c","user.name=t","-c","user.email=t@example.org","commit","-qm","work");
  const work=committedWork(root,["source"]);
  assert.ok(work.head);
  fs.chmodSync(join(root,"run"),0o600);
  assert.throws(()=>committedWork(root,["source"]));
  fs.chmodSync(join(root,"run"),0o700);
  const restored=committedWork(root,["source"]);
  fs.copyFileSync(file,file+".new");
  fs.renameSync(file+".new",file);
  assert.notDeepEqual(committedWork(root,["source"]),restored);
  git("update-index","--assume-unchanged","source");
  fs.writeFileSync(file,"edit");
  assert.throws(()=>committedWork(root,["source"]));
  git("update-index","--no-assume-unchanged","source");
  git("add","source");
  assert.throws(()=>committedWork(root,["source"]));
  git("reset","--quiet","HEAD","--","source");
  assert.throws(()=>committedWork(root,["source"]));
});

test("Снимок читает только байты ссылки вне полной области и исключает пересечения",async t=>{
  const {committedWork}=await import("../../dist/application/core-workspace.mjs");
  const {execFileSync}=await import("node:child_process");
  const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),"link-work-")));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const git=(...args)=>execFileSync("git",args,{cwd:root});
  git("init","-q");
  fs.writeFileSync(join(root,"source"),"work");
  fs.mkdirSync(join(root,"other"));
  const link="other/link";
  fs.symlinkSync("link",join(root,link)); // Разыменование зациклится.
  git("add","source",link);
  git("-c","user.name=t","-c","user.email=t@example.org","commit","-qm","link");
  assert.ok(committedWork(root,["source"]).head);
  for(const scope of [[],[link],["other"],[link+"/child"]])
    assert.throws(()=>committedWork(root,scope));
  assert.throws(()=>committedWork(root,["source"],[link]));
  fs.renameSync(join(root,"other"),join(root,"moved"));
  fs.symlinkSync("moved",join(root,"other"));
  assert.throws(()=>committedWork(root,["source"]),/Символическая ссылка/);
});
