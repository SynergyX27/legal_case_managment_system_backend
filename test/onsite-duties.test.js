import test from "node:test";
import assert from "node:assert/strict";
import {readFile,readdir} from "node:fs/promises";
import {PGlite} from "@electric-sql/pglite";
import {PGLiteSocketServer} from "@electric-sql/pglite-socket";
import {onsiteDutyDefinitions,syncOnsiteDuties,pendingOnsiteDuties,requireOnsiteDutiesComplete,validOnsiteMime} from "../src/taskboard/onsite-duties.js";
import {PDFDocument} from "pdf-lib";

test("seven required duties follow the lead, manual assignments persist, completed history is immutable",()=>{
 const keys=Object.keys(onsiteDutyDefinitions);
 const initial=syncOnsiteDuties(undefined,["a","b"],"a");
 assert.equal(keys.length,7);
 assert.equal(pendingOnsiteDuties(initial).length,7);
 assert.ok(keys.every(k=>initial[k].member==="a"&&initial[k].auto));
 const delegated=syncOnsiteDuties(initial,["a","b"],"a",{"contact-management":"b"});
 const changed=syncOnsiteDuties(delegated,["a","b"],"b");
 assert.equal(changed["contact-management"].auto,false);
 assert.equal(changed["community-photo"].member,"b");
 const done={...changed,"contact-management":{...changed["contact-management"],completedAt:"2026-12-28T01:00:00Z",completedBy:"b"}};
 assert.deepEqual(syncOnsiteDuties(done,["a"],"a")["contact-management"],done["contact-management"]);
 assert.throws(()=>syncOnsiteDuties(done,["a","b"],"a",{"contact-management":"a"}),/Completed onsite/);
 assert.throws(()=>syncOnsiteDuties(initial,["a"],"a",{"speak-deputies":"outsider"}),/assigned team/);
 assert.throws(()=>requireOnsiteDutiesComplete(initial),/Complete all onsite/);
 assert.equal(validOnsiteMime("paperwork-copy","application/pdf"),true);
 assert.equal(validOnsiteMime("site-group-photo","application/pdf"),false);
 assert.equal(validOnsiteMime("contact-management","image/png"),false);
});

test("migration and real HTTP workflow: separate evidence, permissions, timestamps, all completion paths and unchanged KPI",async()=>{
 const db=await PGlite.create();
 const folder=new URL("../migrations/",import.meta.url);
 const migration=await readFile(new URL("057_onsite_duties.sql",folder),"utf8");
 for(const file of (await readdir(folder)).filter(f=>f.endsWith(".sql")&&f<"057").sort())await db.exec(await readFile(new URL(file,folder),"utf8"));
 await db.exec(`
 INSERT INTO legalflow.users(id,name,email,username,password_hash,role,status) VALUES
 ('owner','Owner','owner@test.invalid','owner','test','owner','Active'),
 ('lead','Lead','lead@test.invalid','lead','test','crew','Active'),
 ('crew','Crew','crew@test.invalid','crew','test','crew','Active'),
 ('outsider','Outsider','outsider@test.invalid','outsider','test','crew','Active');
 INSERT INTO legalflow.crew_profiles(user_id,manager_id) VALUES('lead','owner'),('crew','owner'),('outsider','owner');
 INSERT INTO legalflow.clients(id,data) VALUES('client','{"name":"Test account"}');
 INSERT INTO legalflow.cases(id,number,client_id,staff_id,manager_id,data) VALUES('case','A-1','client','owner','owner','{}');
 INSERT INTO legalflow.task_assignments(id,case_id,data) VALUES
 ('job','case','{"title":"Service","date":"2026-12-28","time":"09:00","minutes":60,"status":"Scheduled","leadId":"lead","instructions":"","checklist":[],"followCase":false}'),
 ('history','case','{"status":"Completed","leadId":"lead"}'),
 ('cancelled','case','{"status":"Cancelled","leadId":"lead"}');
 INSERT INTO legalflow.task_crew(assignment_id,user_id) VALUES('job','lead'),('job','crew');
 UPDATE legalflow.ppi_invitations SET accepted_at=now() WHERE member='lead';
 `);
 const before=await db.query("SELECT data FROM legalflow.task_assignments WHERE id='history'");
 await db.exec(migration);
 await db.exec(await readFile(new URL("058_content_moderation.sql",folder),"utf8"));
 await db.exec("INSERT INTO legalflow.content_terms_acceptances(user_id,version) SELECT id,'2026-12-29.1' FROM legalflow.users");
 assert.deepEqual(await db.query("SELECT data FROM legalflow.task_assignments WHERE id='history'"),before);
 const init=(await db.query("SELECT data FROM legalflow.task_assignments WHERE id='job'")).rows[0].data.onsiteDuties;
 assert.equal(Object.keys(init).length,7);
 assert.ok(Object.values(init).every(x=>x.member==="lead"));
 await db.exec("INSERT INTO legalflow.task_assignments(id,case_id,data) VALUES('auto','case','{\"status\":\"Scheduled\"}')");
 assert.equal(Object.keys((await db.query("SELECT data FROM legalflow.task_assignments WHERE id='auto'")).rows[0].data.onsiteDuties).length,7);
 const socket=new PGLiteSocketServer({db,host:"127.0.0.1",port:0});
 await socket.start();
 const port=socket.getServer?.()?.address()?.port??socket.server?.address()?.port??socket.port;
 Object.assign(process.env,{NODE_ENV:"test",DATABASE_URL:`postgresql://test:test@127.0.0.1:${port}/test`,DB_SSL_MODE:"disable",DB_POOL_MAX:"1",SESSION_SECRET:"test-onsite-session-secret-0123456789",APP_ENCRYPTION_KEY:"a".repeat(64),APP_ORIGIN:"http://localhost:8080",DROPBOX_APP_KEY:"test",DROPBOX_APP_SECRET:"test",DROPBOX_REFRESH_TOKEN:"local-test-refresh",DROPBOX_REDIRECT_URI:"http://localhost:8080/callback",TWILIO_SMS_ENABLED:"false"});
 const {pool}=await import("../src/config/database.js");
 const {createApp}=await import("../src/app.js");
 const {issueMobileSession}=await import("../src/services/mobile-auth.service.js");
 const {findUser}=await import("../src/models/user.model.js");
 const savedFetch=globalThis.fetch;
 let server;
 try{
  const tokens={};
  for(const user of ["owner","lead","crew","outsider"])tokens[user]=(await issueMobileSession(await findUser(user))).token;
  server=createApp().listen(0,"127.0.0.1"); await new Promise(r=>server.once("listening",r));
  const base=`http://127.0.0.1:${server.address().port}/api/taskboard`;
  globalThis.fetch=async(input,options)=>{
   const url=String(input);
   if(url.includes("api.dropboxapi.com/oauth2/token"))return Response.json({access_token:"test-access",expires_in:3600});
   if(url.includes("content.dropboxapi.com/2/files/upload"))return Response.json({id:"test-file"});
   if(url.includes("content.dropboxapi.com/2/files/download"))return new Response("test evidence");
   return savedFetch(input,options);
  };
  const call=async(user,path,method="GET",body)=>{
   const form=body instanceof FormData;
   const res=await fetch(base+path,{method,headers:{Authorization:"Bearer "+tokens[user],...(body&&!form?{"Content-Type":"application/json"}:{})},body:body?(form?body:JSON.stringify(body)):undefined});
   return {status:res.status,data:await res.json()};
  };
  const expect=async(p,status)=>{const r=await p;assert.equal(r.status,status,JSON.stringify(r.data));return r.data;};
  const root="/assignments/job";
  const state=async(user="owner")=>(await expect(call(user,"/state?assignment=job"),200)).jobs.find(j=>j.id==="job");
  const assign=async(kind,member,user="owner")=>call(user,root+"/onsite-duties/"+kind+"/assign","POST",{member,version:(await state()).version});
  const complete=(kind,user="lead")=>call(user,root+"/onsite-duties/"+kind+"/complete","POST",{});
  assert.equal((await state()).onsiteDutyProgress.completed,0);
  await expect(assign("contact-management","crew"),200);
  await expect(assign("speak-deputies","outsider"),422);
  await expect(assign("speak-deputies","crew","lead"),403);
  await expect(complete("contact-management"),403);
  await expect(complete("contact-management","crew"),409); // not accepted
  await pool.query("UPDATE legalflow.ppi_invitations SET accepted_at=now() WHERE assignment_id='job' AND member='crew'");
  await expect(complete("contact-management","outsider"),403);
  const beforePpi=(await pool.query("SELECT count(*)::int n FROM legalflow.ppi_events")).rows[0].n;
  await expect(complete("contact-management","crew"),200);
  await expect(assign("contact-management","lead"),409);
  await expect(complete("site-group-photo"),422);
  await expect(call("lead",root+"/update","POST",{text:"Done",submit:true}),409);
  const job=await state();
  await expect(call("owner",root,"PUT",{...job,status:"Completed"}),409);
  await pool.query("UPDATE legalflow.task_assignments SET data=data||'{\"reviewState\":\"Pending review\"}'::jsonb WHERE id='job'");
  await expect(call("owner",root+"/review","POST",{accept:true,feedback:""}),409);
  await pool.query("UPDATE legalflow.task_assignments SET data=data-'reviewState' WHERE id='job'");
  // A different valid PNG byte payload for each photo slot.
  const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3ioAAAAASUVORK5CYII=","base64");
  const image=n=>Buffer.concat([png,Buffer.from([n])]);
  const upload=(kind,bytes,user="lead",mime="image/png")=>{
   const body=new FormData();body.append("assignmentId","job");body.append("onsiteDutyKind",kind);body.append("file",new Blob([bytes],{type:mime}),mime==="application/pdf"?"paperwork.pdf":"photo.png");
   return call(user,"/files","POST",body);
  };
  await expect(upload("site-group-photo",image(1),"crew"),403);
  const first=await expect(upload("site-group-photo",image(1)),201);
  assert.equal((await expect(upload("site-group-photo",image(1)),200)).id,first.id);
  await expect(upload("communication-group-photo",image(1)),409);
  await expect(upload("community-photo",image(2)),201);
  await expect(upload("communication-group-photo",image(3)),201);
  const pdf=await PDFDocument.create();pdf.addPage();
  await expect(upload("paperwork-copy",await pdf.save(),"lead","application/pdf"),201);
  for(const kind of Object.keys(onsiteDutyDefinitions).filter(k=>k!=="contact-management"))await expect(complete(kind),200);
  assert.equal((await state()).onsiteDutyProgress.completed,7);
  const completeAgain=await expect(complete("speak-deputies"),200);
  assert.equal(completeAgain.duty.completedAt,(await state()).onsiteDuties["speak-deputies"].completedAt);
  assert.ok(Object.values((await state()).onsiteDuties).every(d=>d.completedBy&&d.completedAt));
  assert.deepEqual(Object.keys((await state("crew")).onsiteDuties),["contact-management"]);
  assert.equal((await state("crew")).onsiteDutyProgress.completed,7);
  assert.equal((await pool.query("SELECT count(*)::int n FROM legalflow.ppi_events")).rows[0].n,beforePpi);
  assert.equal((await pool.query("SELECT count(*)::int n FROM legalflow.task_files WHERE onsite_duty_kind IS NOT NULL AND state='ready' AND document_id IS NULL")).rows[0].n,4);
  for(const phase of ["before","after"]) await pool.query("INSERT INTO legalflow.task_files(id,assignment_id,name,mime,bytes,dropbox_path,upload_hash,uploaded_by,state,service_phase) VALUES($1,'job',$1,'image/png',1,$1,$1,'lead','ready',$2)",["required-"+phase,phase]);
  await expect(call("lead",root+"/update","POST",{text:"All tasks and photos finished",submit:true}),200);
  await expect(call("owner",root+"/review","POST",{accept:true,feedback:""}),200);
  assert.equal((await state()).status,"Completed");
  await expect(complete("speak-deputies"),409);
 }finally{
  globalThis.fetch=savedFetch;
  if(server)await new Promise(r=>server.close(r));
  await pool.end();await socket.stop();await db.close();
 }
});
