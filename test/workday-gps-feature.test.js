import test from "node:test";
import assert from "node:assert/strict";
import {readFile,readdir} from "node:fs/promises";
import {PGlite} from "@electric-sql/pglite";
import {PGLiteSocketServer} from "@electric-sql/pglite-socket";

test("disabled workday GPS blocks collection and historical maps, preserves attendance and Drive GPS, and requires a new session when restored",async()=>{
 const db=await PGlite.create();
 const folder=new URL("../migrations/",import.meta.url);
 for(const f of (await readdir(folder)).filter(x=>x.endsWith(".sql")).sort())
  await db.exec(await readFile(new URL(f,folder),"utf8"));
 await db.exec(`
  INSERT INTO legalflow.users(id,name,email,username,password_hash,role,status) VALUES
   ('o','Owner','o@test.invalid','owner','test','owner','Active'),
   ('c','Crew','c@test.invalid','crew','test','crew','Active');
  INSERT INTO legalflow.crew_profiles(user_id,manager_id) VALUES('c','o');
  INSERT INTO legalflow.clients(id,data) VALUES('client','{"name":"Test client"}');
  INSERT INTO legalflow.cases(id,number,client_id,staff_id,manager_id,data) VALUES('case','A-1','client','o','o','{}');
  INSERT INTO legalflow.task_assignments(id,case_id,data) VALUES('job','case','{"title":"Service","status":"Scheduled","leadId":"c"}');
  INSERT INTO legalflow.task_crew(assignment_id,user_id) VALUES('job','c');
  UPDATE legalflow.ppi_invitations SET accepted_at=now() WHERE assignment_id='job' AND member='c';
  INSERT INTO legalflow.crew_availability(member,day,start_time,end_time,off,timezone)
   VALUES('c',(now() AT TIME ZONE 'UTC')::date,'00:00','23:59',false,'UTC');
  INSERT INTO legalflow.task_time(id,user_id,started_at) VALUES('old-shift','c',now()-interval '1 hour');
  INSERT INTO legalflow.shift_location_sessions(id,shift_id,member,started_at)
   VALUES('11111111-1111-4111-8111-111111111111','old-shift','c',now()-interval '45 min');
  INSERT INTO legalflow.shift_positions(shift_id,at,lat,lng,accuracy)
   VALUES('old-shift',now()-interval '25 min',1,2,5);
  INSERT INTO legalflow.gps_gap_reports(id,member,gap_start,gap_end)
   VALUES('22222222-2222-4222-8222-222222222222','c',now()-interval '44 min',now()-interval '26 min');
 `);
 const socket=new PGLiteSocketServer({db,host:"127.0.0.1",port:0});await socket.start();
 const port=socket.getServer?.()?.address()?.port??socket.server?.address()?.port??socket.port;
 Object.assign(process.env,{NODE_ENV:"test",DATABASE_URL:`postgresql://test:test@127.0.0.1:${port}/test`,DB_SSL_MODE:"disable",DB_POOL_MAX:"1",SESSION_SECRET:"test-workday-feature-0123456789-abcdefghijklmnopqrstuvwxyz",APP_ENCRYPTION_KEY:"a".repeat(64),APP_ORIGIN:"http://localhost:8080",DROPBOX_REDIRECT_URI:"http://localhost:8080/callback",TWILIO_SMS_ENABLED:"false"});
 delete process.env.WORKDAY_GPS_ENABLED;
 const {pool}=await import("../src/config/database.js");
 const {env}=await import("../src/config/env.js");
 const {closeDisabledWorkdayGpsSessions}=await import("../src/taskboard/workday-gps-feature.js");
 const {createApp}=await import("../src/app.js");
 const {issueMobileSession}=await import("../src/services/mobile-auth.service.js");
 const {findUser}=await import("../src/models/user.model.js");
 const {syncGaps}=await import("../src/taskboard/gps-gaps.js");
 let server;
 try{
  assert.equal(env.WORKDAY_GPS_ENABLED,false);
  await closeDisabledWorkdayGpsSessions(pool);
  assert.ok((await pool.query("SELECT ended_at FROM legalflow.shift_location_sessions")).rows[0].ended_at);
  const tokens={};for(const user of ["o","c"])tokens[user]=(await issueMobileSession(await findUser(user))).token;
  server=createApp().listen(0,"127.0.0.1");await new Promise(r=>server.once("listening",r));
  const call=async(user,path,method="GET",body,headers={})=>{
   const res=await fetch(`http://127.0.0.1:${server.address().port}/api/taskboard${path}`,{method,headers:{Authorization:"Bearer "+tokens[user],"Content-Type":"application/json",...headers},body:body===undefined?undefined:JSON.stringify(body)});
   return {status:res.status,data:await res.json()};
  };
  const expect=async(p,status)=>{const r=await p;assert.equal(r.status,status,JSON.stringify(r.data));return r.data;};
  const gps=()=>[{at:new Date(Date.now()+500).toISOString(),lat:7,lng:80,accuracy:8}];
  const oldSession="11111111-1111-4111-8111-111111111111";
  assert.deepEqual(await expect(call("c","/features"),200),{workdayGpsEnabled:false});
  assert.deepEqual(await expect(call("c","/shift-gps"),200),{workdayGpsEnabled:false,shiftId:null,sessionId:null});
  await expect(call("c","/shift-gps/start","POST",{}),409);
  await expect(call("c","/shift-gps/old-shift/points","POST",gps(),{"X-Location-Session":oldSession}),409);
  await expect(call("o","/workday-gps"),409);
  await expect(call("o","/workday-gps/"+oldSession),409);
  await expect(call("o","/security/visits"),409);
  await expect(call("o","/security/gps-gaps"),409);
  assert.deepEqual(await syncGaps(pool,"c"),[]);
  assert.deepEqual((await expect(call("c","/work-access"),200)).gaps,[]);
  assert.equal((await pool.query("SELECT count(*)::int n FROM legalflow.gps_gap_reports")).rows[0].n,1);
  // Attendance remains operational despite a historical unexplained GPS gap.
  await expect(call("c","/clock","POST",{action:"break",breakMinutes:15}),200);
  await expect(call("c","/clock","POST",{action:"resume"}),200);
  await expect(call("c","/clock","POST",{action:"day-finish"}),200);
  await expect(call("c","/clock","POST",{action:"day-start"}),200);
  const state=await expect(call("c","/state"),200);
  assert.equal(state.workdayGpsEnabled,false);
  const currentShift=state.times.find(t=>!t.assignment_id&&!t.ended_at);
  assert.ok(currentShift);
  const drive=await expect(call("c","/drive","POST",{destination:"job"}),200);
  await expect(call("c","/drive/"+drive.id+"/points","POST",gps()),200);
  assert.equal((await pool.query("SELECT count(*)::int n FROM legalflow.field_positions")).rows[0].n,1);
  assert.equal((await pool.query("SELECT count(*)::int n FROM legalflow.shift_positions")).rows[0].n,1);
  // Leave the drive active across a flag change, to verify workday shutdown never stops a drive.
  // Simulate a server restart in enabled mode; no earlier workday session can resume.
  env.WORKDAY_GPS_ENABLED=true;
  assert.equal((await expect(call("c","/features"),200)).workdayGpsEnabled,true);
  assert.deepEqual(await expect(call("c","/shift-gps"),200),{workdayGpsEnabled:true,shiftId:currentShift.id,sessionId:null});
  const fresh=await expect(call("c","/shift-gps/start","POST",{}),200);
  assert.notEqual(fresh.id,oldSession);
  await expect(call("c","/shift-gps/"+currentShift.id+"/points","POST",gps(),{"X-Location-Session":oldSession}),409);
  await expect(call("c","/shift-gps/"+currentShift.id+"/points","POST",gps(),{"X-Location-Session":fresh.id}),200);
  assert.equal((await pool.query("SELECT count(*)::int n FROM legalflow.shift_positions")).rows[0].n,2);
  env.WORKDAY_GPS_ENABLED=false;await closeDisabledWorkdayGpsSessions(pool);
  assert.equal((await pool.query("SELECT count(*)::int n FROM legalflow.shift_location_sessions WHERE ended_at IS NULL")).rows[0].n,0);
  assert.equal((await pool.query("SELECT count(*)::int n FROM legalflow.shift_positions")).rows[0].n,2);
  assert.equal((await pool.query("SELECT ended_at FROM legalflow.field_drives WHERE id=$1",[drive.id])).rows[0].ended_at,null);
  await expect(call("c","/drive/"+drive.id+"/points","POST",gps()),200);
  assert.equal((await pool.query("SELECT count(*)::int n FROM legalflow.field_positions")).rows[0].n,2);
  await expect(call("c","/drive/"+drive.id+"/end","POST",{}),200);
 }finally{if(server)await new Promise(r=>server.close(r));await pool.end();await socket.stop();await db.close();}
});
