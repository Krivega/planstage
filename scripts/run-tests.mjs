import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { completeProfile } from "../tests/bench/compare.mjs";
import { preparePackage, candidateArchive } from "../tests/helpers/package-fixture.mjs";
import { needsPackage, profiles, schedule, suiteFiles } from "./test-suite.mjs";

const reporter = new URL("../tests/bench/test-profile.mjs",import.meta.url).href;
const sha = path=>createHash("sha256").update(readFileSync(path)).digest("hex");

function metadata(root,files) {
  const archives = Object.entries(process.env)
    .filter(([name,value])=>/^PLANSTAGE_\w+_ARCHIVE$/.test(name) && value)
    .map(([name,value])=>[name,sha(value)]);
  return {node:process.version,platform:process.platform,arch:process.arch,
    git:execFileSync("git",["--version"],{encoding:"utf8"}).trim(),
    npm:execFileSync("npm",["--version"],{encoding:"utf8"}).trim(),
    archives:Object.fromEntries(archives),upgrade:!!process.env.PLANSTAGE_ACCEPT_UPGRADE,
    openspec:!!process.env.PLANSTAGE_OPENSPEC_CLI,
    inputs:Object.fromEntries(files.map(file=>[file,sha(join(root,file))]))};
}

const upgradeFile="tests/e2e/public-upgrade.test.mjs";
const installedFile="tests/e2e/core-installed.test.mjs";
const integrationsFile="tests/e2e/core-integrations.test.mjs";

// Независимый перечень из плана 09. Другой тест с тем же префиксом
// не должен компенсировать потерю одной из обязательных комбинаций.
export const integrationTitles=[
  ...[0,1].flatMap(gitlab=>[0,1].flatMap(ci=>[0,1].map(shared=>
    `09. GitLab ${gitlab}, CI ${ci}, SQLite ${shared}`))),
  "09. Отзыв отчёта агента между просмотром и активацией в CLI и API",
  ...[
    ["local",0,"local"],["mr",0,"local"],["included",0,"included"],
    ["local",1,"local"],["mr",1,"local"],["external",1,"local"],
    ["mr",0,"mr next"],["included",0,"mr next"],["included",0,"mr epic"],["included",0,"git epic"]
  ].map(([mode,shared,plan])=>`09. Архив ${mode}, SQLite ${shared}, план ${plan}`)
];

export function verifyCandidateCases(files,cases,acceptance) {
  function requirePass(file,prefix,expected) {
    const rows=cases.filter(row=>row.file===file&&JSON.parse(row.key)[1][0].startsWith(prefix));
    const names=new Set(rows.map(row=>JSON.parse(row.key)[1][0]));
    if(!names.size||rows.some(row=>row.outcome!=="PASS")||expected?.some(title=>!names.has(title)))
      throw Error("Пропуск обязательной проверки "+prefix+" в "+file);
  }
  if(acceptance==="A"||acceptance==="B") return requirePass(installedFile,"Приёмка "+acceptance+".");
  if(acceptance==="C"||files.includes(installedFile))
    for(const phase of ["A","B","C"]) requirePass(installedFile,"Приёмка "+phase+".");
  if(acceptance==="C"||files.includes(upgradeFile)) requirePass(upgradeFile,"Приёмка C.");
  if(acceptance==="C"||files.includes(integrationsFile)) requirePass(integrationsFile,"09.",integrationTitles);
}

export async function runSuite({root=process.cwd(),files,concurrency=4,profilePath,build=false,stdio='inherit',
  tempRoot=tmpdir(),packageRoot=root,prepare,durations,acceptance}) {
  const start = performance.now();
  if (!files.length || new Set(files).size!==files.length || !Number.isSafeInteger(concurrency) || concurrency<1)
    throw Error("Нужны уникальные файлы и положительное число процессов");
  // Вложенные проверки самого исполнителя собирают собственные мини-проекты.
  const candidate=resolve(packageRoot)===resolve(fileURLToPath(new URL("..",import.meta.url)))?candidateArchive():null;
  if(acceptance && (!candidate || !["A","B","C"].includes(acceptance))) throw Error("Для приёмки A, B или C нужны архив и SHA-256");
  if(candidate&&files.includes(upgradeFile)) {
    const {archives}=await import("../tests/helpers/upgrade-archives.mjs");
    const beta=archives.find(row=>row.kind==="core");
    const original=process.env[beta.key];
    if(!original||sha(original)!==beta.sha256) throw Error("Нужен проверенный "+beta.key);
    if(candidate.sha256===beta.sha256) throw Error("Архив кандидата совпадает с исходным");
  }
  const env = {...process.env};
  const parentCounters = env.PLANSTAGE_TEST_COUNTS;
  delete env.NODE_TEST_CONTEXT;
  delete env.PLANSTAGE_TEST_PACKAGE;
  delete env.PLANSTAGE_TEST_SHA;
  const children = new Set();
  const detached = process.platform!=="win32";
  let signal;
  function stop(name) {
    signal = name;
    for (const child of children) {
      try {
        if (detached) process.kill(-child.pid,name);
        else child.kill(name);
      } catch (error) { if (error.code!=="ESRCH") throw error; }
    }
  }
  const signals = ["SIGINT","SIGTERM"];
  for (const name of signals) process.on(name,stop);
  function execute(args) {
    return new Promise((done,fail)=>{
      const child = spawn(process.execPath,args,{cwd:root,env,stdio,detached});
      children.add(child);
      child.on("error",fail);
      child.on("close",(code,killed)=>{
        children.delete(child);
        done(killed ? 128+constants.signals[killed] : code ?? 1);
      });
    });
  }
  const temp = mkdtempSync(join(tempRoot,"planstage-run-"));
  env.PLANSTAGE_TEST_TMP = temp;
  env.XDG_STATE_HOME = join(temp,"state");
  const times = {};
  let report;
  try {
    if (profilePath) writeFileSync(profilePath,JSON.stringify({complete:false}));
    if (build && !candidate) {
      const code = await execute(["scripts/build.mjs","-p","tsconfig.json"]);
      if (code) return code;
    }
    const prepared = performance.now();
    times.build = prepared-start;
    const info = profilePath && metadata(root,files);
    if (candidate || (prepare ?? (files.length>concurrency && files.filter(f=>needsPackage(root,[f])).length>concurrency))) {
      const dir = join(temp,"installed");
      mkdirSync(dir);
      const {sha256} = preparePackage(packageRoot,dir,candidate);
      if(candidate&&stdio!=="ignore") console.log("Проверена установка "+candidate.path+" SHA-256 "+sha256);
      env.PLANSTAGE_TEST_PACKAGE = dir;
      env.PLANSTAGE_TEST_SHA = sha256;
      if (info) info.packageSHA256 = sha256;
    }
    const batches = durations ? schedule(files,durations,concurrency) : [files];
    const counters = join(temp,"counts");
    if (profilePath) {
      writeFileSync(counters,"");
      env.PLANSTAGE_TEST_COUNTS = counters;
    }
    times.prepare = performance.now()-prepared;
    const results = await Promise.allSettled(batches.map(async (batch,i)=>{
      const events = join(temp,"events-"+i+".json");
      const flags = [
        ...(acceptance==="C"?["--test-name-pattern=^(Приёмка [ABC][.]|09[.])"]:
          acceptance ? ["--test-name-pattern=^Приёмка "+acceptance+"[.]"] : []),
        ...(env.PLANSTAGE_TEST_COUNTS ? ["--import",new URL("../tests/bench/npm-counts.mjs",import.meta.url).href] : []),
        "--test-reporter=spec","--test-reporter-destination=stdout",
        "--test-reporter="+reporter,"--test-reporter-destination="+events];
      const code = await execute(["--test","--test-concurrency="+(durations?1:concurrency),...flags,...batch]);
      if (signal) return {code};
      const {cases,summary,order,finished,durations:measured} = JSON.parse(readFileSync(events,"utf8"));
      const complete = code===0 && finished && summary?.success===true &&
        summary.counts.tests===cases.length && batch.length===Object.keys(measured).length &&
        batch.every(file=>Object.hasOwn(measured,file));
      if (!complete && !code && stdio!=="ignore") console.error("Не получены полные результаты",batch);
      return {code:complete ? 0 : code || 1,cases,measured,group:{files:batch,order,summary,complete}};
    }));
    if (signal) return 128+constants.signals[signal];
    const runs = results.map(result=>{
      if (result.status==="rejected") throw result.reason;
      return result.value;
    });
    const code = runs.find(r=>r.code)?.code ?? 0;
    if(candidate && code===0) {
      verifyCandidateCases(files,runs.flatMap(run=>run.cases),acceptance);
      if(sha(candidate.path)!==candidate.sha256) throw Error("Кандидат изменился во время проверки");
    }
    if (profilePath) {
      const cases = runs.flatMap(r=>r.cases);
      const groups = runs.map(r=>r.group);
      const complete = groups.every(g=>g.complete);
      const counts = {};
      for (const group of groups) for (const [k,v] of Object.entries(group.summary?.counts ?? {}))
        counts[k] = (counts[k] ?? 0)+v;
      const summary = {counts,success:complete};
      const measured = Object.assign({},...runs.map(r=>r.measured));
      // Подготовка выполняется здесь, её уже видит счётчик родительского процесса.
      // Передаём ему только события из дочерних тестов.
      const events = readFileSync(counters,"utf8");
      if (parentCounters) appendFileSync(parentCounters,events);
      const preparedCount = info.packageSHA256 ? 1 : 0;
      const packages = {pack:candidate?0:preparedCount,install:preparedCount,copies:0};
      for (const line of events.split("\n")) if (line) packages[line]++;
      report = {...info,groups,cases,summary,durations:measured,files,concurrency,complete,times,packages};
      if (!complete) return code || 1;
    }
    return code;
  } finally {
    const end = performance.now();
    for (const name of signals) process.off(name,stop);
    rmSync(temp,{recursive:true,force:true});
    times.cleanup = performance.now()-end;
    times.total = performance.now()-start;
    if (report) writeFileSync(profilePath,JSON.stringify(report,null,2));
  }
}

async function main() {
  const args = process.argv.slice(2);
  const all = suiteFiles(process.cwd());
  const groups = profiles(all);
  const option = name=>{
    const i = args.indexOf(name);
    if (i===-1) return;
    if (!args[i+1] || args[i+1].startsWith("--")) throw Error("Нужно значение "+name);
    return args.splice(i,2)[1];
  };
  const flag = name=>args.includes(name) && !!args.splice(args.indexOf(name),1);
  const output = option("--output");
  if (flag("--profile") && !output) throw Error("Укажите --output PATH");
  const group = option("--group");
  const acceptance = option("--acceptance");
  const concurrency = Number(option("--workers") ?? 4);
  const timings = option("--timings");
  const history = timings && JSON.parse(readFileSync(timings,"utf8"));
  const durations = completeProfile(history) ? history.durations : undefined;
  if (timings && !durations) console.warn("Нет полного профиля, используется порядок Node");
  let files = all;
  if(acceptance) {
    if(args.length || group) throw Error("Запускайте приёмку отдельно");
    files=acceptance==="C"?[installedFile,upgradeFile,integrationsFile]:[installedFile];
  } else if (flag("--affected")) {
    const {changedPaths,selectTests} = await import("./affected-tests.mjs");
    const base = option("--base");
    const list = flag("--list");
    if (args.length || group || !base) throw Error("Укажите --base REF [--list]");
    const root = process.cwd();
    const changes = changedPaths(root,base);
    const selection = selectTests({files:all,...changes,root});
    if (list) {
      console.log(JSON.stringify(selection,null,2));
      return;
    }
    console.log(selection.reasons.join("\n"));
    files = selection.browser ? [...selection.files,...groups.browser] : selection.files;
    if (selection.documents?.length) {
      if (output) writeFileSync(output,JSON.stringify({complete:false}));
      const {checkDocuments} = await import("./check-document-links.mjs");
      await checkDocuments(root,selection.documents,changes);
      if (!files.length) return;
    }
  } else if (group) {
    if (args.length || !Object.hasOwn(groups,group)) throw Error("Проверьте профиль");
    files = groups[group];
  } else if (args.length) {
    if (args.shift()!=="--files" || args.some(f=>!all.includes(f))) throw Error("Проверьте выбор тестов");
    files = [...new Set(args)];
  }
  process.exitCode = await runSuite({files,durations,concurrency,acceptance,profilePath:output && resolve(output),build:true});
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) await main();
