import {realpathSync} from "node:fs";
import {digest} from "./hash.mjs";

// Транзакционный адаптер сам ведёт намерение и подтверждение для всей
// транзакции, включая вложенные наблюдения времени во время prepare.
const transactions=new WeakMap();
export function registerTransactionalSource(source,backend) {transactions.set(source,backend);}

const same=(a,b)=>digest(a)===digest(b);
const number=n=>Number.isSafeInteger(n)&&n>=0;
const text=v=>typeof v==="string"&&v.trim().length>0;
const point=p=>number(p?.observed)&&number(p.version)&&
  (p.version===0?p.checksum===null:typeof p.checksum==="string"&&/^[a-f0-9]{64}$/.test(p.checksum));

// Одна блокировка установки охватывает открытый ресурс, внешнюю запись
// и условное изменение состояния. Подмена проверяется до каждого эффекта.
export async function withBoundSource(options,install,check,run) {
  const {root,project,store,source}=options;
  const binding=source?.binding;
  const known=value=>check(value,"SOURCE_UNCONFIRMED","UNKNOWN");
  const matches=value=>check(value,"SOURCE_MISMATCH");
  known(binding && typeof binding.exclusive==="function" && typeof binding.read==="function" &&
    typeof binding.intent==="function" && typeof binding.confirm==="function" && typeof source.identity==="function");
  return binding.exclusive(async()=>{
    function trusted() {
      const row=structuredClone(binding.read());
      known(row && text(row.project)&&text(row.store)&&Array.isArray(row.roots)&&point(row.point) &&
        (row.pending===undefined||point(row.pending)));
      matches(row.project===project&&row.store===store&&row.roots.includes(realpathSync(root)));
      return row;
    }
    const initial=trusted();
    const {id,address,generation}=initial;
    known(text(id)&&text(address)&&number(generation)&&generation>0);
    const key={project,store,id,address,generation};
    const transaction=transactions.get(source);
    if(transaction) {
      known(install(key,false));
      transaction.read();
      return run(transaction);
    }
    function identity() {
      const actual=source.identity();
      known(actual && text(actual.id)&&text(actual.address)&&number(actual.generation)&&number(actual.observed));
      matches(actual.id===id && actual.address===address && actual.generation===generation);
      return actual.observed;
    }
    function verify(previous,pending) {
      const row=trusted();
      matches(row.id===id&&row.address===address&&row.generation===generation);
      known(same([row.point,row.pending],[previous,pending]));
    }
    function inspect(raw) {
      const observed=identity();
      if(raw===null) return {version:0,checksum:null,observed};
      known(raw?.state && text(raw.checksum)&&number(raw.state.version));
      matches(raw.state.project===project&&raw.state.store===store&&raw.checksum===digest(raw.state));
      return {version:raw.state.version,checksum:raw.checksum,observed};
    }
    let current=initial.point;
    function confirm(next) {
      binding.confirm(structuredClone(next));
      verify(next);
      current=next;
    }
    function intent(next) {
      verify(current);
      matches(identity()===current.observed);
      binding.intent(structuredClone(next));
      verify(current,next);
      matches(identity()===current.observed);
    }
    identity();
    install(key,false);
    const raw=await source.read();
    const actual=inspect(raw);
    verify(current,initial.pending);
    if(initial.pending) {
      if(same(actual,initial.pending)) confirm(actual);
      else {
        // Прежняя точка сама по себе не доказывает отсутствия эффекта.
        known(raw!==null || current.version===0);
        matches(same(actual,current));
        known(binding.reconcile?.(structuredClone(initial))==="absent");
        confirm(current);
      }
    }
    known(raw!==null || current.version===0);
    matches(same(actual,current));
    install(key);
    const backend={
      async read() {
        const value=await source.read();
        verify(current);
        matches(same(inspect(value),current));
        return value;
      },
      time:()=>source.time(),
      observeTime(now,floor) {
        if(now<current.observed) return false;
        const next={...current,observed:now};
        if(now!==current.observed) intent(next);
        const ok=source.observeTime(now,floor);
        if(ok===true) {
          matches(identity()===now);
          if(now!==current.observed) confirm(next);
        }
        return ok;
      },
      compareAndSwap:(expected,next)=>write(expected,()=>next,false),
      compareAndSwapTimed:(expected,prepare)=>write(expected,prepare,true)
    };
    for(const key of ["time","observeTime","compareAndSwapTimed"])
      if(typeof source[key]!=="function") delete backend[key];
    async function write(expected,prepare,timed) {
      matches(current.checksum===expected);
      let target;
      function propose(now) {
        const value=prepare(now);
        if(value!==null) {
          target=inspect(value);
          matches(target.version===current.version+1);
          intent(target);
        }
        return value;
      }
      const saved=timed?await source.compareAndSwapTimed(expected,propose):
        await source.compareAndSwap(expected,propose());
      if(target) {
        known(saved===true);
        verify(current,target);
        matches(same(inspect(await source.read()),target));
        confirm(target);
      }
      return saved;
    }
    return run(backend);
  });
}
