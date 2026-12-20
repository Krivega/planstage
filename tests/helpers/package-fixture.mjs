import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, cpSync, existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, matchesGlob } from "node:path";

const sha = path=>createHash("sha256").update(readFileSync(path)).digest("hex");
function verify(dir,manifest,sha256) {
  assert.equal(sha(join(dir,manifest.filename)),sha256,"SHA-256 архива изменился");
  assert.ok(!existsSync(join(dir,"node_modules/typescript")));
  assert.ok(existsSync(join(dir,"node_modules/planstage/bin/planstage.mjs")));
  return {dir,manifest,sha256};
}

export function candidateArchive(env=process.env) {
  const {PLANSTAGE_CANDIDATE_ARCHIVE:path,PLANSTAGE_CANDIDATE_SHA256:sha256}=env;
  if(path===undefined && sha256===undefined) return;
  assert.ok(path && isAbsolute(path),"Укажите абсолютный PLANSTAGE_CANDIDATE_ARCHIVE");
  assert.match(sha256??"",/^[a-f0-9]{64}$/,"Укажите PLANSTAGE_CANDIDATE_SHA256");
  assert.equal(sha(path),sha256,"SHA-256 архива не совпадает с ожидаемым");
  return {path,sha256};
}

// npm может сохранить прежний пакет при совпадении номера версии.
// Проверяем и локальный tarball из lock-файла, и исполняемые байты.
export function verifyInstallation(prefix,archive,expected,version) {
  const bytes=readFileSync(archive);
  assert.equal(createHash("sha256").update(bytes).digest("hex"),expected);
  const pkg=join(prefix,"node_modules/planstage");
  const metadata=JSON.parse(readFileSync(join(pkg,"package.json")));
  assert.equal(metadata.name,"planstage");
  assert.equal(metadata.version,version);
  const lock=JSON.parse(readFileSync(join(prefix,"package-lock.json")));
  const installed=lock.packages["node_modules/planstage"];
  assert.equal(installed.integrity,"sha512-"+createHash("sha512").update(bytes).digest("base64"));
  return pkg;
}

export function verifyBuild(root,installed,manifest) {
  const {version,files}=JSON.parse(readFileSync(join(root,"package.json")));
  assert.equal(manifest.version,version);
  const paths=new Set(manifest.files.map(row=>row.path));
  for(const path of paths) {
    const file=join(installed,path);
    assert.ok(lstatSync(file).isFile(),path);
    assert.equal(sha(file),sha(join(root,path)),"Сборка отличается от кандидата: "+path);
  }
  for(const name of readdirSync(join(root,"dist"),{recursive:true})) {
    const path="dist/"+name.replaceAll("\\","/");
    if(files.some(glob=>matchesGlob(path,glob))&&lstatSync(join(root,path)).isFile())
      assert.ok(paths.has(path),"В кандидате нет файла сборки: "+path);
  }
}

export function preparePackage(root,dir,candidate=candidateArchive()) {
  const npm = (cwd,...args)=>execFileSync("npm",args,{cwd,encoding:"utf8",stdio:["ignore","pipe","pipe"]});
  if(candidate) {
    dir=realpathSync(dir);
    // Устанавливаем проверенный снимок. Исходный путь может быть заменён
    // между первоначальной сверкой и запуском npm.
    const meta=JSON.parse(readFileSync(join(root,"package.json")));
    const filename="planstage-"+meta.version+".tgz",archive=join(dir,filename);
    assert.deepEqual(readdirSync(dir),[]);
    writeFileSync(archive,readFileSync(candidate.path),{flag:"wx"});
    assert.equal(sha(archive),candidate.sha256,"SHA-256 архива изменился");
    writeFileSync(join(dir,"package.json"),'{"private":true}');
    npm(dir,"install","--package-lock=true","--prefix",dir,"--prefer-offline","--fetch-retries=1","--no-audit","--no-fund",
      "--ignore-scripts","--omit=peer",archive);
    const base=join(dir,"node_modules/planstage");
    const {name,version}=JSON.parse(readFileSync(join(base,"package.json")));
    assert.equal(name,"planstage");
    const files=readdirSync(base,{recursive:true}).filter(path=>lstatSync(join(base,path)).isFile())
      .map(path=>({path:path.replaceAll("\\","/"),size:lstatSync(join(base,path)).size}));
    const manifest={name,version,filename,files};
    writeFileSync(join(dir,"manifest.json"),JSON.stringify(manifest));
    verifyInstallation(dir,archive,candidate.sha256,version);
    verifyBuild(root,base,manifest);
    return verify(dir,manifest,candidate.sha256);
  }
  const [manifest] = JSON.parse(npm(root,"pack","--ignore-scripts","--json","--pack-destination",dir));
  const sha256 = sha(join(dir,manifest.filename));
  writeFileSync(join(dir,"package.json"),'{"private":true}');
  npm(dir,"install","--prefer-offline","--fetch-retries=1","--no-audit","--no-fund",
    "--ignore-scripts","--omit=peer","./"+manifest.filename);
  writeFileSync(join(dir,"manifest.json"),JSON.stringify(manifest));
  return verify(dir,manifest,sha256);
}

export function copyPackage({dir,sha256},temp) {
  const candidate=candidateArchive();
  if(candidate) assert.equal(sha256,candidate.sha256,"SHA-256 установки не соответствует кандидату");
  const manifest = JSON.parse(readFileSync(join(dir,"manifest.json")));
  verify(dir,manifest,sha256);
  const base = realpathSync(dir);
  cpSync(dir,temp,{
    recursive:true,verbatimSymlinks:true,mode:constants.COPYFILE_FICLONE,
    filter(path) {
      if (lstatSync(path).isSymbolicLink()) {
        const target = relative(base,realpathSync(path));
        assert.ok(!isAbsolute(readlinkSync(path)) && !isAbsolute(target) && !target.startsWith(".."));
      }
      return true;
    },
  });
  if(candidate) verifyBuild(join(import.meta.dirname,"../.."),join(temp,"node_modules/planstage"),manifest);
  return verify(temp,manifest,sha256);
}
