import {realpathSync} from "node:fs";
import {git} from "../git/snapshot.mjs";
import {safe,pathParts} from "../config/roots.mjs";
import {digest,sha256,failure} from "../kernel/hash.mjs";
import {inspectResult,privatePath,resultRows} from "./core-workspace.mjs";

const decoder=new TextDecoder("utf8",{fatal:true,ignoreBOM:true});
const read=(root,...args)=>decoder.decode(git(root,["-c","core.fsmonitor=false",...args],{},{strict:true}));
const oid=id=>typeof id==="string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id);
function check(ok) {
  if(!ok) throw Error("RESULT_FILES_UNKNOWN");
}

export function resultHead(root) {
  const values=read(root,"rev-parse","--is-bare-repository","--show-toplevel",
    "HEAD^{commit}","HEAD^{tree}").split("\n");
  check(values.pop()==="");
  const tree=values.pop(),head=values.pop();
  // Имя каталога между флагом и двумя SHA может содержать перевод строки.
  check(values.shift()==="false" && realpathSync(values.join("\n"))===realpathSync(root));
  check(oid(head) && oid(tree));
  return {head,tree};
}

// Читаем именно Git-объекты, без clean/smudge и преобразований переводов строк.
function blobs(root,ids) {
  const values=new Map();
  if(!ids.size) return values;
  const bytes=git(root,["cat-file","--batch"],{},{strict:true,input:[...ids].join("\n")+"\n"});
  let at=0;
  for(const id of ids) {
    const end=bytes.indexOf(10,at);
    check(end>at);
    const [found,type,length]=bytes.toString("ascii",at,end).split(" ");
    check(found===id && type==="blob" && /^\d+$/.test(length));
    at=end+1+Number(length);
    check(bytes[at]===10);
    values.set(id,sha256(bytes.subarray(end+1,at++)));
  }
  check(at===bytes.length);
  return values;
}

function contents(root,commit,paths) {
  const files=new Map();
  for(const row of read(root,"ls-tree","-rz","--full-tree",commit).split("\0")) {
    if(!row) continue;
    const at=row.indexOf("\t"),path=row.slice(at+1);
    check(at>0 && !paths.some(p=>p.startsWith(path+"/")));
    if(!paths.some(p=>path===p||path.startsWith(p+"/")) || privatePath(path)) continue;
    pathParts(path);
    const [mode,type,id]=row.slice(0,at).split(" ");
    check(type==="blob" && ["100644","100755"].includes(mode) && oid(id) && !files.has(path));
    files.set(path,{mode,id});
  }
  return files;
}

function differences(a,b) {
  const changed=[];
  for(const path of new Set([...a.keys(),...b.keys()])) {
    const before=a.get(path),after=b.get(path);
    if(before?.id!==after?.id || before?.mode!==after?.mode) changed.push(path);
  }
  return changed;
}

export function resultFiles(root,paths,progress,delivery,finish) {
  try {
    const {input,output,targetHead}=delivery;
    check(!delivery.revoked && !delivery.reverted && delivery.preserved!==false);
    check(Array.isArray(paths) && paths.length && new Set(paths).size===paths.length);
    for(const path of paths) {
      check(!privatePath(path));
      safe(root,path);
    }
    const {head,tree}=resultHead(root);
    const commits=[input,output,targetHead,head],snapshots=new Map();
    const ids=[...new Set(commits)];
    check(ids.every(oid));
    // Git может пропустить неизвестный объект. Обязателен весь ответ в том же порядке.
    check(read(root,"rev-parse","--revs-only","--is-shallow-repository","--end-of-options",
      ...ids.map(id=>id+"^{commit}"))===["false",...ids,""].join("\n"));
    for(const id of ids) snapshots.set(id,contents(root,id,paths));
    for(const [a,b] of [[output,targetHead],[targetHead,head]])
      if(a!==b) read(root,"merge-base","--is-ancestor",a,b);
    const local=inspectResult(root,paths,progress);
    const index=[...snapshots.get(head)].map(([path,{mode,id}])=>mode+" "+id+" 0\t"+path);
    check(local.head===head && digest(index.sort())===digest(local.index.sort()));
    const skip=new Set(progress);
    const hashes=blobs(root,new Set([...snapshots.values()].flatMap(files=>[...files.values()].map(f=>f.id))));
    const rows=commits.map(id=>resultRows([...snapshots.get(id)].map(([path,{mode,id}])=>
      [path,parseInt(mode,8),hashes.get(id)]),skip));
    const manifests=rows.map(digest);
    const result=manifests[3];
    check(manifests[0]===finish.result && result===digest(local.rows) && resultHead(root).head===head);
    const changed=new Set(commits.slice(1).flatMap((id,i)=>differences(snapshots.get(commits[i]),snapshots.get(id))));
    return {status:"READY",value:{input,output,targetHead,head,tree,result,manifests,
      paths:[...changed].filter(p=>!skip.has(p)).sort()}};
  } catch {return failure("RESULT_FILES_UNKNOWN","UNKNOWN");}
}
