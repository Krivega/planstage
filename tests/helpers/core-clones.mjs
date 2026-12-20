import assert from "node:assert/strict";
import {execFileSync,spawnSync} from "node:child_process";
import {mkdtempSync,realpathSync} from "node:fs";
import {join} from "node:path";
import {bin,temp} from "./packed.mjs";
import {catalog} from "./core-public.mjs";

const options=(root,session)=>({root,archiveFacts:{required:true},actor:{id:"alice",workspace:"clone-"+session,session}});

export async function clones(t,coordination) {
  const f=await catalog(t,{coordination});
  const {root,git,pkg}=f;
  git("add",".planstage/core.yaml","openspec");
  git("-c","user.name=t","-c","user.email=t@example.org","commit","-qm","project");
  const home=realpathSync(mkdtempSync(join(temp,"installation ")));
  const directory=join(home,"registry"),peer=join(home,"peer");
  const isolated={HOME:home,XDG_STATE_HOME:join(home,"state"),PLANSTAGE_REGISTRY_DIR:directory};
  for(const [key,value] of Object.entries(isolated)) {
    const prior=process.env[key];
    t.after(()=>{if(prior===undefined) delete process.env[key];else process.env[key]=prior;});
    process.env[key]=value;
  }
  const env={PATH:process.env.PATH,...isolated,GIT_CONFIG_NOSYSTEM:"1",GIT_ALLOW_PROTOCOL:"file"};
  execFileSync("git",["clone","-q","--no-local",root,peer],{env});
  const clients=[options(root,"a"),options(peer,"b")];
  const api=(i,extra)=>pkg.createPlanStageCore({...clients[i],...extra});
  function cli(i,action,input={},extra={},cwd=clients[i].root) {
    const out=spawnSync(process.execPath,[bin,"core",action,"--json"],{
      cwd,env:{...env,...extra},encoding:"utf8",timeout:30000,
      input:action.startsWith("registry-")?"":JSON.stringify(input)
    });
    assert.ok(out.stdout,out.error?.message??out.stderr);
    const result=JSON.parse(out.stdout);
    assert.equal(out.status,({READY:0,BLOCKED:1,UNKNOWN:2})[result.status],out.stdout+out.stderr);
    return result;
  }
  return {...f,api,cli,env,clients,peer,directory,db:join(directory,"registry.sqlite")};
}
