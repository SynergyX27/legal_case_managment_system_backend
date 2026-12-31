import test from "node:test";
import assert from "node:assert/strict";
import {PGlite} from "@electric-sql/pglite";
import {PGLiteSocketServer} from "@electric-sql/pglite-socket";

test("employee registration approval automatically assigns onboarding and preserves starting KPI",async()=>{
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
  const defaults={hourly:21,mileage:0.5,paidDrive:true,paidBreak:false,mpg:25,gallon:3.5,rank:"C2"};
  assert.equal((await call("/onboarding/crew-defaults","PUT",defaults,owner.data.token)).status,200);
  const form=new FormData();
  for(const [k,v] of Object.entries({firstName:"Test",lastName:"Crew",email:"crew@test.invalid",username:"testcrew",area:"New York",password}))form.append(k,v);
  const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a1cAAAAASUVORK5CYII=","base64");
  form.append("file",new Blob([png],{type:"image/png"}),"photo.png");
  assert.equal((await call("/mobile/auth/employee-register","POST",form)).status,428);
  form.append("termsVersion",(await call("/terms-of-use")).data.version);
  const registered=await call("/mobile/auth/employee-register","POST",form);assert.equal(registered.status,201,JSON.stringify(registered));
  assert.equal((await login("testcrew")).status,401);
  const counts=await call("/onboarding/office-counts","GET",undefined,owner.data.token);
  assert.equal(counts.data.registrations,1);
  assert.equal((await pool.query("SELECT 1 FROM legalflow.notifications WHERE user_id='owner' AND kind='employee_registration'")).rowCount,1);
  const list=await call("/onboarding/office","GET",undefined,owner.data.token);
  const member=list.data[0].member;assert.equal(Number(list.data[0].initial_kpi),75);
  const rates=(await pool.query("SELECT * FROM legalflow.field_rates WHERE member=$1",[member])).rows[0];
  assert.equal(Number(rates.hourly),21);assert.equal(Number(rates.mileage),0.5);assert.equal(rates.paid_drive,true);
  assert.equal((await pool.query("SELECT rank FROM legalflow.crew_standing WHERE member=$1",[member])).rows[0].rank,"C2");
  assert.equal((await call("/onboarding/crew-defaults/fill-missing","POST",{},owner.data.token)).status,200);
  assert.equal(Number((await pool.query("SELECT hourly FROM legalflow.field_rates WHERE member=$1",[member])).rows[0].hourly),21);
  assert.equal((await call("/onboarding/"+member+"/registration","POST",{approve:true},owner.data.token)).status,200);
  // Simulate a previously assigned legacy questionnaire (modern cohorts are tested separately).
  await pool.query("DELETE FROM legalflow.onboarding_enrollments WHERE member=$1",[member]);
  const crew=await login("testcrew");assert.equal(crew.status,200);
  assert.equal((await call("/moderation/terms","GET",undefined,crew.data.token)).data.accepted,true);
  const token=crew.data.token,formData=await call("/onboarding/mine","GET",undefined,token);
  const access=await call("/taskboard/work-access","GET",undefined,token);
  assert.equal(access.data.onboardingRequired,true);assert.equal(access.data.blocked,true);
  const availabilityBody={day:new Date().toISOString().slice(0,10),start:"09:00",end:"17:00",off:false,timezone:"UTC",position:{lat:1,lng:1}};
  assert.equal((await call("/taskboard/availability","PUT",availabilityBody,token)).status,409);
  assert.equal((await call("/taskboard/availability-requests","POST",{...availabilityBody,reason:"Test request"},token)).status,409);
  assert.equal(formData.data.status,"In progress");assert.equal(formData.data.questions.length,57);
  assert.ok(formData.data.questions.every(q=>q.example?.length>0));
  assert.equal((await call("/onboarding/mine","PUT",{answers:{},submit:true},token)).status,422);
  const answers=Object.fromEntries(formData.data.questions.map(q=>[q.id,"Answer"]));
  assert.equal((await call("/onboarding/mine","PUT",{answers,submit:true},token)).status,200);
  const submittedCounts=await call("/onboarding/office-counts","GET",undefined,owner.data.token);
  assert.equal(submittedCounts.data.submissions,1);
  assert.equal((await pool.query("SELECT 1 FROM legalflow.notifications WHERE user_id='owner' AND kind='employee_onboarding'")).rowCount,1);
  assert.equal((await call("/onboarding/"+member+"/review","POST",{approve:true},token)).status,403);
  assert.equal((await call("/onboarding/"+member+"/review","POST",{approve:false,note:" "},owner.data.token)).status,422);
  assert.equal((await call("/onboarding/"+member+"/review","POST",{approve:false,note:"Please clarify your safety answer."},owner.data.token)).status,200);
  const rejected=await call("/onboarding/mine","GET",undefined,token);
  assert.equal(rejected.data.status,"Changes requested");
  assert.equal(rejected.data.review_note,"Please clarify your safety answer.");
  assert.equal((await call("/taskboard/availability","PUT",availabilityBody,token)).status,409);
  assert.equal((await call("/onboarding/mine","PUT",{answers,submit:false},token)).status,200);
  assert.equal((await call("/onboarding/mine","PUT",{answers,submit:true},token)).status,200);
  const office=await call("/onboarding/office","GET",undefined,owner.data.token);
  const training=office.data[0].trainingRequirements;
  assert.equal((await call("/onboarding/"+member+"/review","POST",{approve:true,training},owner.data.token)).status,200);
  assert.equal((await call("/onboarding/mine","GET",undefined,token)).data.status,"Completed");
  const documents=await call("/onboarding/documents/"+member,"GET",undefined,owner.data.token);
  assert.equal(documents.status,200);assert.equal(documents.data.length,1);
  const doc=documents.data[0];
  const pdf=await fetch(base+"/onboarding/documents/me/"+doc.id,{headers:{Authorization:"Bearer "+token}});
  assert.equal(pdf.status,200);assert.equal(pdf.headers.get("content-type"),"application/pdf");
  const bytes=Buffer.from(await pdf.arrayBuffer());
  assert.equal(bytes.subarray(0,5).toString(),"%PDF-");
  const {PDFDocument}=await import("pdf-lib");
  const parsed=await PDFDocument.load(bytes);
  assert.ok(parsed.getPageCount()>1&&parsed.getPageCount()<100);
  assert.equal((await call("/onboarding/documents/other-user","GET",undefined,token)).status,403);

  // A legacy account can be started explicitly without fabricating approval or overwriting forms.
  await pool.query("INSERT INTO legalflow.users(id,name,email,username,password_hash,role,status) VALUES('legacy','Legacy Crew','legacy@test.invalid','legacy',$1,'crew','Active')",[hash]);
  await pool.query("INSERT INTO legalflow.crew_profiles(user_id,manager_id,data) VALUES('legacy','owner','{}')");
  assert.equal((await call("/taskboard/crew/legacy/start-onboarding","POST",{},token)).status,403);
  const started=await call("/taskboard/crew/legacy/start-onboarding","POST",{},owner.data.token);
  assert.equal(started.status,201,JSON.stringify(started));
  const legacy=(await pool.query("SELECT registration,status,questions FROM legalflow.crew_onboarding WHERE member='legacy'")).rows[0];
  assert.equal(legacy.registration,"Approved");assert.equal(legacy.status,"In progress");assert.ok(legacy.questions.length>0);
  assert.equal((await call("/taskboard/crew/legacy/start-onboarding","POST",{},owner.data.token)).status,409);
  assert.deepEqual((await call("/onboarding/documents/legacy","GET",undefined,owner.data.token)).data,[]);

  assert.equal((await call("/taskboard/crew/"+member,"PATCH",{availabilityPaused:true},owner.data.token)).status,200);
  assert.equal((await call("/taskboard/work-access","GET",undefined,token)).data.availabilityPaused,true);
  assert.equal((await call("/taskboard/availability","PUT",availabilityBody,token)).status,409);
  assert.equal((await call("/taskboard/crew/"+member,"PATCH",{availabilityPaused:false},owner.data.token)).status,200);
  const after=await call("/taskboard/work-access","GET",undefined,token);
  assert.equal(after.status,200);assert.equal(after.data.onboardingRequired,false);assert.equal(after.data.needsInitialAvailability,true);
  const availability=await call("/taskboard/availability","PUT",{day:new Date().toISOString().slice(0,10),start:"09:00",end:"17:00",off:false,timezone:"UTC",position:{lat:1,lng:1}},token);
  assert.equal(availability.status,200,JSON.stringify(availability));
  const saved=await call("/taskboard/work-access","GET",undefined,token);
  assert.equal(saved.data.needsInitialAvailability,false);
 }finally{if(server)await new Promise(r=>server.close(r));await pool.end();await socket.stop();await db.close();}
});
