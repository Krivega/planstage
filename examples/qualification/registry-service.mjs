// Один процесс владеет общей версией. Удостоверение выбирает транспорт,
// клиент не передаёт участника или произвольную запись состояния.
import {existsSync,realpathSync,mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {apply,change,project} from '../../tests/qualification/project.mjs'

export async function service({createPlanStageCore},file,scenario) {
  const root=file+'.git-project'
  const first=!existsSync(file)
  if(first) mkdirSync(root)
  const coordination={registry:'shared',exclusivity:'files',limit:scenario==='slot'?1:2}
  const {options,put}=first?project(root,coordination):{options:{root:realpathSync(root)}}
  let clock=existsSync(file+'.time')?Number(readFileSync(file+'.time','utf8')):0
  const read=()=>existsSync(file)?JSON.parse(readFileSync(file,'utf8')):null
  function save(path,data) {
    writeFileSync(path+'.new',JSON.stringify(data),{mode:0o600,flush:true})
    renameSync(path+'.new',path)
  }
  function commit(expected,prepare) {
    if((read()?.checksum??null)!==expected) return false
    const next=prepare(Date.now())
    if(next) save(file,next)
    return true
  }
  // Имитатор обслуживает обращения в одном процессе. Установка хранит
  // доверенную точку отдельно от заменяемого состояния и его часов.
  const trusted=file+'.trusted'
  const instance=file+'.identity'
  if(first) {
    const identity={id:randomUUID(),address:file,generation:1}
    save(instance,identity)
    save(trusted,{...identity,project:'demo',store:'main',roots:[options.root],
      point:{version:0,checksum:null,observed:0}})
  }
  let tail=Promise.resolve()
  const binding={
    exclusive(run) {
      const result=tail.then(run)
      tail=result.catch(()=>{})
      return result
    },
    read:()=>JSON.parse(readFileSync(trusted,'utf8')),
    intent(pending){save(trusted,{...this.read(),pending})},
    confirm(point){
      const {pending,...record}=this.read()
      save(trusted,{...record,point})
    }
  }
  const source={read,binding,identity:()=>({...JSON.parse(readFileSync(instance,'utf8')),observed:clock}),
    time:Date.now,compareAndSwapTimed:commit,
    compareAndSwap:(expected,next)=>commit(expected,()=>next),
    observeTime(now,floor) {
      if(now<Math.max(clock,floor)) return false
      if(now>clock) save(file+'.time',clock=now)
      return true
    }}
  const open=(id,revoked)=>createPlanStageCore({...options,archiveFacts:{required:true},source,actor:{id,session:id,workspace:id},
    observe:()=>revoked?{status:"BLOCKED"}:{}})
  if(first) {
    const units=['A','B'].map((id,i)=>({id,kind:'stage',criterion:'Works',
      paths:[i===0?'src/a':scenario==='path'?'src/a/file':'src/b']}))
    const api=open('alice',false)
    const draft=await apply(api,change(put,'timer',units))
    await apply(api,{id:'timer',action:'activate',expected:draft.stamp})
  }
  return async (id,{method,input},revoked,disconnect)=>{
    if(!['alice','bob'].includes(id)||input.id!=='timer'||
      !(method==='read'?['registry','status'].includes(input.action):
        ['preview','apply'].includes(method)&&input.action==='claim')) throw Error('INVALID_REQUEST')
    const result=await open(id,revoked)[method](input)
    if(disconnect && method==='apply' && result.status==='READY') process.exit(0)
    return result
  }
}
