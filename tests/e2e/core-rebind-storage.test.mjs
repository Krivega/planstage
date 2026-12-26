import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync,spawnSync} from "node:child_process";
import fs from "node:fs";
import {syncBuiltinESMExports} from "node:module";
import {tmpdir} from "node:os";
import {dirname,join} from "node:path";
import {localRebind} from "../../dist/kernel/local-rebind.mjs";
import {claim} from "../../dist/storage/git-files.mjs";
import {digest,sha256} from "../../dist/kernel/hash.mjs";
import {localRevisionSource} from "../../dist/kernel/store.mjs";

const scope={project:"store",store:"main",session:"alice",policyHash:digest("policy"),verify:()=>true};
const inspect=({state})=>({status:"READY",value:{version:state.version,observed:7,plans:[]}});
const read=path=>fs.readFileSync(path,"utf8");
const command=({digest})=>({mode:"apply",confirm:true,digest});

function fixture(t) {
  const temp=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),"planstage-rebind-")));
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  const root=join(temp,"project"),peer=join(temp,"peer");
  fs.mkdirSync(root);
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)));
  const git=(...args)=>execFileSync("git",args,{cwd:root,env:{...env,GIT_CONFIG_NOSYSTEM:"1",HOME:temp}});
  git("init","-q");
  git("-c","user.name=t","-c","user.email=t@example.org","commit","--allow-empty","-qm","project");
  const source=localRevisionSource(root),{file}=source;
  const dir=dirname(file),anchor=dir+".registered",clock=join(dir,"clock");
  const state={project:"store",store:"main",version:42,details:"private-data-marker"};
  const envelope={state,checksum:digest(state)};
  assert.ok(source.observeTime(11,0));
  assert.ok(source.compareAndSwap(null,envelope));
  fs.appendFileSync(file,"\n");
  fs.renameSync(join(root,".git"),join(temp,"old"));
  fs.cpSync(join(temp,"old"),join(root,".git"),{recursive:true});
  git("worktree","add","--quiet","--detach",peer);
  assert.throws(()=>localRevisionSource(root).read(),/JOURNAL_LOST/);
  const files=()=>[read(anchor),read(clock),read(file)];
  return {root,peer,dir,anchor,clock,file,files,envelope,before:files()};
}

test("Перепривязка сохраняет байты журнала и границу времени для всех рабочих деревьев",t=>{
  const {root,peer,file,clock,anchor,files,before,envelope}=fixture(t);
  const run=request=>localRebind(root,scope,request,inspect);
  const preview=run({mode:"preview"});
  assert.equal(preview.status,"READY",JSON.stringify(preview));
  const view=preview.value;
  assert.equal(JSON.stringify(preview).includes("private-data-marker"),false);
  assert.equal(view.version,42);
  assert.equal(view.time,11);
  assert.equal(view.journalHash,sha256(before[2]));
  assert.equal(view.previousIdentity,before[0]);
  assert.notEqual(view.identity,before[0]);
  assert.deepEqual(files(),before);
  assert.ok(!fs.existsSync(view.backup));
  const original=fs.statSync(file).ino;
  assert.deepEqual(run(command(view)),preview);
  assert.equal(fs.statSync(file).ino,original);
  assert.equal(read(file),before[2]);
  assert.equal(read(anchor),view.identity);
  assert.equal(JSON.parse(read(clock)).time,11);
  assert.deepEqual(localRevisionSource(peer).read(),envelope);
  assert.equal(localRevisionSource(peer).checkTime(10,7),false);
  assert.equal(localRevisionSource(peer).checkTime(11,7),true);
  assert.deepEqual(["registered","clock","project.json"].map(f=>read(join(view.backup,f))),before);
  if(process.getuid) assert.equal(fs.statSync(view.backup).mode&0o777,0o700);
  const seal=fs.statSync(anchor).ino;
  assert.deepEqual(run(command(view)),preview);
  assert.equal(run({mode:"preview"}).reasons[0].code,"REBIND_NOT_REQUIRED");
  assert.equal(fs.statSync(anchor).ino,seal);
});

test("Смена сеанса, входов, допуска или занятые блокировки запрещают применение",t=>{
  const {root,dir,file,clock,files,before}=fixture(t);
  const run=(request,changes={},check=inspect)=>localRebind(root,{...scope,...changes},request,check);
  const {value:view}=run({mode:"preview"});
  const apply=command(view);
  for(const request of [{...apply,confirm:false},{...apply,digest:"../danger"},{...apply,digest:digest("other")}])
    assert.notEqual(run(request).status,"READY");
  for(const change of [{session:"bob"},{verify:()=>false},{policyHash:digest("changed")},{project:"other"},
      {store:"other"},{coordination:{registry:"shared"}}])
    assert.notEqual(run(apply,change).status,"READY");
  const refusal={status:"BLOCKED",reasons:[{code:"ACTIVE"}]};
  assert.deepEqual(run(apply,{},()=>refusal),refusal);
  for(const [base,name] of [[root,"planstage-core-mode-lock"],[dirname(dir),"planstage-core-mode-lock"],
      [dir,"lock"],[dir,"clock-lock"]]) {
    const release=claim(base,{name,atomicRelease:true});
    try {assert.notEqual(run(apply).status,"READY");} finally {release();}
  }
  for(const [path,raw] of [[clock,before[1]],[file,before[2]]]) {
    fs.appendFileSync(path," ");
    assert.notEqual(run(apply).status,"READY");
    fs.writeFileSync(path,raw);
  }
  assert.deepEqual(files(),before);
  assert.ok(!fs.existsSync(view.backup));
  fs.mkdirSync(join(root,".planstage"));
  for(const path of [dir+".shared",join(root,".planstage/local-core.registered")]) {
    fs.writeFileSync(path,"retained");
    assert.notEqual(run(apply).status,"READY");
    fs.unlinkSync(path);
  }
  assert.deepEqual(files(),before);
});

test("Не принимать подмену, пропажу или откат часов и небезопасные пути копии",t=>{
  const {root,dir,file,clock,anchor,before,files}=fixture(t);
  const preview=()=>localRebind(root,scope,{mode:"preview"},inspect);
  const {value:view}=preview();
  const apply=()=>localRebind(root,scope,command(view),inspect);
  for(const [path,raw] of [[anchor,before[0]],[clock,before[1]],[file,before[2]]]) {
    fs.renameSync(path,path+".old");
    assert.notEqual(preview().status,"READY");
    for(const link of [fs.linkSync,fs.symlinkSync]) {
      link(path+".old",path);
      assert.notEqual(preview().status,"READY");
      fs.unlinkSync(path);
    }
    fs.renameSync(path+".old",path);
    fs.writeFileSync(path,"{}");
    assert.notEqual(preview().status,"READY");
    fs.writeFileSync(path,raw);
  }
  for(const time of [2,Date.now()+86400000]) {
    fs.writeFileSync(clock,JSON.stringify({time,checksum:digest([before[0],time])}));
    assert.notEqual(preview().status,"READY");
  }
  fs.writeFileSync(clock,before[1]);
  fs.symlinkSync(dir,view.backup);
  assert.notEqual(apply().status,"READY");
  fs.unlinkSync(view.backup);
  fs.mkdirSync(view.backup,{mode:0o700});
  fs.writeFileSync(join(view.backup,"clock"),"conflict");
  assert.notEqual(apply().status,"READY");
  assert.equal(read(join(view.backup,"clock")),"conflict");
  assert.notEqual(preview().status,"READY");
  assert.deepEqual(files(),before);
});

for(const cut of ["intent","clock","seal"])
test("Прерывание процесса после "+cut+" допускает только проверенный повтор",t=>{
  const {root,anchor,clock,file,before}=fixture(t);
  const run=request=>localRebind(root,scope,request,inspect);
  const {value:view}=run({mode:"preview"});
  const apply=command(view);
  const moduleURL=new URL("../../dist/kernel/local-rebind.mjs",import.meta.url).href;
  const script=`
    import fs from "node:fs";
    import {syncBuiltinESMExports} from "node:module";
    import {localRebind} from ${JSON.stringify(moduleURL)};
    const {root,scope,anchor,clock,apply,cut}=JSON.parse(process.argv[1]);
    const original=fs.renameSync;
    fs.renameSync=(from,to)=>{
      original(from,to);
      if(to===clock && cut==="clock" || to===anchor &&
        (fs.readFileSync(to,"utf8").length===64?"seal":"intent")===cut) process.exit(77);
    };
    syncBuiltinESMExports();
    localRebind(root,{...scope,verify:()=>true},apply,${inspect});
  `;
  const child=spawnSync(process.execPath,["--input-type=module","-e",script,
    JSON.stringify({root,scope,anchor,clock,apply,cut})],{encoding:"utf8"});
  assert.equal(child.status,77,child.stderr);
  if(cut!=="seal") assert.throws(()=>localRevisionSource(root).read(),/JOURNAL_LOST/);
  assert.equal(read(file),before[2]);
  assert.notEqual(run({...apply,digest:digest("other")}).status,"READY");
  assert.notEqual(run({...apply,confirm:false}).status,"READY");
  for(const path of [join(view.backup,"project.json"),file,clock]) {
    const raw=read(path);
    fs.appendFileSync(path," ");
    assert.notEqual(run(apply).status,"READY");
    fs.writeFileSync(path,raw);
  }
  assert.equal(run(apply).status,"READY");
  assert.equal(localRevisionSource(root).read().state.version,42);
});

for(const change of ["lock","project.json","backup","config"])
test("Гонка после резервной копии не публикует намерение при изменении "+change,t=>{
  const {root,dir,file,files,before}=fixture(t);
  const {value:view}=localRebind(root,scope,{mode:"preview"},inspect);
  let changed=false;
  function verify() {
    if(!changed && fs.existsSync(view.backup)) {
      changed=true;
      if(change==="lock") fs.renameSync(join(dir,"lock"),join(dir,"moved"));
      if(change==="project.json") fs.appendFileSync(file," ");
      if(change==="backup") fs.appendFileSync(join(view.backup,"clock")," ");
    }
    return !(changed && change==="config");
  }
  assert.notEqual(localRebind(root,{...scope,verify},command(view),inspect).status,"READY");
  assert.ok(changed);
  if(change==="project.json") before[2]+=" ";
  assert.deepEqual(files(),before);
});

test("Прежний просмотр недействителен при исчезновении Git и повторном переносе общего каталога",t=>{
  const {root,dir,files,before}=fixture(t);
  const run=request=>localRebind(root,scope,request,inspect);
  const {value:view}=run({mode:"preview"});
  const common=dirname(dir);
  fs.renameSync(common,common+".old");
  assert.equal(run({mode:"preview"}).reasons[0].code,"GIT_REQUIRED");
  fs.cpSync(common+".old",common,{recursive:true});
  assert.notEqual(run(command(view)).status,"READY");
  assert.deepEqual(files(),before);
});

if(process.getuid) test("Владелец всех файлов и закрытые права копии обязательны и при повторе",t=>{
  const {root,dir,file,anchor,clock,files,before}=fixture(t);
  const run=request=>localRebind(root,scope,request,inspect);
  const {value:view}=run({mode:"preview"});
  const apply=command(view);
  const original=fs.lstatSync;
  let foreign;
  // Подмена только поля uid позволяет проверить отказ без привилегий chown.
  const mock=t.mock.method(fs,"lstatSync",(path,...args)=>{
    const info=original(path,...args);
    if(info && path===foreign) info.uid=process.getuid()+1;
    return info;
  });
  syncBuiltinESMExports();
  try {
    for(foreign of [dirname(dir),dir,anchor,clock,file]) {
      assert.notEqual(run(apply).status,"READY");
      assert.deepEqual(files(),before);
    }
  } finally {mock.mock.restore();syncBuiltinESMExports();}
  assert.equal(run(apply).status,"READY");
  for(const path of [view.backup,...["registered","clock","project.json"].map(f=>join(view.backup,f))]) {
    const mode=fs.statSync(path).mode&0o777;
    assert.equal(mode,path===view.backup?0o700:0o600);
    fs.chmodSync(path,mode|0o040);
    assert.notEqual(run(apply).status,"READY");
    fs.chmodSync(path,mode);
  }
  assert.equal(run(apply).status,"READY");
});

test("Подмена владельца до первой сверки после захвата не становится эталоном",t=>{
  const {root,dir,files,before}=fixture(t);
  const run=request=>localRebind(root,scope,request,inspect);
  const {value:view}=run({mode:"preview"});
  const rename=fs.renameSync;
  let release;
  const mock=t.mock.method(fs,"renameSync",(from,to)=>{
    rename(from,to);
    // Последняя блокировка захвачена, но управление ещё не вернулось из claim.
    if(to===join(dir,"clock-lock")) {
      rename(join(dir,"lock"),join(dir,"moved"));
      release=claim(dir,{atomicRelease:true});
    }
  });
  syncBuiltinESMExports();
  try {assert.notEqual(run(command(view)).status,"READY");}
  finally {mock.mock.restore();syncBuiltinESMExports();release();}
  assert.deepEqual(files(),before);
  assert.ok(!fs.existsSync(view.backup));
  assert.equal(run(command(view)).status,"READY");
});

test("Переход часов за время истечения резервов исключает их повторное появление",t=>{
  const {root,file,clock,before,envelope}=fixture(t);
  const {state}=envelope;
  state.registry={entries:[{expiresAt:200},{expiresAt:120}]};
  fs.writeFileSync(file,JSON.stringify({state,checksum:digest(state)}));
  const original=JSON.stringify({time:100,checksum:digest([before[0],100])});
  fs.writeFileSync(clock,original);
  const run=request=>localRebind(root,scope,request,inspect);
  const {value:view}=run({mode:"preview"});
  assert.equal(view.time,200);
  assert.equal(run(command(view)).status,"READY");
  assert.equal(read(join(view.backup,"clock")),original);
  assert.equal(localRevisionSource(root).checkTime(150,7),false);
  assert.equal(localRevisionSource(root).checkTime(200,7),true);
  assert.equal(run(command(view)).status,"READY");
});

for(const cut of ["intent","clock"])
test("После записи "+cut+" новый сеанс требует просмотра и подтверждения неизменной операции",t=>{
  const {root,dir,anchor,clock,file,files}=fixture(t);
  const run=(session,request,changes={})=>localRebind(root,{...scope,session,projectHash:"old",...changes},request,inspect);
  const preview={mode:"preview"};
  const {value:view}=run("first",preview);
  const rename=fs.renameSync;
  const mock=t.mock.method(fs,"renameSync",(from,to)=>{
    rename(from,to);
    if(to===(cut==="clock"?clock:anchor)) throw Error("interrupted");
  });
  syncBuiltinESMExports();
  try {assert.notEqual(run("first",command(view)).status,"READY");}
  finally {mock.mock.restore();syncBuiltinESMExports();}
  const interrupted=files();
  assert.throws(()=>localRevisionSource(root).read(),/JOURNAL_LOST/);
  const fresh=run("second",preview);
  assert.equal(fresh.status,"READY");
  assert.notEqual(fresh.value.digest,view.digest);
  assert.deepEqual(files(),interrupted);
  assert.notEqual(run("second",command(view)).status,"READY");
  assert.notEqual(run("second",{...command(fresh.value),confirm:false}).status,"READY");
  assert.notEqual(run("second",preview,{projectHash:"new"}).status,"READY");
  fs.writeFileSync(anchor,interrupted[0].slice(0,-1)+(interrupted[0].endsWith("0")?"1":"0"));
  assert.notEqual(run("second",preview).status,"READY");
  fs.writeFileSync(anchor,interrupted[0]);
  for(const path of [join(view.backup,"clock"),anchor,file,clock]) {
    const raw=read(path);
    fs.appendFileSync(path," ");
    assert.notEqual(run("second",preview).status,"READY");
    fs.writeFileSync(path,raw);
  }
  const common=dirname(dir);
  fs.renameSync(common,common+".old");
  fs.cpSync(common+".old",common,{recursive:true});
  assert.notEqual(run("second",preview).status,"READY");
  fs.renameSync(common,common+".copy");
  fs.renameSync(common+".old",common);
  assert.deepEqual(run("second",command(fresh.value)),fresh);
  assert.deepEqual(run("second",command(fresh.value)),fresh);
  assert.equal(localRevisionSource(root).read().state.version,42);
});
