import test from "node:test";
import assert from "node:assert/strict";
import {cpSync,existsSync,readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {installedModule} from "../helpers/openspec.mjs";
import {catalog,call,ready} from "../helpers/core-public.mjs";
import {waiting} from "../helpers/core-publication.mjs";

const {chromium}=await import(process.env.PLANSTAGE_PLAYWRIGHT??"playwright");
async function open(t,core) {
  const {startUI}=await installedModule("cli/ui");
  const app=await startUI(core.root,{core});
  t.after(()=>app.close());
  const browser=await chromium.launch({channel:"chrome",headless:true});
  t.after(()=>browser.close());
  t.diagnostic("Chrome "+browser.version());
  const page=await browser.newPage({viewport:{width:1360,height:910},locale:"ru-RU"});
  return openTab(t,page,app.url);
}
async function openTab(t,page,url) {
  const errors=[];
  page.on("pageerror",e=>errors.push(String(e)));
  page.on("console",m=>{if(m.type()==="error") errors.push(m.text());});
  t.after(()=>assert.deepEqual(errors,[]));
  page.setDefaultTimeout(20000);
  const b=(name,scope=page)=>scope.getByRole("button",{name,exact:true}).first();
  const idle=()=>page.locator("body:not([aria-busy])").waitFor();
  const click=async(...args)=>{await b(...args).click();await idle();};
  const form=page.locator("dialog");
  const field=name=>page.getByLabel(name,{exact:true}).first();
  const fill=(name,value)=>field(name).fill(value);
  const apply=async()=>{await click("Подтвердить",form);assert.equal(await form.isVisible(),false);};
  const size=async(width,height)=>{
    await page.setViewportSize({width,height});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width);
  };
  await page.goto(url);
  await idle();
  assert.equal(new URL(page.url()).hash,"");
  return {page,idle,b,click,field,fill,form,apply,size};
}

test("P44. Обычный просмотр, разница attach и независимые состояния, два экрана, навигация с клавиатуры",async t=>{
  const {root,options,api,request,path,original,id,unit,put}=await catalog(t,{coordination:{registry:"local",exclusivity:"task"}});
  const {page,click,b,idle,field,fill,form,apply,size}=await open(t,options);
  const text=()=>page.locator("main").innerText();
  assert.match(await text(),/Реализовать API/);
  assert.match(await text(),/spec-driven/);
  assert.match(await text(),/schema.yaml/);
  await b("Подключить").focus();
  await page.keyboard.press("Enter");
  await fill("Граф (JSON)",JSON.stringify(request.graph));
  await click("Просмотреть изменения",form);
  assert.match(await form.innerText(),/stages.yaml/);
  assert.match(await form.innerText(),/1.1 T-01 Реализовать API/);
  assert.match(await form.innerText(),/1.1 Реализовать API/);
  assert.equal(readFileSync(join(root,path+"tasks.md"),"utf8"),original);
  await size(375,754);
  await apply();
  assert.match(await text(),/Черновик/);
  await click("Активировать");
  await apply();
  const direct=ready(await api.read({id,action:"status"}));
  assert.deepEqual(await page.locator("[data-next]").evaluateAll(rows=>rows.map(r=>r.dataset.next)),direct.nextActions);
  assert.match(await text(),/saved/);
  assert.equal(await b("Начать").isDisabled(),true);
  await click("Зарезервировать");
  await apply();
  assert.match(await text(),/alice/);
  await click("Начать");
  await apply();
  assert.equal((await api.read({action:"status",id})).progress[unit],"in_progress");
  for(const [w,h] of [[1360,910],[375,754]]) {
    await size(w,h);
    for(const mode of ["table","board","graph","tree","timeline","matrix","compare","markdown","list"]) {
      await field("Представление").selectOption(mode);
      await idle();
      await size(w,h);
    }
    for(const name of ["Моя работа","Планы","Исполнение","Проверки","Закрытие","История","Требования","Изменения","Поставка","Каталог","Настройки","Диагностика","Обзор"]) {
      await click(name,page.locator("nav"));
      assert.equal(await page.locator("h1").textContent(),name);
      await size(w,h);
    }
  }
  await click("EN");await click("RU");
  put("src/a","Собственные правки после begin");
  await click("Обновить");
  assert.equal(await b("Завершить задачу").isDisabled(),false);
  assert.match(await page.locator(".axes").innerText(),/В работе/);
  assert.equal(await b("Зафиксировать отказ и проверить освобождение").count(),0);
  await click("Завершить задачу");
  await apply();
  assert.equal((await api.read({action:"status",id})).progress[unit],"done");
  await page.reload();await idle();
  assert.match(await text(),/Выполнено\s*1 \/ 1/);
  await field("Представление").selectOption("markdown");
  assert.match(await text(),/- \[x\] 1\.1 T-01/);
});

test("C06. После просмотра чужая правка сохраняется, собственный граф остаётся для сверки",async t=>{
  const {root,options,put,request,path,original}=await catalog(t);
  const {click,fill,field,form}=await open(t,options);
  await click("Подключить");
  await fill("Граф (JSON)",JSON.stringify(request.graph));
  await click("Просмотреть изменения",form);
  put(path+"tasks.md",original+"\nНовая редакция\n");
  await click("Подтвердить",form);
  assert.equal(await form.isVisible(),true);
  assert.equal(await field("Граф (JSON)").inputValue(),JSON.stringify(request.graph));
  assert.match(await form.innerText(),/STALE_CHANGE/);
  assert.equal(existsSync(join(root,path+"stages.yaml")),false);
  assert.match(readFileSync(join(root,path+"tasks.md"),"utf8"),/Новая редакция/);
});

for(const phase of ["preview","apply"]) test("C07. Сверка двух вкладок после конфликта revise на "+phase,async t=>{
  const {root,options,api,request,path,original,id}=await catalog(t);
  const {stamp}=await call(api,request);
  const status=async()=>ready(await api.read({action:"status",id}));
  const tasks=()=>readFileSync(join(root,path+"tasks.md"),"utf8");
  const first=await open(t,options);
  const popup=first.page.waitForEvent("popup");
  await first.page.evaluate(()=>{window.open("about:blank");});
  const {page,click,b,fill,field,form,apply}=await openTab(t,await popup,first.page.url());
  const requests=[];
  page.on("request",r=>{
    if(r.url().endsWith("/api/core")&&r.postDataJSON().input.action==="revise") requests.push(r.postDataJSON());
  });
  const graph=policy=>JSON.stringify({settings:{checks:{policy}}},null,2);
  const preview=()=>click("Просмотреть изменения",form);
  await first.click("Изменить план");
  await first.fill("Граф (JSON)",graph("strict"));
  await first.click("Просмотреть изменения",first.form);
  await click("Изменить план");
  await fill("Граф (JSON)",graph("adaptive"));
  await fill("Соответствия (JSON)","{ }");
  if(phase==="apply") await preview();
  await first.apply();
  const current=await status();
  assert.equal(current.effective.graph.settings.checks.policy,"strict");
  if(phase==="apply") await click("Подтвердить",form);
  else await preview();
  assert.match(await form.innerText(),/STALE_REVISION/);
  assert.deepEqual(requests[0].input.expected,stamp);
  assert.equal(await b("Подтвердить",form).count(),0);
  assert.equal(await field("Граф (JSON)").inputValue(),graph("adaptive"));
  assert.equal(await b("Просмотреть изменения",form).isDisabled(),true);
  await click("Сверить с текущей редакцией",form);
  assert.match(await form.innerText(),/strict/);
  assert.equal(await field("Граф (JSON)").inputValue(),graph("adaptive"));
  assert.equal(await field("Соответствия (JSON)").inputValue(),"{ }");
  assert.equal(await b("Подтвердить",form).count(),0);
  assert.equal(requests.length,phase==="apply"?2:1);
  await preview();
  assert.equal(requests.at(-1).method,"preview");
  assert.deepEqual(requests.at(-1).input.expected,current.stamp);
  assert.match(await form.innerText(),/strict/);
  assert.match(await form.innerText(),/adaptive/);
  assert.deepEqual((await status()).stamp,current.stamp);
  if(phase==="preview") {
    await click("Закрыть",form);
    assert.deepEqual((await status()).stamp,current.stamp);
    assert.equal(requests.some(r=>r.method==="apply"),false);
  } else {
    await apply();
    assert.notEqual(requests.at(-1).input.operationId,requests[1].input.operationId);
    assert.notEqual(requests.at(-1).input.digest,requests[1].input.digest);
    assert.equal((await status()).effective.graph.settings.checks.policy,"adaptive");
  }
  assert.equal(tasks(),original.replace("1.1 ","1.1 T-01 "));
});

test("C08. Сверка revise сохраняет ID и поколение, повторный просмотр требует доступа",async t=>{
  const {options,api,request,id}=await catalog(t);
  const {stamp}=await call(api,request);
  let hidden=false;
  const {page,click,b,field,fill,form}=await open(t,{...options,
    observe:({id:target,action})=>({status:hidden&&target===id&&action==="status"?"BLOCKED":"READY"})});
  const input='{"settings":{"checks":{"policy":"adaptive"}}}';
  await click("Изменить план");
  await fill("Граф (JSON)",input);
  const current=await call(api,{id,action:"revise",expected:stamp,graph:{settings:{checks:{policy:"strict"}}}});
  await click("Просмотреть изменения",form);
  assert.match(await form.innerText(),/STALE_REVISION/);
  const refresh="Сверить с текущей редакцией";
  assert.equal(await b(refresh,form).count(),1);
  const other=ready(await api.read({id,action:"status"}));
  other.effective.graph.noDeltaReason="Чужие материалы";
  let substitution,interrupted=false,writes=0,reads=0;
  await page.route("**/api/core",async route=>{
    const {method,input}=route.request().postDataJSON();
    if(interrupted&&method==="preview") return route.fulfill({contentType:"application/json",body:"{"});
    if(method==="apply") writes++;
    if(input.action==="status") {
      reads++;
      if(substitution) return route.fulfill({json:substitution});
    }
    return route.continue();
  });
  const blocked=async(expected=input)=>{
    assert.equal(await b("Подтвердить",form).count(),0);
    assert.equal(await b("Просмотреть изменения",form).isDisabled(),true);
    assert.doesNotMatch(await form.textContent(),/Чужие материалы|strict/);
    assert.equal(await field("Граф (JSON)").inputValue(),expected);
    assert.equal(writes,0);
  };
  for(const reply of [{...other,id:"another-plan"},{...other,stamp:{...other.stamp,generation:stamp.generation+1}},null]) {
    substitution=reply;
    hidden=!reply;
    const before=reads;
    await click(refresh,form);
    assert.ok(reads>before);
    await blocked();
  }
  const [unit]=request.graph.units;
  const cycle=JSON.stringify({units:[{...unit,dependsOn:[unit.id]}]});
  for(const phase of ["preview","apply","cycle","interrupted"]) {
    hidden=false;
    await click(refresh,form);
    assert.match(await form.innerText(),/strict/);
    const graph=phase==="cycle"?cycle:input;
    await fill("Граф (JSON)",graph);
    hidden=phase!=="apply";
    interrupted=phase==="interrupted";
    await click("Просмотреть изменения",form);
    if(phase==="cycle") assert.match(await form.innerText(),/DEPENDENCY_CYCLE/);
    if(interrupted) assert.match(await form.getByRole("alert").innerText(),/JSON/);
    if(phase==="apply") {
      hidden=true;
      await click("Подтвердить",form);
    }
    await blocked(graph);
  }
  assert.deepEqual(ready(await api.read({id,action:"status"})).stamp,current.stamp);
});

test("C09. Пересмотр предупреждает об изменении условий при прежней редакции",async t=>{
  const {options,api,request,id,root,path,put}=await catalog(t);
  const {stamp}=await call(api,request);
  const {click,fill,form}=await open(t,options);
  await click("Изменить план");
  await fill("Граф (JSON)",'{"settings":{"checks":{"policy":"strict"}}}');
  await click("Просмотреть изменения",form);
  const file=path+"proposal.md";
  put(file,readFileSync(join(root,file),"utf8")+"\nУточнение автора.\n");
  await click("Подтвердить",form);
  assert.match(await form.innerText(),/STALE_PROPOSAL/);
  assert.match(await form.innerText(),/Условия просмотра изменились/);
  assert.deepEqual(ready(await api.read({id,action:"status"})).stamp,stamp);
});

test("C09. Смена схемы допускает сверку после чужой правки только при доступе к revise",async t=>{
  const {temp}=await import("../helpers/packed.mjs");
  const {options,api,request,id,root,path,put}=await catalog(t);
  const draft=await call(api,request);
  const active=await call(api,{id,action:"activate",expected:draft.stamp});
  const schema="openspec/schemas/team",file=schema+"/schema.yaml";
  cpSync(join(temp,"node_modules/@fission-ai/openspec/schemas/spec-driven"),join(root,schema),{recursive:true});
  put(file,readFileSync(join(root,file),"utf8").replace("name: spec-driven","name: team"));
  put(path+".openspec.yaml","schema: team\nskip_specs: true\n");
  const {click,b,page,field,fill,form,apply}=await open(t,options);
  const input=JSON.stringify({...request.graph,noDeltaReason:"New internal change"});
  await click("Изменить план");
  await fill("Граф (JSON)",input);
  await click("Просмотреть изменения",form);
  put(path+"proposal.md",readFileSync(join(root,path+"proposal.md"),"utf8")+"\nУточнение автора.\n");
  await click("Подтвердить",form);
  assert.match(await form.innerText(),/STALE_PROPOSAL/);
  const current=await api.read({id,action:"status"});
  assert.equal(current.status,"BLOCKED");
  assert.equal(current.reasons[0].code,"OPENSPEC_CHANGED");
  const refresh="Сверить с текущей редакцией";
  for(const denial of [{nextActions:["history"]},{schemaChange:null},{pending:[{}]},
    {reasons:[...current.reasons,{code:"PERMISSION_DENIED"}]}]) {
    await page.route("**/api/core",route=>route.fulfill({json:{...current,...denial}}),{times:1});
    await click(refresh,form);
    assert.ok(await b("Просмотреть изменения",form).isDisabled());
  }
  await click(refresh,form);
  assert.ok(await b("Просмотреть изменения",form).isEnabled());
  assert.match(await form.innerText(),/Смена схемы OpenSpec[\s\S]*spec-driven[\s\S]*team/);
  assert.equal(await field("Граф (JSON)").inputValue(),input);
  await click("Просмотреть изменения",form);
  assert.match(await form.innerText(),/Смена схемы OpenSpec/);
  await apply();
  const updated=ready(await api.read({id,action:"status"}));
  assert.equal(updated.stamp.revision,active.stamp.revision+1);
  assert.equal(updated.binding.schema,"team");
  assert.equal(updated.effective.graph.noDeltaReason,"New internal change");
});

test("R20 R24. Конкурент занял задачу после просмотра резерва",async t=>{
  const {options,api,request,id,unit}=await catalog(t,{coordination:{registry:"local",exclusivity:"task"}});
  const draft=await call(api,request);
  const {stamp}=await call(api,{action:"activate",id,expected:draft.stamp});
  const {page,click,b,form}=await open(t,{...options,actor:{id:"bob",workspace:"two",session:"b"}});
  await click("Зарезервировать");
  await call(api,{action:"claim",id,unit,expected:stamp});
  await click("Подтвердить",form);
  const refusal=await form.innerText();
  assert.equal(refusal.match(/UNIT_BUSY/g)?.length,1,refusal);
  assert.match(refusal,/занят.*Обновить/);
  assert.equal(await b("Подтвердить",form).count(),0);
  await click("Закрыть",form);
  await click("EN");
  assert.match(await page.locator("main").innerText(),/UNIT_BUSY[\s\S]*reserved.*Refresh/);
  assert.equal(await b("Claim").count(),0);
});

test("R20 R24. При смене владельца перед началом браузер сохраняет фильтр и не отправляет запись",async t=>{
  const {activeFinish}=await import("../helpers/core-finish.mjs");
  const {publicClient:client,stamp,control,lease}=await activeFinish(t,{publicApi:true,exclusivity:"task"});
  const one=client("a"),two=client("b"),unit="T-01";
  const held=await lease(one,stamp,unit);
  const {page,click,b,form,fill,field}=await open(t,one);
  await click(unit);
  await fill("Фильтр",unit);
  await click("Начать");
  control.now=held.expiresAt;
  const other=await lease(two,stamp,unit);
  const requests=[];
  page.on("request",r=>{if(r.url().endsWith("/api/core")) requests.push(r.postDataJSON());});
  await click("Подтвердить",form);
  assert.equal(requests.some(r=>r.method==="apply"),false);
  assert.match(await form.innerText(),/UNIT_BUSY/);
  assert.equal(await b("Подтвердить",form).count(),0);
  await click("Закрыть",form);
  assert.equal(await field("Фильтр").inputValue(),unit);
  assert.equal(await b("Начать").count(),0);
  const {createPlanStageCore}=await installedModule("application/core");
  const api=createPlanStageCore(two),id=stamp.id;
  assert.deepEqual(ready(await api.read({id,action:"status"})).stamp,stamp);
  assert.deepEqual(ready(await api.read({id,action:"registry"})).registry.entries.map(e=>e.leaseId),[other.leaseId]);
});

test("R20 R24. Второй сеанс не может начать до сверки оставленных изменений",async t=>{
  const {activeFinish}=await import("../helpers/core-finish.mjs");
  const {publicClient:client,stamp,control,lease,put}=await activeFinish(t,{publicApi:true,exclusivity:"task"});
  const one=client("a"),two=client("b"),id=stamp.id,unit="T-01";
  const {createPlanStageCore}=await installedModule("application/core");
  const held=await lease(one,stamp,unit);
  const {stamp:expected}=await call(createPlanStageCore(one),{id,action:"begin",unit,expected:stamp});
  two.inspectAttempt=()=>({status:"UNKNOWN",reasons:[{code:"OFFLINE"}]});
  control.now=held.expiresAt;
  await lease(two,expected,unit);
  const {b,page,click,form}=await open(t,two);
  await click(unit);
  assert.equal(await b("Начать").isDisabled(),true);
  assert.match(await page.locator("main").innerText(),/Сверка|сверк/);
  const api=createPlanStageCore(two);
  assert.deepEqual((await api.read({id,action:"status"})).stamp,expected);
  await click("Зафиксировать отказ и проверить освобождение");
  await click("Подтвердить",form);
  assert.match(await form.innerText(),/T-02/);
  await click("Закрыть",form);
  assert.equal(ready(await api.read({id,action:"registry"})).registry.entries.length,0);
  assert.equal(ready(await api.read({id,action:"next"})).choice.id,"T-02");
  assert.equal(await b("Вернуться к очереди").count(),0);
  assert.match(await page.locator("section .panel").first().innerText(),/T-02/);
  assert.equal(await b("Начать").isDisabled(),true);
});

test("P32. Ожидание публикации без повторной отправки",async t=>{
  const {options,operationId,sent}=await waiting(t);
  const {page,click,form}=await open(t,options);
  const reads=[];
  page.on("request",request=>{
    if(request.url().endsWith("/api/core")&&request.postDataJSON().method==="read") reads.push(request.postDataJSON().input.action);
  });
  await click("Обновить");
  assert.equal(reads.includes("checks"),false);
  assert.match(await page.locator("main").innerText(),/Ожидание публикации/);
  assert.match(await page.locator("main").innerText(),new RegExp(operationId));
  await click("Сверить исход");
  await click("Подтвердить",form);
  assert.match(await form.innerText(),/PUBLICATION_PENDING/);
  assert.equal(sent(),1);
});

test("N25. Обзор показывает редакцию без обязательного голосования",async t=>{
  const {api,options,id,request}=await catalog(t);
  const {stamp}=await call(api,request);
  await call(api,{action:"activate",id,expected:stamp});
  const {page,click}=await open(t,options);
  assert.match(await page.locator(".axes").innerText(),/Изменения\s*Разрешено/i);
  await click("Изменения",page.locator("nav"));
  assert.match(await page.locator("section").innerText(),/subjects/);
});

test("C06. Отзыв чтения между подключением и загрузкой скрывает ответ записи",async t=>{
  const {api,options,id,request}=await catalog(t);
  let hidden=false;
  const {page,click,fill,form,apply}=await open(t,{...options,observe:({id:target})=>({status:hidden&&target===id?"BLOCKED":"READY"})});
  await click("Подключить");
  await fill("Граф (JSON)",JSON.stringify(request.graph));
  await click("Просмотреть изменения",form);
  await page.route("**/api/core",async route=>{
    const response=await route.fetch();
    if(route.request().postDataJSON().method==="apply") hidden=true;
    await route.fulfill({response});
  });
  await apply();
  assert.equal(hidden,true);
  assert.equal(ready(await api.read({action:"status",id})).plan.status,"draft");
  assert.doesNotMatch(await page.locator("main").textContent(),/Реализовать API|Internal change/);
});

test("C06. Правка до просмотра запрещает подтверждение. Отзыв чтения скрывает прежние данные и оставляет диагностику",async t=>{
  let hidden=false;
  const {options,request,put,path,original}=await catalog(t);
  const {page,click,b,fill,form,apply}=await open(t,{...options,observe:()=>({status:hidden?"BLOCKED":"READY"})});
  await click("Подключить");
  await fill("Граф (JSON)",JSON.stringify(request.graph));
  put(path+"tasks.md",original.replace("Реализовать","Проверить"));
  await click("Просмотреть изменения",form);
  assert.match(await form.innerText(),/STALE_REVISION/);
  assert.equal(await b("Подтвердить").count(),0);
  await click("Закрыть",form);
  put(path+"tasks.md",original);
  await click("Подключить");
  await fill("Граф (JSON)",JSON.stringify(request.graph));
  await click("Просмотреть изменения",form);
  await apply();
  assert.match(await page.locator("#notice").textContent(),/Реализовать API/);
  hidden=true;
  await click("Обновить");
  assert.doesNotMatch(await page.locator("main").textContent(),/Реализовать API/);
  await click("Диагностика",page.locator("nav"));
  assert.match(await page.locator("main").innerText(),/ACCESS_UNAVAILABLE/);
});

test("C16. Без Desktop можно скопировать ограниченный контекст. Содержимое Markdown безопасно",async t=>{
  const {options,request,api,id,put,path,original}=await catalog(t);
  put(path+"tasks.md",original.replace("API","API <script>throw 1</script>"));
  const {stamp}=await call(api,request);
  await call(api,{id,action:"activate",expected:stamp});
  const {page,click,form,b,field,fill}=await open(t,options);
  assert.equal(await page.locator("main script").count(),0);
  assert.match(await page.locator("main").innerText(),/<script>/);
  await fill("Фильтр","нет совпадений");
  for(const mode of ["table","board","tree","graph","matrix","markdown","list"]) {
    await field("Представление").selectOption(mode);
    assert.equal(await b("T-01").count(),0);
  }
  await click("EN");
  assert.equal(await field("Filter").inputValue(),"нет совпадений");
  await click("RU");
  await fill("Фильтр","T-01");
  assert.ok(await b("T-01").isVisible());
  await click("Desktop");
  assert.match(await form.innerText(),/DESKTOP_NOT_CONNECTED/);
  assert.equal(await b("Поручить задачу",form).isDisabled(),true);
  await page.context().grantPermissions(["clipboard-read","clipboard-write"]);
  await click("Скопировать контекст",form);
  assert.match(await page.evaluate(()=>navigator.clipboard.readText()),/Только обсуждение.*\nadd-catalog\nT-01/);
});

test("C16. Desktop не расширяет поручение. Согласие на текущие права и проверка очереди",async t=>{
  const {options,request,root,api,id,unit}=await catalog(t);
  const {stamp}=await call(api,request);
  await call(api,{id,action:"activate",expected:stamp});
  const queue=[];
  let calls=0;
  const desktop={
    probe:()=>({canOpen:true,canDiscuss:true,canImplement:true,permissions:"desktop-current",profileHash:"local"}),
    read:id=>({id,cwd:root,status:{type:"idle"}}),confirmIntent:()=>true,lookup:()=>({status:"UNKNOWN"}),
    queue:()=>({data:queue,nextCursor:null}),
    turns:()=>({data:[{id:"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",status:"completed",completedAt:1}],nextCursor:null}),
    enqueue:()=>{calls++;return {queueId:"one"};}
  };
  const {click,b,field,fill,form}=await open(t,{...options,desktop});
  await click("Desktop");
  await fill("ID чата","bound");
  await click("Поручить задачу",form);
  assert.match(await form.innerText(),/только указанный пункт/);
  assert.match(await form.innerText(),new RegExp(unit));
  assert.equal(await b("Подтвердить",form).isDisabled(),true);
  await field("Разрешаю текущие права Desktop").check();
  queue.push({id:"one",clientUserMessageId:"other"});
  await click("Подтвердить",form);
  assert.match(await form.innerText(),/CODEX_BUSY/);
  assert.equal(calls,0);
  assert.deepEqual(Object.keys(ready(await api.read({id,action:"status"})).progress),[]);
});

test("C19. Открытый этап, поставка эпика и обязательная проверка с разными основаниями",async t=>{
  const {api,options,id,request}=await catalog(t);
  request.graph.settings={delivery:{strategy:"stage",provider:"git",target:"main",epic:"topic",stageTarget:"topic",epicMerge:"git"}};
  request.graph.checks=[{id:"CHECK-01",type:"contract",scenarios:["Works"]}];
  const {stamp}=await call(api,request);
  await call(api,{id,action:"activate",expected:stamp});
  const {page,click,b,form,size}=await open(t,options);
  const main=page.locator("main"),nav=page.locator("nav");
  await click("Закрытие",nav);
  await size(375,754);
  const text=await main.innerText();
  assert.match(text,/Этапы\s+T-01\s+В очереди/);
  assert.match(text,/Поставка эпика\s+topic → main/);
  assert.match(text,/DELIVERY_BASIS\s+@integration/);
  assert.match(text,/Обязательные проверки\s+Нет подтверждения\s+NOT_OBSERVED\s+CHECK-01/);
  assert.doesNotMatch(text,/Разрешено|\{\}|\[\]/);
  await click("Открыть проверки",main);
  assert.match(await main.innerText(),/CHECK-01/);
  await click("Закрытие",nav);
  await click("Открыть поставку",main);
  assert.match(await main.innerText(),/@integration/);
  await click("Закрытие",nav);
  await click("Закрыть план");
  assert.match(await form.innerText(),/ARCHIVE_OPEN_TASK/);
  assert.equal(await b("Подтвердить",form).count(),0);
  await click("Открыть задачу T-01",form);
  assert.equal(await form.isVisible(),false);
  assert.equal(await page.locator("h1").innerText(),"Моя работа");
  assert.match(await main.innerText(),/Реализовать API/);
  await click("EN");
  await click("Closure",nav);
  assert.match(await main.innerText(),/Epic delivery\s+topic → main/);
  assert.match(await main.innerText(),/Required checks\s+Unknown/);
  await click("Complete plan");
  assert.equal(await b("Open task T-01",form).count(),1);
});

test("C19. Переход к задаче не подменяет скрытый план другим планом или новым поколением",async t=>{
  const {api,options,id,request}=await catalog(t);
  const draft=await call(api,request);
  await call(api,{id,action:"activate",expected:draft.stamp});
  await call(api,{action:"create",id:"other-plan"});
  let hidden=false;
  const {page,click,form,field}=await open(t,{...options,
    observe:({id:target})=>({status:hidden&&target===id?"BLOCKED":"READY"})});
  assert.equal(await field("Изменение").inputValue(),id);
  for(const condition of ["hidden","replaced"]) {
    await click("Закрытие",page.locator("nav"));
    await click("Закрыть план");
    assert.match(await form.innerText(),/ARCHIVE_OPEN_TASK/);
    hidden=condition==="hidden";
    if(!hidden) {
      const current=ready(await api.read({id,action:"status"}));
      current.stamp.generation++;
      await page.route("**/api/core",route=>route.request().postDataJSON().input.action==="status"?
        route.fulfill({json:current}):route.continue());
    }
    await click("Открыть задачу T-01",form);
    assert.equal(await field("Изменение").inputValue(),id);
    assert.equal(await page.locator("h1").innerText(),"Закрытие");
    assert.match(await form.innerText(),/STALE_REVISION/);
    await click("Закрыть",form);
    hidden=false;
    if(condition==="hidden") await click("Обновить");
  }
});

test("C19. Отсутствие заключения о реализации ведёт к недостающим проверкам",async t=>{
  const {api,options,id,unit,request}=await catalog(t);
  request.graph.settings={checks:{verifyImplementation:true}};
  const draft=await call(api,request);
  const active=await call(api,{id,action:"activate",expected:draft.stamp});
  await call(api,{id,action:"finish",unit,expected:active.stamp});
  const result="a".repeat(64);
  const {page,click,b,form}=await open(t,{...options,outcomeFacts:{result},publication:{assess:()=>({result})}});
  await click("Закрытие",page.locator("nav"));
  await click("Закрыть план");
  assert.match(await form.innerText(),/NOT_VERIFIED\s+verification/);
  assert.equal(await b("Открыть проверки",form).count(),1);
  await click("Открыть проверки",form);
  assert.equal(await page.locator("h1").innerText(),"Проверки");
  assert.match(await page.locator("main").innerText(),/NOT_VERIFIED[\s\S]*completeness/);
});

test("C19. Обязательное заключение без отдельных проверок доступно при закрытии",async t=>{
  const {api,options,id,request}=await catalog(t);
  request.graph.settings={checks:{verifyImplementation:true}};
  const draft=await call(api,request);
  const active=await call(api,{id,action:"activate",expected:draft.stamp});
  const result="a".repeat(64);
  const findings=["completeness","correctness","architecture","scenarios","regressions","scope","documentation"]
    .map(area=>({area,subject:{kind:"plan",id},revision:active.stamp.intent,result,
      authorized:true,revoked:false,source:"test",kind:"behavior",location:"code",reason:"reviewed",
      observed:"works",recommendation:"keep",gaps:[],severity:"info",status:"VERIFIED"}));
  const {page,click}=await open(t,{...options,outcomeFacts:{result,verification:{findings}}});
  await click("Закрытие",page.locator("nav"));
  const main=page.locator("main");
  assert.doesNotMatch(await main.innerText(),/Нет проверок/);
  assert.match(await main.innerText(),/Заключение о реализации\s+Разрешено/);
  await click("Открыть проверки",main);
  assert.match(await main.innerText(),/completeness/);
});

test("C19. Отказ из-за поставки ведёт к доказательствам даже при совпадении ID с задачей и пройденной проверкой",async t=>{
  const {open:client,options,id,unit,request,put}=await catalog(t);
  request.graph.settings={delivery:{strategy:"stage",provider:"git",target:"main",epic:"topic",stageTarget:"topic",epicMerge:"git"}};
  request.graph.checks=[{id:unit,type:"contract",required:true}];
  put("version","1");
  const runners={[unit]:{files:["version"],version:"1",run:()=>({passed:true,complete:true,observed:"Есть ответы",
    artifact:"run.log",limitations:"web",performer:"alice",selected:1,executed:1,failed:0,skipped:0})}};
  const result="a".repeat(64);
  const facts={runners,outcomeFacts:{result},publication:{assess:()=>({result})}};
  const api=client(facts);
  const {stamp}=await call(api,request);
  const active=await call(api,{id,action:"activate",expected:stamp});
  const {stamp:expected}=await call(api,{id,action:"finish",unit,expected:active.stamp});
  const {observations:evidence}=await call(api,{id,action:"verify",expected});
  const core={...facts,evidence};
  const refusal=await client(core).preview({id,action:"complete",expected});
  assert.ok(refusal.reasons.some(r=>r.target===unit&&r.code==="DELIVERY_MISSING"));
  assert.equal(refusal.coverage.checks[unit],true,JSON.stringify(refusal.coverage));
  const {page,click,b,form}=await open(t,{...options,...core});
  await click(unit,page.locator("[data-units]"));
  assert.equal(await b("Вернуться к очереди").count(),1);
  await click("Закрытие",page.locator("nav"));
  await click("Закрыть план");
  assert.match(await form.innerText(),/DELIVERY_MISSING\s+@integration/);
  assert.equal(await b("Подтвердить",form).count(),0);
  assert.equal(await b("Открыть задачу T-01",form).count(),0);
  assert.equal(await b("Открыть проверки",form).count(),0);
  assert.equal(await b("Открыть поставку",form).count(),1);
  await click("Открыть поставку",form);
  assert.equal(await form.isVisible(),false);
  assert.equal(await page.locator("h1").innerText(),"Поставка");
  assert.match(await page.locator("main").innerText(),/DELIVERY_MISSING\s+@integration/);
  await click("Моя работа",page.locator("nav"));
  assert.equal(await b("Вернуться к очереди").count(),1);
});

test("C19. Отказ GitLab при закрытии сохраняет маршрут эпика и переход к поставке",async t=>{
  const {options,open:client,pkg,id,unit,request}=await catalog(t);
  const server="git.example.invalid",project="store";
  request.graph.settings={delivery:{strategy:"stage",provider:"gitlab",server,target:"main",
    epic:"topic",stageTarget:"topic",epicMerge:"mr",jobs:["build"]}};
  let state="opened";
  const deliverySource=pkg.createGitLabObservations({server,project,
    link:request=>({...request,iid:request.from?2:1,source:request.from??"work",input:"a".repeat(40)}),
    merge:({source,target,iid,input})=>({server,project,source,target,iid,input,state,
      complete:true,revoked:false,author:"alice",head:"b".repeat(40),method:"merge",
      ...(state==="merged"&&{output:"b".repeat(40),preserved:true,reachable:true})}),
    pipeline:({input})=>({server,project,input,id:1,status:"failed",complete:true}),
    jobs:({input})=>({page:1,total:1,next:null,rows:[{server,project,id:1,pipeline:1,input,
      name:"build",status:"failed",retried:false}]})
  });
  const route={preservation:true,jobs:{build:true}};
  const facts={deliverySource,revisionFacts:{deliveryCapabilities:{topic:route,main:route}}};
  const api=client(facts);
  const challenge=await api.preview(request);
  const {stamp}=await call(api,{...request,operationId:challenge.operationId,ciConfirmation:challenge.ci.digest});
  const active=await call(api,{id,action:"activate",expected:stamp});
  await call(api,{id,action:"finish",unit,expected:active.stamp});
  const {page,click,b,form}=await open(t,{...options,...facts});
  for(const [mr,reason] of [["opened","MR_NOT_MERGED"],[undefined,"GITLAB_INCOMPLETE"],["merged","CI_FAILED"]]) {
    state=mr;
    await click("Закрытие",page.locator("nav"));
    await click("Закрыть план");
    assert.match(await form.innerText(),new RegExp(reason));
    assert.equal(await b("Подтвердить",form).count(),0);
    assert.equal(await b("Открыть поставку",form).count(),1);
    await click("Открыть поставку",form);
    assert.equal(await page.locator("h1").innerText(),"Поставка");
    assert.match(await page.locator("main").innerText(),new RegExp(reason));
    await click("Закрытие",page.locator("nav"));
    const closure=await page.locator("main").innerText();
    const verdict=mr?"Заблокировано":"Нет подтверждения";
    assert.match(closure,new RegExp(verdict+"\\s+"+reason));
    assert.match(closure,/План поставки/);
    assert.match(closure,/Поставка эпика\s+topic → main/);
  }
});

test("C19. После публикации причина отказа CI остаётся при переходе из сверки к поставке",async t=>{
  const {publicationEffects}=await installedModule("kernel/clients");
  const {request,id,pkg,unit,open:client,options}=await catalog(t);
  const server="git.example.invalid",project="store",input="a".repeat(40),head="b".repeat(40),base="c".repeat(40);
  const result="1".repeat(64);
  request.graph.settings={closure:{publication:"included"},
    delivery:{strategy:"plan",provider:"gitlab",server,target:"main",jobs:["build"]}};
  let merged=false;
  const deliverySource=pkg.createGitLabObservations({server,project,
    link:r=>({...r,iid:1,input,source:"code"}),
    merge:()=>({server,project,iid:1,source:"code",target:"main",input,head,output:head,
      author:"alice",complete:true,revoked:false,method:"merge",reachable:true,preserved:true,state:"merged"}),
    pipeline:()=>({server,project,input,id:1,status:"success",complete:true}),
    jobs:()=>({page:1,total:1,next:null,rows:[{id:7,pipeline:1,server,project,input,name:"build",
      status:"failed",retried:false}]})});
  const publication={server,assess:()=>({result}),observe(origin,bundle){
    return {status:"READY",value:{origin,target:"main",base,server,project,reference:"mr-1",iid:1,
      input,source:"code",integrated:merged,head,merge:head,method:"merge",
      complete:true,diffVerified:true,activeAbsent:true,effects:publicationEffects(bundle)}};
  }};
  const facts={publication,deliverySource,outcomeFacts:{result,targetHeads:{main:base}},
    revisionFacts:{deliveryCapabilities:{main:{preservation:true,jobs:{build:true}}}}};
  const api=client(facts);
  const challenge=await api.preview(request);
  const draft=await call(api,{...request,operationId:challenge.operationId,ciConfirmation:challenge.ci.digest});
  const active=await call(api,{id,action:"activate",expected:draft.stamp});
  const {stamp:expected}=await call(api,{id,action:"finish",unit,expected:active.stamp});
  const cmd={id,action:"complete",expected};
  const {operationId,digest}=ready(await api.preview(cmd));
  assert.equal((await api.apply({...cmd,operationId,digest})).reasons[0].code,"PUBLICATION_PENDING");
  merged=true;
  const {page,click,b,form}=await open(t,{...options,...facts});
  await click("Сверить исход");
  await click("Подтвердить",form);
  assert.match(await form.innerText(),/CI_FAILED/);
  assert.equal(await b("Открыть поставку",form).count(),1);
  await click("Открыть поставку",form);
  assert.equal(await page.locator("h1").innerText(),"Поставка");
  const main=page.locator("main");
  assert.match(await main.innerText(),new RegExp(operationId));
  assert.match(await main.innerText(),/CI_FAILED/);
  assert.equal(await main.getByRole("button",{name:"Сверить исход",exact:true}).count(),1);
});

test("C19 P42. После публикации переход к проверкам показывает устаревшие входы",async t=>{
  const {copy}=await import("../qualification/changes.mjs");
  const {temp}=await import("../helpers/packed.mjs");
  const {mkdtempSync}=await import("node:fs");
  const {createCoreClient}=await installedModule("application/core-client");
  const {request,options}=copy(mkdtempSync(join(temp,"publish-")),"openspec").prepare("ADDED");
  const {id}=request;
  request.graph=structuredClone(request.graph);
  delete request.graph.units[0].paths;
  const reports=[];
  const core={...options,
    observe:()=>({evidence:reports,finishFacts:{...options.finishFacts,observations:reports}}),
    onVerification:({observations})=>reports.splice(0,reports.length,...observations)};
  const api=createCoreClient(core);
  t.after(()=>api.close());
  const draft=await call(api,request);
  const active=await call(api,{id,action:"activate",expected:draft.stamp});
  await call(api,{id,action:"verify",expected:active.stamp});
  await call(api,{id,action:"finish",unit:"S",expected:active.stamp});
  const {page,click,b,form}=await open(t,core);
  await click("Закрытие",page.locator("nav"));
  await click("Закрыть план");
  await click("Подтвердить",form);
  assert.match(await form.innerText(),/INPUT_CHANGED/);
  const status=ready(await api.read({id,action:"status"}));
  assert.deepEqual(status.nextActions,["verify","recover"]);
  const checks=ready(await api.read({id,action:"checks"}));
  assert.equal(checks.coverage.gaps[0].code,"INPUT_CHANGED");
  assert.equal(await b("Открыть проверки",form).count(),1);
  await click("Открыть проверки",form);
  assert.equal(await page.locator("h1").innerText(),"Проверки");
  assert.match(await page.locator("main").innerText(),/INPUT_CHANGED\s+C/);
  assert.equal(await page.locator("main").getByRole("button",{name:"Сверить исход",exact:true}).count(),1);
});

test("C19. Потеря ответа complete позволяет прочитать один протокол без автоматического повтора",async t=>{
  const {options,open:client,id,unit,request}=await catalog(t);
  const result="a".repeat(64),facts={outcomeFacts:{result},publication:{assess:()=>({result})}};
  const api=client(facts);
  const {stamp}=await call(api,request);
  const active=await call(api,{id,action:"activate",expected:stamp});
  await call(api,{id,action:"finish",unit,expected:active.stamp});
  const {page,click,b,form}=await open(t,{...options,...facts});
  await click("Закрытие",page.locator("nav"));
  await click("Закрыть план");
  const writes=[];
  await page.route("**/api/core",async route=>{
    const {method,input}=route.request().postDataJSON();
    if(method!=="apply") return route.continue();
    writes.push(input);
    const response=await route.fetch();
    ready(await response.json());
    // Сервер уже записал результат. В браузер пришло только начало JSON.
    await route.fulfill({response,body:"{"});
  });
  await click("Подтвердить",form);
  assert.match(await form.innerText(),/OUTCOME_UNKNOWN/);
  assert.equal(await b("Подтвердить",form).count(),0);
  await click("Закрыть",form);
  await click("Обновить");
  assert.equal(writes.length,1);
  assert.equal(writes[0].action,"complete");
  const {receipt}=ready(await api.read({id,action:"receipt"}));
  assert.match(await page.locator("main").innerText(),new RegExp("Протокол закрытия\\s+"+receipt.sha256));
  assert.equal(await b("Закрыть план").count(),0);
  assert.deepEqual(ready(await api.apply(writes[0])).receipt,receipt);
  const {events}=ready(await api.read({id,action:"history"}));
  assert.deepEqual(events.filter(e=>e.type==="complete").map(e=>e.operationId),[writes[0].operationId]);
});

test("B04 C19. Проверка, ревью, предмет приёмки, комплект и протокол закрытия",async t=>{
  const {api,options,id,unit,request}=await catalog(t);
  const result="a".repeat(64);
  const {stamp}=await call(api,request);
  const active=await call(api,{id,action:"activate",expected:stamp});
  await call(api,{id,action:"finish",unit,expected:active.stamp});
  const {page,click,form,apply}=await open(t,{...options,outcomeFacts:{result},
    publication:{assess:()=>({result})}});
  await click("Изменения",page.locator("nav"));
  assert.match(await page.locator("main").innerText(),/subjects/);
  await click("Проверки",page.locator("nav"));
  assert.match(await page.locator("main").innerText(),/excluded/);
  await click("Закрытие",page.locator("nav"));
  assert.equal(ready(await api.read({action:"history",id})).events.at(-1).type,"finish");
  const closure=await page.locator("main").innerText();
  assert.match(closure,/Этапы\s+T-01\s+Готово/);
  assert.match(closure,/Поставка\s+Не задана/);
  assert.match(closure,/Обязательные проверки\s+Нет проверок/);
  assert.doesNotMatch(closure,/Разрешено|\{\}|\[\]/);
  await click("Закрыть план");
  assert.match(await form.innerText(),/openspec\/changes\/archive\//);
  await apply();
  const receipt=ready(await api.read({id,action:"receipt"})).receipt;
  await click("Обзор",page.locator("nav"));
  assert.match(await page.locator("main").innerText(),new RegExp(receipt.sha256));
  await page.getByLabel("Представление",{exact:true}).selectOption("markdown");
  const text=await page.locator("main").innerText();
  assert.match(text,/Выполнено\s*1 \/ 1/);
  assert.match(text,/1\.1 T-01 Реализовать API/);
  assert.doesNotMatch(text,/- \[ \] 1\.1 T-01/);
});

test("C16. Связанный черновик требует отдельных согласий на текст, замысел и права",async t=>{
  const {root,options,pkg}=await catalog(t);
  const desktop={
    probe:()=>({canOpen:true,canPlan:true,canDiscuss:true,canImplement:true,permissions:"desktop-current",profileHash:"local"}),
    read:id=>({id,cwd:root,status:{type:"idle"}}),confirmIntent:()=>true,
    queue:()=>({data:[],nextCursor:null}),
    turns:()=>({data:[{id:"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",status:"completed",completedAt:1}],nextCursor:null})
  };
  const core={...options,desktop};
  const {page,click,b,field,fill,form,apply}=await open(t,core);
  const chat=async()=>{
    await click("Каталог",page.locator("nav"));
    await click("Desktop",page.locator("section"));
    await fill("ID чата","bound");
  };
  await chat();
  await click("Связать чат");
  await field("Разрешаю текущие права Desktop").check();
  await apply();
  const api=pkg.createCoreClient(core);
  const id="second",candidate={goal:"Проверить синхронизацию"};
  const inspection=await api.tools({tool:"desktop",mode:"preview",thread:"bound",intent:"plan",candidate,id});
  ready(inspection);
  await chat();
  await click("Создать из чата",form);
  await fill("ID изменения",id);
  await fill("Кандидат (JSON)",JSON.stringify(candidate));
  await click("Просмотреть изменения",form);
  assert.match(await form.innerText(),/Проверить синхронизацию/);
  for(const name of ["Подтверждаю замысел","Разрешаю текущие права Desktop","Подтверждаю точный текст"]) {
    assert.equal(await b("Подтвердить",form).isDisabled(),true);
    await field(name).check();
  }
  await apply();
  assert.equal(ready(await api.read({id,action:"status"})).plan.status,"draft");
});

test("P44. Отметка OpenSpec не подменяет подтверждённый результат",async t=>{
  const {options,put,path,original}=await catalog(t);
  put(path+"tasks.md",original.replace("[ ]","[x]"));
  const {page,field}=await open(t,options);
  const text=()=>page.locator("main").innerText();
  assert.match(await text(),/Отмечено в OpenSpec\s*1 \/ 1/);
  assert.match(await text(),/Выполнено\s*0 \/ 1/);
  await field("Представление").selectOption("markdown");
  assert.match(await text(),/- \[x\] 1\.1 Реализовать API/);
});

for(const action of ["attach","revise"]) test("C06. После отзыва права остаётся исходный запрос "+action,async t=>{
  const {api,options,id,request}=await catalog(t);
  if(action==="revise") await call(api,request);
  let deny=false,intercept=true;
  const {page,click,fill,form,idle,apply}=await open(t,{...options,observe:async({action:op})=>{
    if(intercept&&(await api.read({id,action:"history"})).pending?.length) deny=true;
    return {status:deny&&op===action?"BLOCKED":"READY"};
  }});
  await click(action==="attach"?"Подключить":"Изменить план");
  const graph=action==="attach"?request.graph:{settings:{checks:{policy:"strict"}}};
  await fill("Граф (JSON)",JSON.stringify(graph));
  await click("Просмотреть изменения",form);
  await click("Подтвердить",form);
  assert.match(await form.innerText(),/ACCESS_UNAVAILABLE/);
  const [key]=ready(await api.read({id,action:"status"})).pending;
  intercept=deny=false;
  await page.reload();await idle();
  await click("Повторить запрос");
  assert.match(await form.innerText(),new RegExp(key.operationId));
  assert.match(await form.innerText(),new RegExp(key.digest));
  assert.match(await form.innerText(),new RegExp('"action": "'+action+'"'));
  await apply();
  assert.equal(ready(await api.read({id,action:"status"})).pending.length,0);
});

test("B06. Сравнение и граф учитывают фильтр, клавиатура переводит фокус к предшественнику",async t=>{
  const {activeFinish,stage}=await import("../helpers/core-finish.mjs");
  const units=[{...stage,id:"A",criterion:"Alpha"},{...stage,id:"B",criterion:"Bravo"},
    {...stage,id:"C",criterion:"Charlie",dependsOn:[{id:"A",condition:"done"},{id:"B",condition:"delivered"}]}];
  const {publicClient:client}=await activeFinish(t,{publicApi:true,units,rows:units,settings:{delivery:{strategy:"stage",provider:"git",target:"main"}}});
  const {page,field,fill,b,click,size}=await open(t,client("worker"));
  const content=page.locator("[data-units]");
  for(const [w,h] of [[1360,910],[375,754]]) {
    await size(w,h);
    await field("Представление").selectOption("graph");
    const go=b("Перейти к предшественнику A");
    assert.equal(await go.count(),1);
    await go.press("Enter");
    assert.match(await page.locator(":focus").innerText(),/Alpha/);
    assert.equal(await page.locator("h1").innerText(),"Обзор");
    await fill("Фильтр","Charlie");
    assert.equal(await go.count(),0);
    const text=await content.innerText();
    assert.match(text,/Вне выборки/);
    assert.match(text,/A \(done\)/);
    assert.match(text,/B \(delivered\)/);
    assert.match(text,/DEPENDENCY_(PENDING|CONDITION)/);
    assert.doesNotMatch(text,/Alpha|Bravo/);
    await field("Представление").selectOption("compare");
    for(const lang of ["EN","RU"]) {
      await click(lang);
      assert.match(await content.innerText(),/Charlie/);
      assert.doesNotMatch(await content.textContent(),/Alpha|Bravo/);
      await size(w,h);
    }
    await fill("Фильтр","");
  }
});

test("B07. Из причины отказа к предшественнику вне выборки и общей проверке с возвратом фокуса",async t=>{
  const {id,path,put,api,options}=await catalog(t);
  put(path+".openspec.yaml","schema: spec-driven\n");
  put(path+"proposal.md","# Change: Catalog\n\n## Why\nFind items faster.\n\n## What Changes\nAdd search.\n"+
    "\n## Capabilities\n\n### New Capabilities\n- `search`: Search by name\n");
  put(path+"specs/search/spec.md","## Purpose\nCustomers can find a product in a large catalog by typing its name.\n"+
    "\n## ADDED Requirements\n\n### Requirement: Product search\nThe system SHALL match names.\n"+
    "\n#### Scenario: Exact match\n- **WHEN** a name is entered\n- **THEN** show the matching product\n");
  put(path+"tasks.md","## 1. Каталог\n- [ ] 1.1 A Создать индекс\n- [ ] 1.2 B Добавить поле поиска\n- [ ] 1.3 C Подключить поиск\n");
  const graph={
    units:[{id:"A",kind:"stage",criterion:"Индекс содержит названия товаров"},
      {id:"B",kind:"stage",criterion:"Поле принимает название товара"},
      {id:"C",kind:"stage",criterion:"Покупатель видит результаты",dependsOn:["A",{id:"B",condition:"delivered"}]}],
    settings:{delivery:{strategy:"stage",provider:"git",target:"main"}},
    preparation:{areas:[{area:"search"}]},
    requirements:[{id:"D-01",area:"search",name:"Product search",rule:"query",operation:"ADDED",units:["A","B","C"],checks:["CHECK-01"]}],
    checks:[{id:"CHECK-01",type:"contract",scenarios:["Exact match"]}]
  };
  const {stamp}=await call(api,{id,action:"attach",graph});
  await call(api,{id,action:"activate",expected:stamp});
  const {page,field,fill,b,click,idle,size,form}=await open(t,options);
  const content=page.locator("[data-units]");
  for(const [w,h] of [[1360,910],[375,754]]) for(const en of [false,true]) {
    if(en) await click("EN");
    const filter=en?"Filter":"Фильтр",view=en?"View":"Представление";
    await size(w,h);
    await field(view).selectOption("graph");
    await fill(filter,"Покупатель");
    await b("C",content).press("Enter");
    await idle();
    const refusal=page.locator(":focus");
    assert.match(await refusal.innerText(),/DEPENDENCY_PENDING/);
    assert.match(await refusal.innerText(),en?/Finish A first/:/Сначала завершите A/);
    const openA=b(en?"Open predecessor A":"Открыть предшественника A");
    const bounds=await openA.boundingBox();
    assert.ok(bounds.y>=0&&bounds.y+bounds.height<=h);
    await page.keyboard.press("Tab");
    assert.ok(await openA.evaluate(node=>node===document.activeElement));
    await page.keyboard.press("Enter");
    assert.match(await form.innerText(),/Создать индекс/);
    await b(en?"Back to C":"Вернуться к C",form).press("Enter");
    assert.ok(await openA.evaluate(node=>node===document.activeElement));
    await content.getByText(en?"Dependencies as text":"Связи текстом",{exact:true}).press("Enter");
    const edges=await content.locator("ul").innerText();
    assert.match(edges,/C → A \(done\).*DEPENDENCY_PENDING/);
    assert.match(edges,/C → B \(delivered\)/);
    assert.doesNotMatch(edges,/C → B .*DEPENDENCY_PENDING/);
    for(const predecessor of ["A","B"]) {
      const link=b((en?"Open predecessor ":"Открыть предшественника ")+predecessor,content);
      await link.press("Enter");
      assert.match(await form.innerText(),predecessor==="A"?/Создать индекс/:/Добавить поле поиска/);
      await form.locator("summary").filter({hasText:"D-01"}).press("Enter");
      const requirement=await form.innerText();
      assert.match(requirement,/Product search/);
      assert.match(requirement,/Exact match/);
      assert.match(requirement,/A, B, C/);
      assert.match(requirement,/CHECK-01/);
      assert.equal(await form.locator("pre:visible").count(),0);
      await size(w,h);
      await page.keyboard.press("Escape");
      assert.ok(await link.evaluate(node=>node===document.activeElement));
      assert.equal(await field(filter).inputValue(),"Покупатель");
      assert.doesNotMatch(await content.innerText(),/Создать индекс|Добавить поле поиска/);
    }
    await field(view).selectOption("matrix");
    assert.match(await content.innerText(),/CHECK-01/);
    await content.locator("summary").filter({hasText:"D-01"}).press("Enter");
    assert.match(await content.innerText(),/Exact match/);
    await click(en?"Back to queue":"Вернуться к очереди");
    if(en) await click("RU");
  }
});

test("B08. После завершения A и B отказ указывает на неподтверждённую поставку B",async t=>{
  const {activeFinish,stage,ready}=await import("../helpers/core-finish.mjs");
  const {prepareFinish,applyFinish}=await installedModule("application/core-actions");
  const units=[{...stage,id:"A"},{...stage,id:"B",criterion:"Поставить поиск"},
    {...stage,id:"C",criterion:"Покупатель видит результаты",dependsOn:["A",{id:"B",condition:"delivered"}]}];
  const {stamp,client,publicClient}=await activeFinish(t,{publicApi:true,units,rows:units,
    settings:{delivery:{strategy:"stage",provider:"git",target:"main"}}});
  const worker=client("worker");
  let expected=stamp;
  for(const unit of ["A","B"]) {
    const preview=ready(await prepareFinish(worker,{unit,expected}));
    expected=ready(await applyFinish(worker,preview)).stamp;
  }
  const {page,click,b,field,fill,form}=await open(t,publicClient("worker"));
  await field("Представление").selectOption("graph");
  await fill("Фильтр","Покупатель");
  await click("C");
  const refusal=page.locator("section > .card");
  assert.match(await refusal.innerText(),/DELIVERY_(MISSING|BASIS)/);
  assert.doesNotMatch(await refusal.innerText(),/DEPENDENCY_PENDING/);
  assert.match(await refusal.innerText(),/Проверьте поставку B/);
  await b("Открыть предшественника B",refusal).press("Enter");
  assert.match(await form.innerText(),/Поставить поиск/);
  await page.keyboard.press("Escape");
  await click("EN");
  assert.match(await refusal.innerText(),/Check delivery of B/);
  assert.ok(await b("Open predecessor B",refusal).isVisible());
});

test("B09. Отказ внешнего плана не направляет к локальному предшественнику с тем же ID",async t=>{
  const {id,path,put,api,options,open:client}=await catalog(t);
  const {waitSubject}=await installedModule("kernel/decision/links");
  put(path+"tasks.md","## 1. Каталог\n- [ ] 1.1 A Индекс\n- [ ] 1.2 C Поиск\n- [ ] 1.3 X Кеш\n- [ ] 1.4 D Сброс\n");
  const units=[{id:"A",kind:"stage",criterion:"Индекс готов"},
    {id:"C",kind:"stage",criterion:"Поиск работает",dependsOn:["A"]},
    {id:"X",kind:"stage",criterion:"Кеш работает"},{id:"D",kind:"stage",criterion:"Кеш очищается",dependsOn:["X"]}];
  const {stamp}=await call(api,{id,action:"attach",graph:{units,noDeltaReason:"Internal change"}});
  const supplier={...stamp,id:"supplier",units:[units[0]],settings:{execution:{dependency:"done"},delivery:{strategy:"none"}}};
  const link={type:"depends-on",condition:"done",source:"registry",from:waitSubject(stamp,units[1]),to:waitSubject(supplier,units[0])};
  const facts={revisionFacts:{links:[link],workspacePlans:[supplier]},workFacts:{satisfies:()=>false},
    finishFacts:{criteria:{A:true}}};
  const worker=client(facts);
  const active=await call(worker,{id,action:"activate",expected:stamp});
  await call(worker,{id,action:"finish",unit:"A",expected:active.stamp});
  const {page,click,b,field}=await open(t,{...options,...facts});
  await field("Представление").selectOption("graph");
  await click("C");
  const refusal=page.locator("section > .card");
  assert.match(await refusal.innerText(),/DEPENDENCY_CONDITION/);
  assert.equal(await b("Открыть предшественника A",refusal).count(),0);
  await page.getByText("Связи текстом",{exact:true}).press("Enter");
  assert.doesNotMatch(await page.locator("[data-units] ul").innerText(),/DEPENDENCY_CONDITION/);
  await click("D");
  assert.match(await refusal.innerText(),/DEPENDENCY_PENDING/);
  assert.ok(await b("Открыть предшественника X",refusal).isVisible());
});

test("B10. Матрица учитывает проверки проекта и предков, исключая соседнюю задачу",async t=>{
  const {activeFinish}=await import("../helpers/core-finish.mjs");
  const {publicClient}=await activeFinish(t,{publicApi:true,
    constraints:{checks:{rules:[{id:"project-lint",type:"lint"}]}},
    checks:[{id:"stage-contract",type:"contract",unit:"S"},{id:"other-check",type:"unit",unit:"T-02"}]});
  const {page,field}=await open(t,publicClient("worker"));
  await field("Представление").selectOption("matrix");
  const checks=await page.getByRole("row").filter({hasText:"T-01"}).getByRole("cell").last().innerText();
  assert.match(checks,/project-lint/);
  assert.match(checks,/stage-contract/);
  assert.doesNotMatch(checks,/other-check/);
});

test("B11. Задача наследует зависимость этапа без внешней связи соседней задачи",async t=>{
  const {id,path,put,api,options,open:client}=await catalog(t);
  const {waitSubject}=await installedModule("kernel/decision/links");
  put(path+"tasks.md","## 1. Каталог\n- [ ] 1.1 A Индекс\n- [ ] 1.2 T Поиск\n- [ ] 1.3 X Кеш\n");
  const units=[{id:"A",kind:"stage",criterion:"Индекс готов"},
    {id:"S",kind:"stage",criterion:"Каталог готов",dependsOn:["A"]},
    {id:"T",kind:"task",parent:"S",criterion:"Поиск работает"},
    {id:"X",kind:"task",parent:"S",criterion:"Кеш работает"}];
  const {stamp}=await call(api,{id,action:"attach",graph:{units,noDeltaReason:"Internal change"}});
  const supplier={...stamp,id:"supplier",units:[units[0]],settings:{execution:{dependency:"done"},delivery:{strategy:"none"}}};
  const link={type:"depends-on",condition:"done",source:"registry",from:waitSubject(stamp,units[3]),to:waitSubject(supplier,units[0])};
  const facts={revisionFacts:{links:[link],workspacePlans:[supplier]}};
  await call(client(facts),{id,action:"activate",expected:stamp});
  const {page,fill,click,b,form}=await open(t,{...options,...facts});
  await fill("Фильтр","Поиск");
  await click("T");
  const refusal=page.locator("section > .card");
  assert.match(await refusal.innerText(),/DEPENDENCY_PENDING/);
  assert.match(await refusal.innerText(),/Сначала завершите A/);
  await b("Открыть предшественника A",refusal).press("Enter");
  assert.match(await form.innerText(),/Индекс готов/);
  await b("Вернуться к T",form).press("Enter");
});

test("B05. Выбор этапа в verify запускает один обработчик только после подтверждения",async t=>{
  const {activeFinish,stage}=await import("../helpers/core-finish.mjs");
  const units=[{...stage,id:"S1",paths:["src/a"]},{...stage,id:"S2",paths:["src/b"]}];
  const checks=units.map(({id:unit})=>({id:"check-"+unit,unit,type:"contract"}));
  const {publicClient:client,root}=await activeFinish(t,{publicApi:true,units,rows:units,checks});
  writeFileSync(join(root,"version"),"1");
  const calls=[];
  const runners=Object.fromEntries(checks.map(({id})=>[id,{version:"1",files:["version"],run:()=>{
    calls.push(id);
    return {passed:true,complete:true,observed:"Проверено "+id,artifact:"run.log",limitations:"web",
      performer:"alice",selected:1,executed:1,failed:0,skipped:0};
  }}]));
  const {page,click,field,fill,form}=await open(t,{...client("worker"),runners});
  await click("Проверки",page.locator("nav"));
  await click("Запустить проверки");
  await field("Режим").selectOption("stage");
  await fill("Область","S1");
  await click("Просмотреть изменения",form);
  assert.deepEqual(calls,[]);
  assert.match(await form.innerText(),/check-S1/);
  await click("Подтвердить",form);
  assert.deepEqual(calls,["check-S1"]);
  assert.match(await form.innerText(),/Проверено check-S1/);
  assert.match(await form.innerText(),/check-S2/);
});

for(const change of ["перестановка","удаление"]) test("P44. Нарушение привязки OpenSpec · "+change,async t=>{
  const {activeFinish}=await import("../helpers/core-finish.mjs");
  const {publicClient:client,put,read}=await activeFinish(t,{publicApi:true,exclusivity:"task"});
  const worker=client("worker");
  const {page,click,b}=await open(t,worker);
  assert.equal(await b("T-01").count(),1);
  const source=read(worker).toString("utf8");
  const [header,title,first,tail,second,rest]=source.split("\r\n");
  const reordered=[header,title,second.replace("[ ]","[x]"),rest,...change==="перестановка"?[first,tail]:[]];
  put("tasks.md",reordered.join("\r\n")+"\r\n");
  await click("Обновить");
  assert.equal(await b("T-01").count(),0);
  assert.equal(await b("Зарезервировать").count(),0);
  assert.equal(await b("Изменить план").isEnabled(),true);
  const current=await page.locator("[data-current-tasks]").innerText();
  assert.match(current,/Требуется пересмотр/);
  assert.match(current,/\[x\] 1\.2 T-02/);
  assert.doesNotMatch(current,/\[x\] 1\.1 T-01/);
  assert.equal(current.includes("1.1 T-01"),change==="перестановка");
});

test("C06. Переход на доступный план B при отзыве чтения A сохраняет повтор A",async t=>{
  const {api,options,id,request}=await catalog(t);
  const other="available";
  await call(api,{action:"create",id:other});
  let deny=false,intercept=true;
  const {page,click,fill,field,form,idle,apply}=await open(t,{...options,observe:async({id:target})=>{
    if(intercept&&(await api.read({id,action:"history"})).pending?.length) deny=true;
    return {status:deny&&target===id?"BLOCKED":"READY"};
  }});
  const select=async name=>{await field("Изменение").selectOption(name);await idle();};
  await select(id);
  await click("Подключить");
  await fill("Граф (JSON)",JSON.stringify(request.graph));
  await click("Просмотреть изменения",form);
  await click("Подтвердить",form);
  assert.match(await form.innerText(),/ACCESS_UNAVAILABLE/);
  await click("Закрыть",form);
  assert.equal(await field("Изменение").inputValue(),other);
  const [key]=ready(await api.read({id,action:"status"})).pending;
  intercept=deny=false;
  await page.reload();await idle();
  await select(id);
  await click("Повторить запрос");
  assert.match(await form.innerText(),new RegExp(key.operationId));
  assert.match(await form.innerText(),new RegExp(key.digest));
  await apply();
  assert.equal(ready(await api.read({id,action:"status"})).pending.length,0);
  assert.match(await page.locator("#notice").textContent(),/Реализовать API/);
  deny=true;
  await select(other);
  assert.equal(await field("Изменение").inputValue(),other);
  assert.doesNotMatch(await page.locator("main").textContent(),/Реализовать API|Internal change/);
});
