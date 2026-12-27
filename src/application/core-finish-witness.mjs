import {closeSync,constants,fstatSync,lstatSync,openSync,readFileSync,realpathSync} from "node:fs";
import {dirname,isAbsolute,join,resolve} from "node:path";
import {stat} from "../config/roots.mjs";

function requireWitness(valid) {
  if(!valid) throw Error("FINISH_WITNESS_UNAVAILABLE");
}

// JSON.parse сохраняет последнее значение повторного ключа. В плоском
// объекте число строковых токенов перед двоеточием равно числу полей.
// Учитываем экранирование внутри строк, в том числе в именах ключей.
export function flatObject(raw) {
  const value=JSON.parse(raw);
  requireWitness(value && typeof value==="object" && !Array.isArray(value) &&
    Object.values(value).every(field=>typeof field!=="object"));
  let count=0;
  for(const [,colon] of raw.matchAll(/"(?:[^"\\]|\\.)*"\s*(:?)/g)) if(colon) count++;
  requireWitness(count===Object.keys(value).length);
  return value;
}

function inspect(path,root,store) {
  requireWitness(isAbsolute(path) && resolve(path)===path && realpathSync(path)===path);
  for(let dir=dirname(path);;dir=dirname(dir)) {
    requireWitness(dir!==root && dir!==store && !stat(join(dir,".git")) &&
      !(stat(join(dir,"HEAD")) && (stat(join(dir,"objects")) || stat(join(dir,"commondir")))));
    if(dirname(dir)===dir) break;
  }
  const file=lstatSync(path,{bigint:true});
  requireWitness(file.isFile() && file.nlink===1n && process.getuid &&
    file.uid===BigInt(process.getuid()) && [0o400,0o600].includes(Number(file.mode)&0o7777));
  return file;
}

function same(file,other) {
  requireWitness(file.dev===other.dev && file.ino===other.ino && file.ctimeNs===other.ctimeNs &&
    file.size===other.size && file.mode===other.mode && file.uid===other.uid && file.nlink===other.nlink);
}

// Читаем заново при каждой сверке. Ошибка ОС или парсера может содержать
// адрес либо фрагмент закрытого документа, поэтому наружу отдаём только код.
export function finishWitnessFile(path,root,store) {
  return ()=>{
    try {
      const file=inspect(path,root,store);
      const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      try {
        same(file,fstatSync(fd,{bigint:true}));
        const raw=new TextDecoder("utf8",{fatal:true,ignoreBOM:true}).decode(readFileSync(fd));
        same(file,inspect(path,root,store));
        const value=flatObject(raw);
        requireWitness(value.version===1);
        return value;
      } finally {closeSync(fd);}
    } catch {throw Error("FINISH_WITNESS_UNAVAILABLE");}
  };
}
