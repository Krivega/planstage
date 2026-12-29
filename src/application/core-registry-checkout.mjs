import {createHash} from "node:crypto";
import {constants,lstatSync,readdirSync,readFileSync,readlinkSync,realpathSync} from "node:fs";
import {dirname,join,resolve} from "node:path";
import {pathParts,safe,stat} from "../config/roots.mjs";
import {git} from "../git/snapshot.mjs";
import {digest} from "../kernel/hash.mjs";

/** @import { RegistryClientCommand, RegistryClientResult } from "../kernel/registry-client-types.js" */

const decoder=new TextDecoder("utf8",{fatal:true,ignoreBOM:true});
const mismatch=Symbol();
function check(ok) {
  if(!ok) throw mismatch;
}

function read(root,...args) {
  // В режиме sparse checkout Git может сам убрать skip-worktree из
  // представления индекса, если файл лежит на диске.
  return decoder.decode(git(root,["-c","core.fsmonitor=false","-c","core.hooksPath=/dev/null",
    "-c","core.sparseCheckout=false","-c","core.untrackedCache=false","-c","core.excludesFile=/dev/null",...args],
    {PATH:"/usr/bin:/bin"},{strict:true}));
}

function physical(path) {
  const info=lstatSync(path,{bigint:true});
  check(info.isDirectory() && realpathSync(path)===path);
  return digest([path,String(info.dev),String(info.ino),String(info.birthtimeNs)]);
}

function pointer(dir,name,prefix="") {
  const path=join(dir,name);
  check(lstatSync(path).isFile());
  const value=decoder.decode(readFileSync(path)).trimEnd();
  check(value.startsWith(prefix) && value.length>prefix.length);
  return resolve(dir,value.slice(prefix.length));
}

// Сначала просим Git прочитать только сам файл вне проекта. Не даём
// настройкам клона подключить другие файлы или определить источник объектов.
function checkConfig(path) {
  check(lstatSync(path).isFile());
  const keys=read("/","config","--file",path,"--no-includes","--name-only","--list","-z").split("\0");
  check(!keys.some(key=>/^(?:include(?:if)?\.|filter\.|extensions\.partialclone$|remote\..*\.promisor$|core\.worktree$)/is.test(key)));
}

// Та же физическая привязка, что в локальном списке. Доверенный Git
// должен независимо подтвердить обе стороны ссылки worktree.
function binding(root) {
  const work=physical(root);
  const marker=join(root,".git");
  let dir=marker,common=marker;
  if(!lstatSync(marker).isDirectory()) {
    dir=pointer(root,".git","gitdir: ");
    common=dirname(dirname(dir));
    check(dirname(dir)===join(common,"worktrees") && join(dirname(common),".git")===common &&
      pointer(dir,"gitdir")===marker && pointer(dir,"commondir")===common);
  }
  const value={sourceId:physical(common),root:work,git:physical(dir)};
  // При чтении split index Git меняет mtime общей части даже без optional locks.
  check(!readdirSync(dir).some(name=>name.startsWith("sharedindex.")));
  checkConfig(join(common,"config"));
  const config=join(dir,"config.worktree");
  if(stat(config)) checkConfig(config);
  const index=join(dir,"index"), info=lstatSync(index,{bigint:true});
  check(info.isFile() && !stat(join(dir,"index.lock")));
  const [top,actual,base,head,end,...extra]=read(root,"rev-parse","--show-toplevel","--absolute-git-dir",
    "--path-format=absolute","--git-common-dir","HEAD^{commit}").split("\n");
  check(top===root && actual===dir && base===common && end==="" && !extra.length && /^[a-f0-9]{40}$/.test(head));
  return {value:{...value,head},index:[index,info]};
}

// Не полагаемся на stat-кеш индекса и не просим Git применять атрибуты
// или clean-фильтры. Ссылку вне материалов сравниваем как объект Git.
function checkBlob(root,path,mode,id,materials) {
  const parts=pathParts(path), name=parts.pop();
  const file=join(parts.length?safe(root,parts.join("/")):root,name);
  const info=lstatSync(file,{bigint:true,throwIfNoEntry:false});
  const link=mode==="120000";
  check(info?.nlink===1n && (link ? info.isSymbolicLink() && !path.startsWith(materials+"/") &&
    path!==materials && !materials.startsWith(path+"/") :
    info.isFile() && mode===((info.mode&0o100n)?"100755":"100644")));
  const bytes=link ? readlinkSync(file,{encoding:"buffer"}) :
    readFileSync(file,{flag:constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK});
  check(createHash("sha1").update("blob "+bytes.length+"\0").update(bytes).digest("hex")===id);
  return {file,info};
}

// Даже ls-files --others без исключений пропускает вложенный .git.
function checkMaterials(dir,tracked,directories) {
  const info=lstatSync(dir,{bigint:true});
  check(info.isDirectory());
  directories.set(dir,info);
  for(const entry of readdirSync(dir,{encoding:"buffer",withFileTypes:true})) {
    const file=join(dir,decoder.decode(entry.name));
    if(entry.isDirectory()) checkMaterials(file,tracked,directories);
    else check(entry.isFile() && tracked.has(file));
  }
}

function unchanged(files) {
  for(const [file,info] of files) {
    const after=lstatSync(file,{bigint:true});
    check(info.ino===after.ino && info.dev===after.dev && info.ctimeNs===after.ctimeNs);
  }
}

function clean(root,head,materials) {
  const entries=()=>read(root,"ls-files","--stage","-v","-z");
  const before=entries();
  const tree=read(root,"ls-tree","-rz","--full-tree",head).split("\0");
  const index=before.split("\0"), tracked=new Map();
  check(tree.length===index.length && tree.pop()==="" && index.pop()==="");
  for(const [i,row] of tree.entries()) {
    const at=row.indexOf("\t"),path=row.slice(at+1);
    const [mode,type,id]=row.slice(0,at).split(" ");
    check(at>0 && type==="blob" && index[i]==="H "+mode+" "+id+" 0\t"+path);
    const {file,info}=checkBlob(root,path,mode,id,materials);
    tracked.set(file,info);
  }
  const dir=safe(root,materials), directories=new Map();
  if(stat(dir)) checkMaterials(dir,tracked,directories);
  check(!read(root,"ls-files","--others","-z","--exclude-standard"));
  unchanged(tracked);
  // Повторный обход большого дерева тоже занимает время. Сверяем
  // состав каталогов и индекс после него и проверки привязки.
  return ()=>{
    check(entries()===before && !read(root,"ls-files","--others","-z","--exclude-standard"));
    if(directories.size) unchanged(directories);
    else check(!stat(safe(root,materials)));
  };
}

/**
 * @param {string} root
 * @param {RegistryClientCommand} command Команда после validateCommand.
 * @returns {RegistryClientResult<{sourceId:string,root:string,git:string,head:string}>}
 */
export function checkCheckout(root,command) {
  try {
    const {action,key,subject}=command;
    check((action==="begin" || action==="finish") && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key.id));
    const path="openspec/changes/"+key.id;
    const {value,index}=binding(root);
    const onBranch=()=>read(root,"symbolic-ref","-q","HEAD")==="refs/heads/"+subject.branch+"\n";
    if(action==="begin") {
      check(subject.head===value.head && onBranch());
      check(read(root,"ls-tree","-z",value.head,"--",path)==="040000 tree "+subject.materials+"\t"+path+"\0");
    } else check(subject.sha===value.head);
    const verify=clean(root,value.head,path);
    check(digest(binding(root).value)===digest(value) && (action!=="begin" || onBranch()));
    verify();
    unchanged([index]);
    return {status:"READY",value};
  } catch(error) {
    return error===mismatch ? {status:"BLOCKED",reasons:[{code:"CHECKOUT_MISMATCH"}]} :
      {status:"UNKNOWN",reasons:[{code:"CHECKOUT_UNAVAILABLE"}]};
  }
}
