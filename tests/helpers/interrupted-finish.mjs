import assert from "node:assert/strict";
import fs,{cpSync,readFileSync,readdirSync,renameSync} from "node:fs";
import {syncBuiltinESMExports} from "node:module";
import {execFileSync} from "node:child_process";
import {join} from "node:path";
import {clones} from "./core-clones.mjs";
import {call,ready} from "./core-public.mjs";

export const confirmation=digest=>({mode:"apply",digest,confirm:true,copiesStopped:true,originalFilesConfirmed:true});

// Реальная запись через установленную библиотеку. Теряем ответ после
// публикации конкретной версии журнала, до первой замены в OpenSpec.
export async function interruptedFinish(t,{phase="writing",expired=true,multi=false,linked=false,authorize,beforeCommit}={}) {
  const f=await clones(t,{registry:"local",exclusivity:"task"});
  const {root,git,commit,put,id,unit,request,pkg,env}=f;
  if(authorize) f.options.extensions=pkg.createExtensions({
    modules:[{kind:"report",id:"guard",version:"1",apiVersion:1,capabilities:["summarize"],invoke:authorize}],
    bindings:[{id:"guard",action:"recover",capability:"summarize"}]
  });
  if(linked) {
    const main=join(env.HOME,"main");
    renameSync(root,main);
    execFileSync("git",["worktree","add","--quiet","--detach",root],{cwd:main,env});
  }
  if(multi) {
    const schema={name:"team",version:1,description:"Work",artifacts:[
      {id:"list",description:"Work",generates:"work/*.md",template:"list.md",requires:[]}
    ],apply:{requires:["list"],tracks:"work/*.md"}};
    put("openspec/config.yaml","schema: team\n");
    put("openspec/schemas/team/schema.yaml",JSON.stringify(schema));
    put("openspec/schemas/team/templates/list.md","## Work\n");
    put(f.path+".openspec.yaml","schema: team\nskip_specs: true\n");
    request.graph.units.push({id:"T-02",kind:"stage",paths:["src/b"],criterion:"Other"});
    for(const entry of request.graph.units) {
      entry.sourcePath="work/"+entry.id+".md";
      put(f.path+entry.sourcePath,"- [ ] "+entry.id+" Implement API\n");
    }
  }
  const now=Date.now();
  const clockMock=expired && t.mock.method(Date,"now",()=>now-3600000);
  const api=f.open();
  const draft=await call(api,request);
  const active=await call(api,{action:"activate",id,expected:draft.stamp});
  let start=active.stamp;
  if(multi) {
    // Завершение из другого дерева ещё не попало в исходное. Следующий
    // finish должен перенести и эту отметку, поэтому замены будет две.
    git("add","openspec");
    commit("-qm","Save task lists");
    const previous=join(env.HOME,"previous");
    git("worktree","add","--quiet","--detach",previous);
    const other=pkg.createPlanStageCore({...f.clients[1],root:previous,finishFacts:{criteria:{"T-02":true}}});
    const step={id,unit:"T-02",expected:start};
    await call(other,{...step,action:"claim"});
    const started=await call(other,{...step,action:"begin"});
    ({stamp:start}=await call(other,{...step,action:"finish",expected:started.stamp}));
  }
  const {lease}=await call(api,{action:"claim",id,unit,expected:start});
  const begun=await call(api,{action:"begin",id,unit,expected:start});
  put("src/a","first change\n");
  beforeCommit?.(f);
  git("add","openspec","src/a");
  commit("-qm","Save work before finish");
  const sibling=join(env.HOME,"sibling");
  git("worktree","add","--quiet","--detach",sibling);
  const original=readFileSync(join(root,f.path,"tasks.md"),"utf8");
  const expected=begun.stamp;
  const finish={action:"finish",id,unit,expected};
  const {operationId,digest,confirmation:approved,result}=ready(await api.preview(finish));
  const key={operationId,digest,expected};
  const {generation,revision,project,store}=expected;
  const witness={version:1,project,store,id,generation,revision,unit,operationId,digest,root,
    storePath:root,gitDir:git("rev-parse","--absolute-git-dir"),
    gitCommonDir:git("rev-parse","--path-format=absolute","--git-common-dir"),head:git("rev-parse","HEAD"),result,revoked:false};
  const base=git("rev-parse","--path-format=absolute","--git-common-dir");
  const name=readdirSync(base).find(file=>/^planstage-core-[a-f0-9]{64}$/.test(file));
  const dir=join(base,name),anchor=dir+".registered",clock=join(dir,"clock"),journal=join(dir,"project.json");
  const bytes=()=>[journal,clock,anchor].map(file=>readFileSync(file));
  const load=()=>JSON.parse(readFileSync(journal));
  const pending=()=>Object.values(load().state.plan).find(row=>row.request.operationId===operationId);
  const rename=fs.renameSync;
  let interrupted=false;
  try {
    fs.renameSync=(from,to)=>{
      rename(from,to);
      if(to!==journal) return;
      const row=pending();
      if(row?.phase==="pending" && (row.localPhase??"pending")===phase) {
        interrupted=true;
        throw Error("interrupted");
      }
    };
    syncBuiltinESMExports();
    const lost=await api.apply({...finish,...key,confirmation:approved});
    assert.equal(lost.status,"UNKNOWN",JSON.stringify(lost.reasons));
    assert.deepEqual(lost.recovery,key);
  } finally {
    fs.renameSync=rename;
    syncBuiltinESMExports();
    if(clockMock) clockMock.mock.restore();
  }
  assert.ok(interrupted);
  assert.equal(lease.expiresAt<=Date.now(),expired);
  assert.equal(pending().events[0].result,witness.result);
  assert.equal(readFileSync(join(root,f.path,"tasks.md"),"utf8"),original);
  const old=join(env.HOME,"old-git");
  renameSync(base,old);
  cpSync(old,base,{recursive:true});
  const options={...f.options,actor:{...f.options.actor,session:"after-restart"},finishWitness:()=>witness};
  const preview=(extra={})=>pkg.recoverLocalFinish({...options,...extra},{mode:"preview"});
  const apply=(view,extra={})=>pkg.recoverLocalFinish({...options,...extra},confirmation(view.digest));
  return {...f,originalClient:api,original,begun,lease,options,witness,key,dir,journal,anchor,clock,sibling,bytes,load,pending,preview,apply};
}
