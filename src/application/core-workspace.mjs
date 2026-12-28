import {constants,lstatSync,readFileSync,readdirSync,readlinkSync,realpathSync} from "node:fs";
import {createHash} from "node:crypto";
import {hostname} from "node:os";
import {join} from "node:path";
import {git,requireRoot} from "../git/snapshot.mjs";
import {pathParts,safe,stat} from "../config/roots.mjs";
import {digest,sha256} from "../kernel/hash.mjs";
import {fileIdentity,requireChange} from "./core-change-files.mjs";

const decoder=new TextDecoder("utf8",{fatal:true,ignoreBOM:true});
export const privatePath=path=>/^\.planstage\/local-core(?:\.registered|\/|$)/.test(path);

export function workspaceOrigin(root,workspace) {
  const identity=path=>{
    const row=stat(path);
    return row?[row.dev,row.ino]:null;
  };
  return digest([root,workspace,identity(root),identity(join(root,".git"))]);
}

// Workspace удостоверяет клиент. Дополнительно отличаем пересоздание
// клона на том же месте. Один адрес или номера inode без workspace
// не дают права пропускать сверку результата другой рабочей копии.
export function finishOrigin({root,store},workspace) {
  if(!workspace) return null;
  const marker=join(root,".git");
  const paths=[root,marker];
  if(store!==root) paths.push(store);
  const files=[];
  for(const path of paths) {
    const row=lstatSync(path,{bigint:true,throwIfNoEntry:false});
    if(!row && path===marker) {
      files.push([path,null]);
      continue;
    }
    if(!row || row.isSymbolicLink() || !row.ino) return null;
    files.push([path,String(row.dev),String(row.ino),String(row.birthtimeNs)]);
  }
  return digest({workspace,host:hostname(),files});
}

// Храним отпечатки, а не содержимое файлов. Читаем индекс напрямую
// через plumbing Git, без git add, фильтров содержимого и обновления индекса.
export function workSnapshot(root,paths=[],pathsComplete=true) {
  return snapshot(root,paths,pathsComplete);
}

// Сверять полученный результат нужно и после переноса между клонами,
// когда путь уже попал в индекс или коммит. Не учитывать в результате
// служебные отметки, сеанс, ветку и стадию индекса.
export function resultFingerprint(root,paths,progress) {
  return snapshot(root,paths??[],Boolean(paths?.length),new Set(progress));
}

export function resultRows(files,progress) {
  return files.filter(([path])=>!progress.has(path))
    .map(([path,mode,hash])=>[path,mode&0o111,hash]).sort(([a],[b])=>a<b?-1:1);
}

export function inspectResult(root,paths,progress) {
  return snapshot(root,paths,true,new Set(progress),{details:true});
}

// Проверяем Git без status, хуков и фильтров. Сравнение объектов с
// рабочими байтами обнаруживает и изменения, скрытые флагами индекса.
export function committedWork(root,paths,progress=[]) {
  return snapshot(root,paths??[],false,undefined,{committed:true,marks:new Set(progress)});
}

// Блокировка режима живёт в самом корне. После аварии claim переносит
// прежний пустой токен в отдельный каталог с тем же именем владельца.
function modeToken(root,path) {
  const [dir,name,...rest]=path.split("/");
  if(!name || rest.length || !/^[0-9a-f]{64}-[0-9]+-[0-9a-f-]{36}$/.test(name)) return false;
  if(dir!=="planstage-core-mode-lock" && dir!==".abandoned-"+name && !/^\.lock-[0-9a-f-]{36}$/.test(dir)) return false;
  const file=stat(safe(root,path));
  return file?.isFile() && file.nlink===1 && file.size===0 && (!process.getuid || file.uid===process.getuid());
}

// Только при сверке всего коммита: ссылка вне области результата —
// самостоятельный объект Git. Не разрешаем её ни в одном родителе.
function outsideScope(path,paths,marks) {
  return paths.length>0 && [...paths,...marks].every(other=>
    path!==other && !path.startsWith(other+"/") && !other.startsWith(path+"/"));
}

function linkPath(root,path) {
  const parts=pathParts(path),name=parts.pop();
  return join(parts.length?safe(root,parts.join("/")):root,name);
}

function linkIdentity(row) {
  requireChange(row.isSymbolicLink() && row.nlink===1n && row.ino && row.birthtimeNs>0n,"WORKSPACE_CHANGED");
  return digest([row.dev,row.ino,row.birthtimeNs,row.ctimeNs].map(String));
}

function gitState(root) {
  requireRoot(root,true);
  const read=(...args)=>decoder.decode(git(root,["-c","core.fsmonitor=false",...args],{},{strict:true}));
  const ref=(...args)=>{
    try {return read(...args).trim();}
    catch(error) {if(error.status!==1) throw error;return null;}
  };
  const branch=ref("symbolic-ref","-q","HEAD");
  const head=ref("rev-parse","--verify","--quiet","HEAD^{commit}");
  requireChange(head||branch,"GIT_HEAD");
  return {head,branch,read};
}

const staged=read=>read("ls-files","--stage","-z");
const others=read=>read("ls-files","--others","--exclude-standard","-z");

// В связанной рабочей копии файл .git можно переписать без замены inode.
const safePointer=Boolean(constants.O_NOFOLLOW && constants.O_NONBLOCK);
function listingOrigin(root,marker) {
  if(marker.isDirectory()) return workspaceOrigin(root,null);
  requireChange(marker.isFile() && safePointer,"GIT_ROOT");
  const flag=constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK;
  return workspaceOrigin(root,sha256(readFileSync(join(root,".git"),{flag})));
}

function gitListing(root) {
  requireChange(root===realpathSync(root),"WORKSPACE_CHANGED");
  const marker=stat(join(root,".git"));
  requireChange(marker&&!marker.isSymbolicLink(),"GIT_ROOT");
  const {head,branch,read}=gitState(root);
  const origin=listingOrigin(root,marker);
  return {head,branch,origin,staged:staged(read),others:others(read)};
}

// Группа живёт внутри одного синхронного расчёта. Разделяем только перечни
// Git, содержимое и конфликты проверяет каждый снимок в своей области.
export function resultGroup() {
  let directory,listing,uses=0;
  return {
    fingerprint(root,paths,progress) {
      if(!listing) {
        const marker=stat(join(root,".git"));
        if(!marker || marker.isFile() && !safePointer) return resultFingerprint(root,paths,progress);
        directory=root;
        listing=gitListing(root);
      }
      requireChange(root===directory,"WORKSPACE_CHANGED");
      uses++;
      return snapshot(root,paths??[],Boolean(paths?.length),new Set(progress),{listing});
    },
    current() {
      if(uses<2) return true;
      try {
        const after=gitListing(directory);
        return Object.keys(listing).every(key=>listing[key]===after[key]);
      } catch {return false;}
    }
  };
}

function snapshot(root,paths,pathsComplete,progress,{details=false,committed=false,marks,listing}={}) {
  requireChange(root===realpathSync(root),"WORKSPACE_CHANGED");
  const index=[],working=[],untracked=[],deleted=[],identities=[];
  const files=new Set(),tracked=new Set(),objects=new Map();
  const wholeTree=!pathsComplete || !paths.length;
  const includes=path=>!privatePath(path)&&(wholeTree||paths.some(p=>path===p||path.startsWith(p+"/")));
  let head=null,branch=null;
  const marker=stat(join(root,".git"));
  if(listing) requireChange(marker && listing.origin===listingOrigin(root,marker),"WORKSPACE_CHANGED");
  if(marker) {
    requireChange(!marker.isSymbolicLink(),"GIT_ROOT");
    const state=listing??gitState(root);
    ({branch,head}=state);
    const {read}=state;
    if(committed) {
      requireChange(head && read("ls-files","-v","-z").split("\0").every(row=>!row || row.startsWith("H ")),"INDEX_CONFLICT");
      for(const row of read("ls-tree","-rz","--full-tree",head).split("\0")) {
        if(!row) continue;
        const at=row.indexOf("\t"),path=row.slice(at+1);
        const [mode,type,id]=row.slice(0,at).split(" ");
        const allowed=["100644","100755"].includes(mode) ||
          mode==="120000" && outsideScope(path,paths,marks);
        requireChange(at>0 && !privatePath(path) && type==="blob" && allowed,"INDEX_CONFLICT");
        objects.set(path,{mode,id});
      }
    }
    for(const entry of (listing?.staged??staged(read)).split("\0")) {
      if(!entry) continue;
      const at=entry.indexOf("\t"),path=entry.slice(at+1);
      if(details) requireChange(!paths.some(p=>p.startsWith(path+"/")),"INDEX_CONFLICT");
      if(committed) {
        const object=objects.get(path);
        requireChange(object && entry===object.mode+" "+object.id+" 0\t"+path,"INDEX_CONFLICT");
      }
      if(!includes(path)) continue;
      requireChange(at>0 && entry.slice(0,at).endsWith(" 0"),"INDEX_CONFLICT",
        "Разрешите конфликт в индексе и повторите сверку: "+path);
      index.push(entry);
      tracked.add(path);
      files.add(path);
    }
    for(const path of (listing?.others??others(read)).split("\0"))
      if(path && includes(path) && !(committed && modeToken(root,path))) files.add(path);
  }
  function visit(path) {
    if(privatePath(path) || path===".git") return;
    const target=safe(root,path),info=stat(target);
    if(info?.isDirectory()) {
      const entries=details?readdirSync(target,{encoding:"buffer"}).map(name=>decoder.decode(name)):readdirSync(target);
      for(const child of entries) visit(path+"/"+child);
    }
    else if(info) files.add(path);
  }
  // Git не перечисляет игнорируемые файлы. Явно заявленные пути
  // обходим и при расширении проверки до всего дерева.
  const explicit=!marker && wholeTree?readdirSync(root):paths;
  for(const path of explicit) visit(path);
  for(const path of [...files].sort()) {
    const object=objects.get(path),link=object?.mode==="120000";
    const file=link?linkPath(root,path):safe(root,path),info=stat(file);
    if(!info) deleted.push(path);
    else {
      requireChange(link?info.isSymbolicLink():info.isFile(),"WORKSPACE_FILE",path);
      const identify=link?linkIdentity:fileIdentity;
      const identity=committed && identify(lstatSync(file,{bigint:true}));
      const bytes=link?readlinkSync(file,{encoding:"buffer"}):readFileSync(file);
      if(committed) {
        requireChange(identify(lstatSync(file,{bigint:true}))===identity,"WORKSPACE_CHANGED");
        identities.push([path,identity]);
        requireChange(object && info.nlink===1 && (link || (info.mode&0o100)===(parseInt(object.mode,8)&0o100)) &&
          createHash(object.id.length===40?"sha1":"sha256").update("blob "+bytes.length+"\0").update(bytes).digest("hex")===object.id,
          "WORKSPACE_CHANGED");
      }
      (tracked.has(path)?working:untracked).push([path,info.mode,sha256(bytes)]);
    }
  }
  if(committed) requireChange(head && !deleted.length && !untracked.length && tracked.size===objects.size,"WORKSPACE_CHANGED");
  if(progress) {
    const rows=resultRows([...working,...untracked],progress);
    if(details) return {head,index,rows};
    return digest(rows);
  }
  const work={head,branch,index:digest(index),working:digest(working),untracked:digest(untracked),deleted:digest(deleted)};
  if(!committed) return work;
  // Та же область и те же исключения, что у unitFingerprint, по байтам
  // уже сверенного снимка. Повторное чтение могло бы увидеть другие файлы.
  const scoped=paths.length?working.filter(([path])=>paths.some(p=>path===p||path.startsWith(p+"/"))):working;
  return {...work,identities:digest(identities),result:digest(resultRows(scoped,marks))};
}

// Неполная область включает всю копию. Ошибка чтения участвует в том же
// просмотре, что и успешный снимок, чтобы можно было освободить резерв.
export function inspectWorkspace(root,scope) {
  try {
    return {status:"READY",value:workSnapshot(root,scope.paths,scope.pathsComplete===true)};
  } catch(error) {
    return error.result??{status:"UNKNOWN",reasons:[{code:"WORKSPACE_UNAVAILABLE",
      message:"Восстановите доступ к рабочей копии и повторите сверку"}]};
  }
}
