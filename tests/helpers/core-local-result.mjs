import {mkdtempSync,realpathSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {catalog,call,ready} from "./core-public.mjs";
import {installedModule} from "./openspec.mjs";
import {temp} from "./packed.mjs";

const server="git.example.invalid",project="store";
const coordination={registry:"local",exclusivity:"task"};
const stage=(id,dependsOn=[])=>({id,kind:"stage",criterion:"Works",paths:["src/"+id.toLowerCase()],dependsOn});
const scenarios=["read","write"];

export function manualReport(performer,selected=scenarios) {
  return {passed:true,complete:true,observed:"Stored value returned",artifact:"check.log",limitations:"local",
    procedure:"Read and write a catalog entry",performer,selected:selected.length,executed:selected.length,skipped:0,failed:0,
    cases:selected.map(scenario=>({scenario,observed:"OK",passed:true,environment:"local",platform:"node",build:"dev"}))};
}

export async function localResultCase(t,{revisions=1,settings={},checks=[],reviewSource,localActor,multi=false,unchanged=false}={}) {
  const {root:original,git:originGit,commit,put,path,id,request,pkg,open,options}=await catalog(t,{coordination});
  const units=[stage("Base"),stage("Consumer",[{id:"Base",condition:"delivered"}]),stage("Other")];
  const criteria=Object.fromEntries(units.map(u=>[u.id,true]));
  if(multi) {
    const schema={name:"team",version:1,description:"Work",artifacts:[
      {id:"list",description:"Work",generates:"work/*.md",template:"list.md",requires:[]}
    ],apply:{requires:["list"],tracks:"work/*.md"}};
    put("openspec/config.yaml","schema: team\n");
    put("openspec/schemas/team/schema.yaml",JSON.stringify(schema));
    put("openspec/schemas/team/templates/list.md","## Work\n");
    put(path+".openspec.yaml","schema: team\nskip_specs: true\n");
    for(const unit of units) {
      unit.sourcePath="work/"+unit.id.toLowerCase()+".md";
      put(path+unit.sourcePath,"- [ ] "+unit.id+" Implement API\n");
    }
  } else put(path+"tasks.md","## 1. Catalog\n"+units.map(({id},i)=>"- [ ] 1."+(i+1)+" "+id+" Implement API\n").join(""));
  put("src/base/a","original\n");
  Object.assign(request.graph,{units,checks:[{id:"CHECK-Base",type:"manual",unit:"Base",scenarios},...checks],
    settings:{delivery:{strategy:"stage",provider:"gitlab",server,target:"main"},...settings}});
  const delivery={merged:true};
  const deliverySource=pkg.createGitLabObservations({server,project,
    link(input) {return {...input,source:"feature",iid:1,input:delivery.input};},
    merge({source,target,iid,input,materials}) {
      return {server,project,iid,source,target,input,materials,output:delivery.output,head:delivery.targetHead,
        state:delivery.merged?"merged":"opened",author:"alice",method:"merge",reachable:true,preserved:true,
        contentVerified:true,complete:true,revoked:false};
    }});
  const runner=actor=>({version:"1",files:["src/base/a"],targets:[{environment:"local",platform:"node"}],
    run:()=>manualReport(actor.id)});
  const client=(actor,observations=[])=>({actor,deliverySource,reviewSource,runners:{"CHECK-Base":runner(actor)},
    finishFacts:{criteria,observations},evidence:observations,archiveFacts:{required:true}});
  const origin=client(options.actor);
  for(const entry of checks) if(entry.unit==="Other")
    origin.runners[entry.id]={...runner(options.actor),run:()=>manualReport(options.actor.id,entry.scenarios)};
  const api=open(origin);
  const draft=await call(api,request);
  const active=await call(api,{id,action:"activate",expected:draft.stamp});
  const step={id,unit:"Base",expected:active.stamp};
  await call(api,{...step,action:"claim"});
  const began=await call(api,{...step,action:"begin"});
  const {observations}=await call(api,{id,action:"verify",expected:began.stamp});
  const done=await call(open(client(options.actor,observations)),{...step,action:"finish",expected:began.stamp});
  originGit("add",".planstage/core.yaml","openspec","src");
  commit("-qm","Implement Base");
  delivery.targetHead=delivery.output=delivery.input=originGit("rev-parse","HEAD");
  let stamp=done.stamp;
  for(let n=1;n<=revisions;n++) {
    const changed=units.map(u=>u.id==="Other"?{...u,criterion:"Other revision "+n}:u);
    ({stamp}=await call(api,{id,action:"revise",expected:stamp,graph:{units:changed}}));
    originGit("add","openspec");
    commit("-qm","Revise Other "+n);
  }
  const root=realpathSync(mkdtempSync(join(temp,"consumer-")));
  originGit("worktree","add","--quiet","--detach",root);
  if(multi) {
    // В новой копии ещё нет отметки Other. Её перенесёт finish потребителя.
    const other={id,unit:"Other",expected:stamp};
    await call(api,{...other,action:"claim"});
    const started=await call(api,{...other,action:"begin"});
    ({stamp}=await call(api,{...other,action:"finish",expected:started.stamp}));
  }
  const git=(...args)=>originGit("-C",root,...args);
  if(!unchanged) {
    writeFileSync(join(root,"src/base/a"),"local\n");
    git("add","src/base/a");
    git("-c","user.name=Test","-c","user.email=test@example.invalid","commit","-qm","Update Base locally");
  }
  const actor=localActor??{id:"bob",session:"b",workspace:"two"};
  const local=(extra={},observations=[])=>pkg.createPlanStageCore({root,...client(actor,observations),...extra});
  const {createStateClient}=await installedModule("kernel/revisions");
  const {policyProof}=await installedModule("kernel/project");
  const state=createStateClient({root,project,store:"main",coordination,
    policyHash:policyProof(options,{version:4,project,coordination})});
  const {events,status}=ready(await state.inspect(stamp)).value;
  const finish=events.findLast(e=>e.type==="finish" && e.unit==="Base");
  const latest=events.findLast(e=>e.type==="activate" || e.type==="revise");
  const {choice}=ready(await state.snapshot(latest.snapshot)).value;
  const {readTracking}=await installedModule("application/core-root");
  const {bindTasks}=await installedModule("kernel/document");
  const tracked=ready(await readTracking({root},{id,action:"status"},{graphSha256:latest.graphHash})).value;
  const tasks=ready(bindTasks(tracked.tasks,choice.effective.graph)).value;
  const plan={stamp,status,tasks};
  return {root,original,git,path,id,stamp,finish,events,state,plan,delivery,deliverySource,actor,runner,
    criteria,pkg,open:local,api:local()};
}

export async function publicReview(t,config={}) {
  const fixture=await localResultCase(t,config);
  const {open,id,stamp}=fixture;
  const options={};
  const authors=["alice","bob"];
  const localResult={authors:()=>({authors,authorsComplete:true}),review:()=>options.answer};
  const run=await call(open({localResult}),{id,action:"verify",expected:stamp});
  localResult.runId=run.operationId;
  const api=open({localResult},run.observations);
  const request={id,unit:"Base",action:"result-review"};
  const report={verified:true,revoked:false,authors,authorsComplete:true,remarks:[],
    reviewer:{kind:"agent",id:"carol"},expiresAt:"2099-01-01T00:00:00Z",artifact:"reviews/42",reportId:"report-42"};
  const approve=async()=>{
    const {target}=ready(await api.read(request));
    if(!target) throw Error("Нет предмета независимого ревью");
    options.answer={...target,...report};
    return options.answer;
  };
  return {...fixture,api,run,options,localResult,request,report,approve};
}
