import {execFileSync} from "node:child_process";
import {mkdirSync,mkdtempSync,realpathSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {fileURLToPath} from "node:url";

export async function exerciseBeta2({previousDir,replace}) {
  const base=realpathSync(mkdtempSync(join(tmpdir(),"planstage-beta2-")));
  const worker=fileURLToPath(new URL("./core-beta2-worker.mjs",import.meta.url));
  const env={PATH:process.env.PATH,HOME:join(base,"home"),XDG_STATE_HOME:join(base,"state"),
    GIT_CONFIG_NOSYSTEM:"1",GIT_ALLOW_PROTOCOL:""};
  const run=phase=>execFileSync(process.execPath,[worker,previousDir,base,phase],{stdio:"inherit",env,cwd:base});
  try {
    mkdirSync(env.HOME,{mode:0o700});
    run("previous");
    replace();
    run("candidate");
  } finally {
    rmSync(base,{recursive:true,force:true});
  }
}
