import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync,
  realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { digest, sha256 } from "../kernel/hash.mjs";
import { claim } from "../storage/git-files.mjs";

const blocked = code => ({status:"BLOCKED",reasons:[{code}]});
const unknown = code => ({status:"UNKNOWN",reasons:[{code}]});
const stat = path => lstatSync(path,{bigint:true,throwIfNoEntry:false});
const identity = info => [info.dev,info.ino,info.birthtimeNs].join("/");
const uid = () => BigInt(process.getuid());
const check = ok => { if (!ok) throw Error("UNTRUSTED_PATH"); };
const mode = info => Number(info.mode & 0o7777n);
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const packageRoot = resolve(import.meta.dirname,"../..");

// Не запускаем git и не читаем содержимое .git. Проверка нужна и при
// повторном обращении, если после открытия дерево стало рабочей копией.
function directories(path) {
  check(["darwin","linux"].includes(process.platform) && constants.O_NOFOLLOW && constants.O_DIRECTORY);
  check(path === resolve(path) && !/[\\\p{Cc}]/u.test(path));
  let current = "/";
  const ids = [];
  for (const part of path.split("/")) {
    check(part.toLowerCase() !== ".git");
    current = join(current,part);
    const info = stat(current);
    check(info?.isDirectory() && (info.uid === uid() || info.uid === 0n));
    check(!(mode(info) & 0o022) || (info.uid === 0n && (mode(info) & 0o1000)));
    check(!stat(join(current,".git")) &&
      !(stat(join(current,"HEAD")) && stat(join(current,"objects")) && stat(join(current,"refs"))));
    ids.push(identity(info));
  }
  check(path === realpathSync(path));
  return ids;
}

function installation() {
  const ids = directories(import.meta.dirname);
  const info = stat(import.meta.filename);
  check(info?.isFile() && info.nlink === 1n && (info.uid === uid() || info.uid === 0n) && !(mode(info) & 0o022));
  return [...ids,identity(info)].join(":");
}

let installed;
try { installed = installation(); } catch { /* Сохраняем отказ до обращения к состоянию. */ }

export function checkInstallation(caller = import.meta.filename) {
  check(installed && installed === installation() && dirname(caller) === import.meta.dirname);
  const info = stat(caller);
  check(info?.isFile() && info.nlink === 1n && (info.uid === uid() || info.uid === 0n) && !(mode(info) & 0o022));
}

function stateDirectory(location) {
  checkInstallation();
  check(location === resolve(location) && location !== "/" && !location.split("/").some(part =>
    [".git","node_modules"].includes(part.toLowerCase())));
  const parent = directories(dirname(location));
  const pkg = identity(stat(packageRoot));
  check(!parent.includes(pkg));
  if (!stat(location)) {
    check(parent.join(":") === directories(dirname(location)).join(":"));
    try { mkdirSync(location,{mode:0o700}); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  const ids = directories(location);
  check(ids.slice(0,-1).join(":") === parent.join(":"));
  const original = stat(location);
  check(!ids.includes(pkg) && !directories(packageRoot).includes(identity(original)));
  function guard() {
    checkInstallation();
    const info = stat(location);
    check(info?.isDirectory() && info.uid === uid() && mode(info) === 0o700 &&
      ids.join(":") === directories(location).join(":"));
  }
  guard();
  return guard;
}

function fileIdentity(info, privateFile) {
  check(info?.isFile() && info.uid === uid() && info.nlink === 1n);
  check(privateFile ? mode(info) === 0o600 : !(mode(info) & 0o022));
  return [identity(info),info.size,info.ctimeNs,info.mtimeNs].join("/");
}

function readFile(path, limit, guard, privateFile) {
  guard();
  const before = stat(path);
  if (!before && privateFile) return {verify:() => { guard(); check(!stat(path)); }};
  const original = fileIdentity(before,privateFile);
  check(before.size <= limit);
  const verify = () => {
    guard();
    check(original === fileIdentity(stat(path),privateFile));
  };
  const fd = openSync(path,flags);
  try {
    const same = () => check(original === fileIdentity(fstatSync(fd,{bigint:true}),privateFile));
    same();
    verify();
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd,bytes,offset,bytes.length-offset,null);
      check(count > 0);
      offset += count;
    }
    same();
    verify();
    return {bytes,verify};
  } finally { closeSync(fd); }
}

export function readProfileFile(path) {
  checkInstallation();
  const parent = directories(dirname(path)).join(":");
  return readFile(path,65536,() => check(parent === directories(dirname(path)).join(":")),false);
}

// Временное имя принадлежит ключу под его блокировкой. После остановки
// владельца повторное открытие удаляет возможную копию закрытых данных.
function discardPending(location,temp,guard) {
  guard();
  const info = stat(temp);
  if (!info) return;
  const original = fileIdentity(info,true);
  const directory = openSync(location,flags | constants.O_DIRECTORY);
  try {
    guard();
    check(identity(fstatSync(directory,{bigint:true})) === identity(stat(location)));
    check(original === fileIdentity(stat(temp),true));
    unlinkSync(temp);
    fsyncSync(directory);
  } finally { closeSync(directory); }
}

function publish(location, path, temp, raw, verify) {
  verify();
  const directory = openSync(location,flags | constants.O_DIRECTORY);
  try {
    const same = () => {
      verify();
      check(identity(fstatSync(directory,{bigint:true})) === identity(stat(location)));
    };
    same();
    const fd = openSync(temp,"wx",0o600);
    let renamed = false;
    try {
      same();
      check(fileIdentity(fstatSync(fd,{bigint:true}),true) === fileIdentity(stat(temp),true));
      writeFileSync(fd,raw);
      fsyncSync(fd);
      same();
      check(fileIdentity(fstatSync(fd,{bigint:true}),true) === fileIdentity(stat(temp),true));
      renameSync(temp,path);
      renamed = true;
      fsyncSync(directory);
      check(fileIdentity(fstatSync(fd,{bigint:true}),true) === fileIdentity(stat(path),true));
    } finally {
      try {
        if (!renamed) {
          same();
          if (identity(stat(temp)) === identity(fstatSync(fd,{bigint:true}))) unlinkSync(temp);
        }
      } finally { closeSync(fd); }
    }
  } finally { closeSync(directory); }
}

// До 32 МиБ на просмотр complete плюс метаданные и кодирование протокола.
// После поколения (8 байт) и SHA-256 (32 байта) идут сами байты без base64.
const payloadLimit = 48 * 1024 * 1024;
const header = 40;

function checksum(key,raw) {
  return createHash("sha256").update(key).update(raw.subarray(0,8)).update(raw.subarray(header)).digest();
}

function encode(key,generation,bytes) {
  check(Number.isSafeInteger(generation) && generation > 0 && bytes instanceof Uint8Array);
  const size = Reflect.get(Object.getPrototypeOf(Uint8Array.prototype),"byteLength",bytes);
  check(size <= payloadLimit);
  const raw = Buffer.alloc(header+size);
  raw.writeBigUInt64BE(BigInt(generation));
  raw.set(bytes,header);
  checksum(key,raw).copy(raw,8);
  return raw;
}

function decode(key,raw) {
  if (!raw) return {generation:0,bytes:Buffer.alloc(0)};
  check(raw.length >= header && checksum(key,raw).equals(raw.subarray(8,header)));
  const generation = Number(raw.readBigUInt64BE());
  check(Number.isSafeInteger(generation) && generation > 0);
  return {generation,bytes:raw.subarray(header)};
}

/** @import { RegistryClientOptions, RegistryClientResult } from "../kernel/registry-client-types.js" */

/**
 * snapshot/update сериализуют один ключ. exclusive удерживает отдельную
 * блокировку имени профиля на весь вход, выход или замену, включая await.
 * Внутри неё можно читать и менять записи через snapshot/update.
 * @param {string} location
 * @returns {RegistryClientOptions["storage"] & {
 *   checkPath(): boolean,
 *   exclusive<T>(name: string, work: (guard: () => void) => Promise<RegistryClientResult<T>>):
 *     Promise<RegistryClientResult<T>>
 * }}
 */
export function openState(location) {
  let guard;
  try { guard = stateDirectory(location); } catch { /* Закрытый отказ во всех методах. */ }
  async function locked(kind,name,operation) {
    if (!guard || typeof name !== "string" || !name || !name.isWellFormed()) return blocked("STATE_PATH");
    const key = sha256(JSON.stringify([kind,name]));
    let release;
    try {
      guard();
      release = claim(location,{atomicRelease:true,name:".lock-" + key});
      const current = () => { guard(); release.guard(); };
      try {
        current();
        // snapshot/update синхронны. Лишний await оставлял блокировку
        // каталога второму чтению того же процесса в области all.
        const value = operation(current,key);
        const result = kind === "record" ? value : await value;
        current();
        return result;
      } finally { guard(); release(); }
    } catch (error) {
      if (!release && ["EBUSY","ENOTEMPTY","EEXIST"].includes(error?.code)) return unknown("STATE_BUSY");
      return error?.message === "UNTRUSTED_PATH" ? blocked("STATE_PATH") : unknown("STATE_IO");
    }
  }
  function access(name, update) {
    return locked("record",name,(current,key) => {
      const path = join(location,key);
      const temp = join(location,".pending-" + key);
      discardPending(location,temp,current);
      const {bytes:raw,verify} = readFile(path,payloadLimit+header,current,true);
      const previous = decode(key,raw);
      if (!update) return {status:"READY",value:previous};
      if (previous.generation !== update.expected) return blocked("STATE_CHANGED");
      const next = encode(key,previous.generation+1,update.change(previous.bytes));
      publish(location,path,temp,next,verify);
      return {status:"READY",value:decode(key,next)};
    });
  }
  return {
    checkPath() {
      try { guard(); return true; } catch { return false; }
    },
    snapshot: name => access(name),
    update: (name,expected,change) => access(name,{expected,change}),
    exclusive: (name,work) => locked("profile",name,guard => work(guard)),
  };
}

// Просмотр неизменяем и адресуется по UUID даже после смены входа. Одно
// изменение указателя в журнале плана одновременно расходует просмотр и
// блокирует следующие операции. В журнале нет ни PEM, ни содержимого архива.
export const operationKeys = {
  preview:id => digest(["registry-preview",id]),
  evidence:(pin,id) => digest(["registry-evidence",pin,id ?? "attach"]),
  journal:({project,store},id) => digest(["registry-intents",project,store,id]),
  finish:id => digest(["registry-finish",id]),
};
