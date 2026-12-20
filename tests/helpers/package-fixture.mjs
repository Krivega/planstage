import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, cpSync, existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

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

export function preparePackage(root,dir) {
  const npm = (cwd,...args)=>execFileSync("npm",args,{cwd,encoding:"utf8",stdio:["ignore","pipe","pipe"]});
  const candidate=candidateArchive();
  if(candidate) {
    // Устанавливаем проверенный снимок. Исходный путь может быть заменён
    // между первоначальной сверкой и запуском npm.
    const filename="candidate.tgz",archive=join(dir,filename);
    assert.deepEqual(readdirSync(dir),[]);
    writeFileSync(archive,readFileSync(candidate.path),{flag:"wx"});
    assert.equal(sha(archive),candidate.sha256,"SHA-256 архива изменился");
    writeFileSync(join(dir,"package.json"),'{"private":true}');
    npm(dir,"install","--prefix",dir,"--prefer-offline","--fetch-retries=1","--no-audit","--no-fund",
      "--ignore-scripts","--omit=peer",archive);
    const base=join(dir,"node_modules/planstage");
    const {name,version}=JSON.parse(readFileSync(join(base,"package.json")));
    assert.equal(name,"planstage");
    const files=readdirSync(base,{recursive:true}).filter(path=>lstatSync(join(base,path)).isFile())
      .map(path=>({path:path.replaceAll("\\","/"),size:lstatSync(join(base,path)).size}));
    const manifest={name,version,filename,files};
    writeFileSync(join(dir,"manifest.json"),JSON.stringify(manifest));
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
  return verify(temp,manifest,sha256);
}
