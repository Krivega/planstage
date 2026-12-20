import test from "node:test";
import assert from "node:assert/strict";
import {installedModule} from "../helpers/openspec.mjs";

const {publicationRoute,publicationBinding,publicationEffects,observePublication}=await installedModule("kernel/clients");
const {withdrawalProof}=await installedModule("kernel/recovery");
const server="git.example.invalid",project="catalog";
const base="1".repeat(40),input="2".repeat(40),merge="3".repeat(40),head="4".repeat(40);
const origin={operationId:"one",digest:"a".repeat(64),expected:{id:"timer",project,generation:1,revision:2}};
const bundle={before:[{path:"active",sha256:"a".repeat(64)}],after:[{path:"archive",sha256:"b".repeat(64)}]};
const effects=publicationEffects(bundle),reference="mr-35";
const mr={server,project,iid:35,source:"feature",target:"main",method:"squash",contentVerified:true,
  base,input,merge,head,reference,origin,effects,integrated:true,complete:true,diffVerified:true,activeAbsent:true};
const ok=value=>({status:"READY",value});
const status=(response,want)=>assert.equal(response.status,want,JSON.stringify(response.reasons));
const opts=shared=>({state:{shared},projectBinding:{project,branch:"old"},publication:{server},
  outcomeFacts:{targetHeads:{main:base,epic:input}}});
const plan=(publication,target,delivery={strategy:"none"})=>({closure:{publication,target},delivery});
const route=(options,settings)=>{
  const result=publicationRoute(options,settings);
  status(result,"READY");
  return result.value;
};

test("06. Настроенный способ публикации независим от состояния, источника и наличия Git",()=>{
  for(const shared of [true,false]) {
    const options=opts(shared);
    for(const settings of [{delivery:{strategy:"none"}},plan("local")])
      assert.deepEqual(route(options,settings),{mode:"local"});
    for(const mode of ["mr","git"]) {
      const explicit=plan(mode,"main");
      assert.equal(route(options,explicit).mode,mode);
      assert.equal(route(options,explicit).target,"main");
      status(publicationBinding(options,plan(mode)),"UNKNOWN");
    }
    const delivery={strategy:"stage",epic:"epic",stageTarget:"epic",epicMerge:"mr",provider:"gitlab",target:"main",server};
    const settings=plan("included",undefined,delivery);
    assert.deepEqual(route(options,settings),{mode:"included",server,project,provider:"mr",
      target:"main",base,from:"epic",carrier:"@integration"});
    assert.equal(route(options,plan("git",undefined,{...delivery,epicMerge:"none"})).target,"epic");
    options.publication.server="elsewhere";
    status(publicationRoute(options,settings),"BLOCKED");
    delete options.publication;
    status(publicationRoute(options,plan("mr","main")),"UNKNOWN");
    assert.equal(route(options,settings).server,server);
  }
});

test("06. При восстановлении MR сверяются обе ветки, IID, SHA и содержимое, без одобрений и внешних записей",async()=>{
  const selected=route(opts(false),plan("mr","main"));
  let writes=0,prior,binding;
  const forbidden=()=>{writes++;};
  const save=(reference,key)=>{prior=reference;binding=key;};
  const read=(patch={})=>observePublication({publish:forbidden,authorize:forbidden,stop:forbidden,
    observe(req,files,seen){
      assert.deepEqual(seen,selected);
      assert.deepEqual(req,origin);
      assert.deepEqual(files,bundle);
      return ok({...mr,...patch});
    }},origin,bundle,selected,prior,save,binding);
  status(await read({integrated:false,merge:undefined,head:undefined}),"UNKNOWN");
  assert.equal(prior,reference);
  assert.match(binding,/^[a-f0-9]{64}$/);
  status(await read({integrated:false,rejected:true}),"BLOCKED");
  for(const patch of [{reference:"mr-2"},{source:"another"},{iid:36},{input:head},{project:"other"},{server:"other"},
    {target:"another"},{head:base},{merge:base},{base:merge},{origin:{...origin,operationId:"two"}},{diffVerified:false},
    {contentVerified:false},{method:"fast-forward"},{revoked:true}])
    status(await read(patch),"BLOCKED");
  for(const patch of [{source:undefined},{iid:undefined},{activeAbsent:false},{complete:false},{effects:effects.slice(1)},
    {effects:effects.map(e=>({...e,after:"9".repeat(64)}))},{head:undefined},{diffVerified:undefined},{contentVerified:undefined}])
    status(await read(patch),"UNKNOWN");
  const result=await read({reviewed:false});
  status(result,"READY");
  assert.equal(Object.hasOwn(result.value,"reviewed"),false);
  prior=binding=undefined;
  status(await read({effects:[]}),"UNKNOWN");
  assert.equal(prior,reference);
  status(await read({iid:36}),"BLOCKED");
  const stopped={processes:true,jobs:true,requests:true,queues:true};
  const info={...mr,history:true,absent:true,reason:"refused",sha256:"d".repeat(64),stopped};
  const withdraw=()=>withdrawalProof({publication:{observeWithdrawal:()=>ok(info)}},origin,
    {bundle,route:selected},{reference,binding},{actor:"other"});
  status(await withdraw(),"READY");
  info.iid++;
  status(await withdraw(),"BLOCKED");
  assert.equal(writes,0);
  status(await observePublication({},origin,bundle,selected),"UNKNOWN");
  status(await observePublication({observe(){throw Error("unavailable");}},origin,bundle,selected),"UNKNOWN");
});

test("06. Внешний архив связан с хранилищем и снимком, отзыв требует остановки и сохранённой ссылки",async()=>{
  const options=opts(true),settings=plan("external");
  status(publicationRoute(options,settings),"UNKNOWN");
  const target="archive-store",base="5".repeat(64),head="6".repeat(64);
  const proof={target,base,head,origin,effects,reference,integrated:true,complete:true,activeAbsent:true,diffVerified:true};
  options.publication={store:target,base,observe:()=>ok(proof)};
  const selected=route(options,settings);
  assert.deepEqual(selected,{mode:"external",target,base});
  const read=()=>observePublication(options.publication,origin,bundle,selected);
  status(await read(),"READY");
  let pinned;
  proof.effects=[];
  status(await observePublication(options.publication,origin,bundle,selected,undefined,ref=>{pinned=ref;}),"UNKNOWN");
  assert.equal(pinned,reference);
  proof.effects=effects;
  proof.target="other";
  status(await read(),"BLOCKED");
  const stopped={processes:true,jobs:true,requests:true,queues:false};
  const info={origin,target,base,head,reference,history:true,absent:true,reason:"refused",sha256:"d".repeat(64),stopped};
  options.publication.observeWithdrawal=()=>ok(info);
  const cancel=()=>withdrawalProof(options,origin,{bundle,route:selected},{reference},{actor:"other"});
  status(await cancel(),"UNKNOWN");
  stopped.queues=true;
  status(await cancel(),"READY");
  info.reference="different";
  status(await cancel(),"BLOCKED");
  info.reference=reference;
  info.head=input;
  status(await cancel(),"UNKNOWN");
});
