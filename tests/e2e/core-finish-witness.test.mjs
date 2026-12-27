import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {chmodSync,linkSync,mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,unlinkSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {finishWitnessFile} from "../../src/application/core-finish-witness.mjs";

function setup(t) {
  const temp=realpathSync(mkdtempSync(join(tmpdir(),"planstage operator ")));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const root=join(temp,"work"),store=join(temp,"store"),privateDir=join(temp,"private");
  for(const path of [root,store,privateDir]) mkdirSync(path);
  const witness={version:1,project:"store",store:"main",id:"change",generation:1,revision:1,unit:"T-1",
    operationId:'test "digest": example',digest:"a".repeat(64),root,storePath:store,
    gitDir:join(root,".git"),gitCommonDir:join(root,".git"),head:"b".repeat(40),
    result:"c".repeat(64),revoked:false};
  const save=(path,text=JSON.stringify(witness,null,2))=>writeFileSync(path,text,{mode:0o600});
  const file=join(privateDir,"input.json");
  save(file);
  const load=(path=file)=>finishWitnessFile(path,root,store);
  return {temp,root,store,privateDir,file,witness,save,load};
}

test("Закрытое наблюдение читается при каждом вызове с проверкой однозначности JSON",t=>{
  const {witness,file,save,load}=setup(t);
  const source=load();
  assert.deepEqual(source(),witness);
  const changed={...witness,head:"d".repeat(40)};
  save(file,JSON.stringify(changed));
  assert.deepEqual(source(),changed);
  const json=JSON.stringify(witness);
  for(const raw of [json.replace("{",'{"revoked":true,'),json.replace("{",'{"\\u0072evoked":true,'),
    "[]","null","{}",'{"nested":{"key":1}}',json+"{}",Buffer.concat([Buffer.from(json),Buffer.from([255])])]) {
    save(file,raw);
    assert.throws(source,/WITNESS/);
  }
  unlinkSync(file);
  assert.throws(source,/WITNESS/);
});

test("Наблюдение нельзя передать из Git, хранилища, по ссылке или через открытый файл",t=>{
  const {temp,root,store,privateDir,file,save,load}=setup(t);
  const reject=path=>assert.throws(()=>load(path)(),/WITNESS/);
  const bare=join(temp,"bare"),other=join(temp,"other");
  execFileSync("git",["init","--quiet","--bare",bare]);
  execFileSync("git",["init","--quiet",other]);
  for(const dir of [root,store,other,join(other,".git"),bare]) {
    const path=join(dir,"input.json");
    save(path);
    reject(path);
  }
  reject("relative");
  reject(privateDir);
  const link=join(temp,"link");
  symlinkSync(privateDir,link,"dir");
  reject(join(link,"input.json"));
  unlinkSync(link);
  symlinkSync(file,link);
  reject(link);
  unlinkSync(link);
  linkSync(file,link);
  reject(file);
  unlinkSync(link);
  chmodSync(file,0o644);
  reject(file);
});
