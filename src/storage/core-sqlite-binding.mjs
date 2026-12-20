import {randomUUID} from "node:crypto";
import {lstatSync,mkdirSync,readFileSync,realpathSync,renameSync} from "node:fs";
import {homedir} from "node:os";
import {dirname,isAbsolute,join,relative,resolve,sep} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {stat} from "../config/roots.mjs";
import {digest,failure} from "../kernel/hash.mjs";
import {configPath,parseProjectHeader} from "../kernel/project.mjs";
import {CoreRefusal} from "../kernel/refusal.mjs";
import {claim,durable,syncDirectory} from "./git-files.mjs";
import {read} from "./transactions.mjs";

export function check(value,code="SOURCE_MISMATCH",status="BLOCKED") {
  if(!value) throw new CoreRefusal(failure(code,status),code);
}
export const known=value=>check(value,"SOURCE_UNCONFIRMED","UNKNOWN");
export const same=(a,b)=>digest(a)===digest(b);

export function scope(root) {
  check(isAbsolute(root)&&realpathSync(root)===root);
  const raw=read(root,configPath);
  known(raw!==null);
  return {project:parseProjectHeader(raw).project,store:"main"};
}

function contains(parent,path) {
  const part=relative(parent,path);
  return !isAbsolute(part)&&part!==".."&&!part.startsWith(".."+sep);
}

export function outside(path,root) {
  check(isAbsolute(path)&&resolve(path)===path&&!contains(root,path));
  for(let dir=path;;dir=dirname(dir)) {
    if(stat(dir)) {
      check(realpathSync(dir)===dir);
      check(!stat(join(dir,".git"))&&!stat(join(dir,configPath)));
    }
    if(dirname(dir)===dir) break;
  }
}

export function privatePath(path,directory=false) {
  const file=lstatSync(path,{bigint:true});
  check(realpathSync(path)===path&&(directory?file.isDirectory():file.isFile()&&file.nlink===1n));
  if(process.platform!=="win32")
    check(Number(file.uid)===process.getuid()&&(Number(file.mode)&0o777)===(directory?0o700:0o600));
  return [file.dev,file.ino,file.birthtimeNs].map(String);
}

const locations=new WeakMap();
export function separate(binding,directory,key) {
  const host=locations.get(binding);
  if(host) check(same(host.key,key)&&!contains(directory,host.path)&&!contains(host.path,directory));
}

/** @param {string} root @returns {import("../kernel/types.js").TrustedBinding} */
export function sqliteBinding(root) {
  const key=scope(root);
  const home=process.env.XDG_STATE_HOME||join(homedir(),".local","state");
  const path=join(home,"planstage","sqlite",digest(key));
  const file=join(path,"binding.json"),anchor=path+".registered";
  function load() {
    privatePath(path,true);
    if(!stat(file)&&!stat(anchor)) return null;
    privatePath(anchor);
    privatePath(file);
    const row=JSON.parse(readFileSync(file,"utf8"));
    known(row&&digest(row.key)===readFileSync(anchor,"utf8")&&digest(row.record)===row.checksum);
    check(same(row.key,key)&&row.record.project===key.project&&row.record.store===key.store);
    return row.record;
  }
  function save(record) {
    privatePath(path,true);
    const temp=join(path,randomUUID());
    durable(temp,JSON.stringify({key,record,checksum:digest(record)}));
    renameSync(temp,file);
    syncDirectory(path);
  }
  const binding={
    async exclusive(run) {
      outside(path,root);
      mkdirSync(path,{recursive:true,mode:0o700});
      privatePath(path,true);
      let release;
      for(let i=0;!release;i++) {
        try {release=claim(path,{atomicRelease:true});}
        catch(error) {
          // Владелец мог освободить каталог между stat и чтением имён.
          const released=error.code==="ENOENT" && error.syscall==="scandir" && error.path===join(path,"lock");
          if(i>=80||(!released&&!["ENOTEMPTY","EEXIST","EPERM","EACCES"].includes(error.code))) throw error;
          await delay(25);
        }
      }
      try {return await run();} finally {release();}
    },
    exclusiveSync(run) {
      privatePath(path,true);
      const release=claim(path,{atomicRelease:true});
      try {return run();} finally {release();}
    },
    read:load,
    install(record) {
      const current=load();
      if(!current) {
        known(record.installing);
        durable(anchor,digest(key));
        syncDirectory(dirname(anchor));
      } else {
        for(const field of ["project","store","address","generation","id"]) check(record[field]===current[field]);
        known(!current.pending&&!!current.installing!==!!record.installing);
      }
      save(record);
    },
    intent(pending) {
      const row=load();
      known(row&&!row.pending&&!row.installing);
      save({...row,pending});
    },
    confirm(point) {
      const {pending,...row}=load();
      known(same(pending,point));
      save({...row,point});
    }
  };
  locations.set(binding,{path,key});
  return binding;
}
