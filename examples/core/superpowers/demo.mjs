import {execFileSync} from "node:child_process";
import {cpSync,mkdtempSync,readFileSync,realpathSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createInterface} from "node:readline";
import {connectDesign} from "./design.mjs";

const input=createInterface({input:process.stdin});
const answers=input[Symbol.asyncIterator]();
async function confirm(question,word) {
  console.error(question+" Для подтверждения введите «"+word+"».");
  return (await answers.next()).value===word;
}
function ready(result) {
  if(result.status!=="READY") throw Error(JSON.stringify(result.reasons));
  return result;
}
async function run(root) {
  execFileSync("git",["init","-q"],{cwd:root,env:{
    PATH:process.env.PATH,HOME:root,GIT_CONFIG_NOSYSTEM:"1",GIT_ALLOW_PROTOCOL:""
  }});
  cpSync(new URL("../spec-driven/",import.meta.url),root,{recursive:true});
  const read=name=>readFileSync(join(root,name),"utf8");
  const attach={...JSON.parse(read("attach.json")),action:"attach"};
  const {id}=attach;
  const api=connectDesign(root);
  async function save(request,view) {
    const {operationId,digest,diff}=view;
    console.error(JSON.stringify({request,operationId,digest,diff},null,2));
    if(!await confirm("Записать "+request.action+" во временный проект?","записать")) return;
    return ready(await api.apply({...request,operationId,digest}));
  }
  const draft=await save(attach,ready(await api.preview(attach)));
  if(!draft) return {plan:null};
  const activate={id,action:"activate",expected:draft.stamp};
  const design=read("openspec/changes/"+id+"/design.md");
  const view=ready(await api.preview(activate));
  console.error(design,view.scope.target);
  await save(activate,view);
  return {plan:ready(await api.read({action:"status",id})).plan.status};
}

const root=realpathSync(mkdtempSync(join(tmpdir(),"planstage-design-")));
try {
  console.log(JSON.stringify(await run(root)));
} finally {
  input.close();
  rmSync(root,{recursive:true,force:true});
}
