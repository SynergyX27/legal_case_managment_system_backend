import test from "node:test";
import assert from "node:assert/strict";
import {PGlite} from "@electric-sql/pglite";
import {PGLiteSocketServer} from "@electric-sql/pglite-socket";

test("new onboarding: enrollment, manual mode, escalation, private documents, answer corrections and completion",async()=>{
 const db=await PGlite.create(),socket=new PGLiteSocketServer({db,host:"127.0.0.1",port:0});
 await socket.start();
 const port=socket.getServer?.()?.address()?.port??socket.server?.address()?.port??socket.port;
 Object.assign(process.env,{NODE_ENV:"test",DATABASE_URL:`postgresql://test:test@127.0.0.1:${port}/test`,DB_SSL_MODE:"disable",DB_POOL_MAX:"1",
 SESSION_SECRET:"test-onboarding-session-secret-abcdefghijklmnopqrstuvwxyz",APP_ENCRYPTION_KEY:"a".repeat(64),APP_ORIGIN:"http://localhost:8080",
 DROPBOX_REDIRECT_URI:"http://localhost:8080/callback"});
 const {pool}=await import("../src/config/database.js"),{migrate}=await import("../scripts/migrate.js"),
 {createApp}=await import("../src/app.js"),{hashPassword}=await import("../src/services/password.service.js");
 let server;
 try{
  await migrate();
  const password="Test-password-12345",hash=await hashPassword(password);
  await pool.query("INSERT INTO legalflow.users(id,name,email,username,password_hash,role) VALUES('owner','Owner','owner@test.invalid','owner',$1,'owner')",[hash]);
  server=createApp().listen(0,"127.0.0.1");await new Promise(r=>server.once("listening",r));
  const base=`http://127.0.0.1:${server.address().port}/api`;
  async function call(path,method="GET",body,token){
   const form=body instanceof FormData;
   const r=await fetch(base+path,{method,headers:{...(!form&&body?{"Content-Type":"application/json"}:{}),...(token?{Authorization:"Bearer "+token}:{})},
    body:body?(form?body:JSON.stringify(body)):undefined});
   return {status:r.status,data:await r.json()};
  }
  const login=identity=>call("/mobile/auth/login","POST",{identity,password});
  const owner=await login("owner");assert.equal(owner.status,200);

  const form=new FormData();
  for(const [k,v] of Object.entries({firstName:"New",lastName:"Crew",email:"new@test.invalid",username:"newcrew",area:"New York",password}))form.append(k,v);
  const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a1cAAAAASUVORK5CYII=","base64");
  form.append("file",new Blob([png],{type:"image/png"}),"photo.png");
  form.append("termsVersion",(await call("/terms-of-use")).data.version);
  assert.equal((await call("/mobile/auth/employee-register","POST",form)).status,201);
  const list=await call("/onboarding/office","GET",undefined,owner.data.token);
  const member=list.data[0].member;
  assert.equal((await call("/onboarding/"+member+"/registration","POST",{approve:true},owner.data.token)).status,200);
  const token=(await login("newcrew")).data.token,office=owner.data.token;
  const mine=async()=> (await call("/onboarding/v2/mine","GET",undefined,token)).data;
  const post=(path,body,t=office)=>call(path,"POST",body,t);
  const put=(path,body,t=office)=>call(path,"PUT",body,t);
  const snapshot=await mine();assert.equal(snapshot.items.length,9);assert.equal(snapshot.color,"Green");
  const total=snapshot.items.filter(i=>i.kind==="questions").reduce((n,i)=>n+i.questions.length,0);assert.equal(total,62);
  const availabilityBody={day:new Date().toISOString().slice(0,10),start:"09:00",end:"17:00",off:false,timezone:"UTC",position:{lat:1,lng:1}};
  assert.equal((await put("/taskboard/availability",availabilityBody,token)).status,200);
  assert.equal((await put("/onboarding/mine",{answers:{},submit:true},token)).status,409);
  assert.equal((await call("/onboarding/v2/office","GET",undefined,token)).status,403);
  const {processOnboardingReminders}=await import("../src/controllers/onboarding-v2.controller.js");
  // A prior approved member is grandfathered; no new enrollment is created.
  await pool.query("INSERT INTO legalflow.users(id,name,email,username,password_hash,role,status) VALUES('legacy','Legacy','legacy@test.invalid','legacy',$1,'crew','Active')",[hash]);
  await pool.query("INSERT INTO legalflow.crew_onboarding(member,registration,status) VALUES('legacy','Approved','Completed')");
  await pool.query("UPDATE legalflow.onboarding_enrollments SET next_from=now()-interval '20 days' WHERE member=$1",[member]);
  await put("/onboarding/v2/office/"+member+"/mode",{mode:"manual"});
  await pool.query("UPDATE legalflow.onboarding_enrollments SET next_from=now()-interval '20 days' WHERE member=$1",[member]);
  await processOnboardingReminders();assert.equal((await mine()).stage,0);
  await put("/onboarding/v2/office/"+member+"/mode",{mode:"automatic"});
  for(let stage=1;stage<=4;stage++){
   await pool.query("UPDATE legalflow.onboarding_enrollments SET next_from=now()-interval '20 days' WHERE member=$1",[member]);
   await processOnboardingReminders();assert.equal((await mine()).stage,stage);
   await processOnboardingReminders();assert.equal((await mine()).stage,stage);
  }
  assert.equal((await mine()).color,"Red");
  assert.equal((await put("/taskboard/availability",availabilityBody,token)).status,409);
  const penalties=(await pool.query("SELECT sum(kpi) AS kpi,sum(ppi) AS ppi,count(*) AS count FROM legalflow.onboarding_reminders WHERE member=$1",[member])).rows[0];
  assert.equal(Number(penalties.kpi),9);assert.equal(Number(penalties.ppi),9);assert.equal(Number(penalties.count),4);
  assert.equal(Number((await pool.query("SELECT count(*) AS c FROM legalflow.ppi_events WHERE member=$1 AND kind='onboarding'",[member])).rows[0].c),3);
  const status=(await call("/connect/threads","GET",undefined,token)).data.items.find(t=>t.kind==="status");
  const msgs=(await call("/connect/threads/"+status.id+"/messages","GET",undefined,token)).data.messages;
  assert.equal(msgs.filter(m=>m.automaticEvent?.startsWith("onboarding_reminder_")).length,4);
  for(const i of snapshot.items){
   const path="/onboarding/v2/items/"+i.id;
   if(i.kind==="document"){
    const f=new FormData();f.append("file",new Blob([png],{type:"image/png"}),"photo.png");
    assert.equal((await post(path+"/upload",f,token)).status,201);
    assert.equal((await post(path+"/review",{approve:false,note:"Upload a clearer image."})).status,200);
    assert.equal((await post(path+"/upload",f,token)).status,201);
    assert.equal((await post(path+"/review",{approve:true})).status,200);
   }else{
    const answers=Object.fromEntries(i.questions.map(q=>[q.id,"My answer"]));
    assert.equal((await put(path+"/answers",{answers:{},submit:true},token)).status,422);
    assert.equal((await put(path+"/answers",{answers,submit:true},token)).status,200);
    const decisions=Object.fromEntries(i.questions.map((q,j)=>[q.id,j?{approved:true}:{approved:false,reason:"Clarify this answer."}]));
    assert.equal((await post(path+"/review",{decisions})).status,200);
    const correction=(await mine()).items.find(x=>x.id===i.id);
    assert.equal(correction.status,"Changes requested");
    const corrected=Object.fromEntries(i.questions.map(q=>[q.id,"Corrected"]));
    assert.equal((await put(path+"/answers",{answers:corrected,submit:true},token)).status,200);
    if(i.questions.length>1)assert.equal((await mine()).items.find(x=>x.id===i.id).answers[i.questions[1].id],"My answer");
    assert.equal((await post(path+"/review",{decisions:Object.fromEntries(i.questions.map(q=>[q.id,{approved:true}]))})).status,200);
   }
  }
  const docs=await call("/onboarding/documents/me","GET",undefined,token);
  assert.equal(docs.data.length,9);
  const pdf=await fetch(base+"/onboarding/documents/me/"+docs.data.find(d=>d.mime==="application/pdf").id,{headers:{Authorization:"Bearer "+token}});
  assert.equal(pdf.status,200);assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0,5).toString(),"%PDF-");
  assert.equal((await post("/onboarding/v2/office/"+member+"/complete",{training:[]})).status,422);
  assert.equal((await post("/onboarding/v2/office/"+member+"/complete",{training:snapshot.trainingRequirements})).status,200);
  assert.equal((await mine()).color,"Green");assert.equal((await mine()).history.length,4);
  assert.equal((await post("/taskboard/availability/"+availabilityBody.day+"/confirm",{},token)).status,200);
  assert.equal(Number((await pool.query("SELECT count(*) FROM legalflow.onboarding_enrollments WHERE member='legacy'")).rows[0].count),0);
 }finally{if(server)await new Promise(r=>server.close(r));await pool.end();await socket.stop();await db.close();}
});
