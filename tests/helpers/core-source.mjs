import {randomUUID} from "node:crypto";
import {realpathSync} from "node:fs";

// Доверенная установка в памяти для подставных часов и независимых копий.
// Перезапуск отдельно проверяется на файловом клиенте.
export function testSource(t,root,base,project="store",store="main") {
  const identity={id:randomUUID(),address:base.file,generation:1,observed:0};
  const raw=base.read();
  const record={project,store,roots:[root].flat().map(r=>realpathSync(r)),
    id:identity.id,address:identity.address,generation:identity.generation,
    point:{version:raw?.state.version??0,checksum:raw?.checksum??null,observed:0}};
  let tail=Promise.resolve();
  const binding={
    exclusive(fn) {
      const current=tail.then(fn);
      tail=current.catch(()=>{});
      return current;
    },
    read:()=>structuredClone(record),
    intent(point) {record.pending=structuredClone(point);},
    confirm() {record.point=record.pending;delete record.pending;}
  };
  return {...base,binding,identity:()=>({...identity}),
    observeTime(now,floor) {
      const ok=base.observeTime(now,floor);
      if(ok) identity.observed=now;
      return ok;
    },
    addRoot(dir) {record.roots.push(realpathSync(dir));}
  };
}
