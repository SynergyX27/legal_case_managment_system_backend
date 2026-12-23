import test from "node:test";
import assert from "node:assert/strict";
import {PGlite} from "@electric-sql/pglite";
import {PGLiteSocketServer} from "@electric-sql/pglite-socket";
test("PPI isolated ledger, actions, approval and duplicate prevention",async t=>{
 const db=await PGlite.create(),socket=new PGLiteSocketServer({db,host:"127.0.0.1",port:0});await socket.start();
 const port=socket.getServer?.()?.address()?.port??socket.server?.address()?.port??socket.port;
 Object.assign(process.env,{NODE_ENV:"test",DATABASE_URL:`postgresql://test:test@127.0.0.1:${port}/test`,DB_SSL_MODE:"disable",DB_POOL_MAX:"2",SESSION_SECRET:"test-ppi-session-secret-abcdefghijklmnopqrstuvwxyz",APP_ENCRYPTION_KEY:"a".repeat(64),APP_ORIGIN:"http://localhost:8080",DROPBOX_APP_KEY:"test",DROPBOX_APP_SECRET:"test",DROPBOX_REFRESH_TOKEN:"test",DROPBOX_REDIRECT_URI:"http://localhost:8080/callback"});
 const {pool}=await import("../src/config/database.js"),{migrate}=await import("../scripts/migrate.js"),{ppiRoutes}=await import("../src/taskboard/ppi.js");
 const express=(await import("express")).default;let server;
 try{
  await migrate();await migrate();
  await pool.query("INSERT INTO legalflow.users(id,name,email,username,password_hash,role,status) VALUES ('crew','Crew','crew@test.invalid','crew','x','crew','Active'),('manager','Manager','manager@test.invalid','manager','x','manager','Active'),('owner','Owner','owner@test.invalid','owner','x','owner','Active'),('other','Other','other@test.invalid','other','x','manager','Active')");
  await pool.query("INSERT INTO legalflow.crew_profiles(user_id,manager_id,data) VALUES('crew','manager','{}')");
  const app=express();app.use(express.json());app.use((req,res,next)=>{const id=req.get("x-user")||"crew";req.user={id,status:"Active",permissions:{"ppi.manage":id==="manager","kpi.manage":id==="manager"},role:id==="crew"?"crew":id==="owner"?"owner":"manager"};next();});
  const r=express.Router();ppiRoutes(r);app.use(r);app.use((e,req,res,next)=>res.status(e.status||500).json({error:e.message}));
  server=app.listen(0,"127.0.0.1");await new Promise(r=>server.once("listening",r));
  async function call(path,user,method="GET",body){const r=await fetch("http://127.0.0.1:"+server.address().port+path,{method,headers:{"x-user":user,"content-type":"application/json"},body:body?JSON.stringify(body):undefined});return {status:r.status,data:await r.json()};}
  assert.equal((await call("/ppi/invitations","crew")).status,200);
  assert.deepEqual((await call("/ppi/invitations","crew")).data,[]);
  assert.equal((await call("/ppi/crew","other")).status,403);
  assert.equal((await call("/ppi/crew/settings","crew","PUT",{settings:{rank:"C3"},reason:"test policy"})).status,403);
  assert.equal((await call("/ppi/crew/settings","manager","PUT",{settings:{rank:"C3",dailyHours:8},reason:"test policy"})).status,200);
  assert.equal((await call("/ppi/crew/settings","other","PUT",{settings:{rank:"C1"},reason:"unauthorized"})).status,403);
  await pool.query("INSERT INTO legalflow.clients(id,data) VALUES('client','{}')");
  await pool.query("INSERT INTO legalflow.cases(id,number,client_id,manager_id,staff_id,data) VALUES('case','TEST','client','manager','owner','{}')");
  const day=new Date().toISOString().slice(0,10);
  const stamps={arrival:day+"T01:00:00Z",start:day+"T01:00:00Z",end:day+"T02:00:00Z",departure:day+"T02:00:00Z"};
  await pool.query("INSERT INTO legalflow.task_assignments(id,case_id,data) VALUES('job','case',$1)",[JSON.stringify({title:"Test",date:day,status:"Scheduled",reviewState:"Accepted",onsiteTimes:{crew:stamps}})]);
  await pool.query("INSERT INTO legalflow.task_crew VALUES('job','crew')");
  await pool.query("UPDATE legalflow.ppi_invitations SET assigned_at=now()-interval '20 minutes' WHERE assignment_id='job'");
  await pool.query("UPDATE legalflow.ppi_settings SET settings=$1,updated_at=now()-interval '2 days' WHERE id=true",[JSON.stringify({timezone:"UTC",dutyPoints:{"SET-1":0,"SET-2":0,TRA:0,VAL:0,LOC:10}})]);
  await pool.query("UPDATE legalflow.migrations SET applied_at=now()-interval '2 days' WHERE name='039_crew_ppi.sql'");
  assert.equal((await call("/ppi/assignments/job/accept","crew","POST")).status,200);
  assert.equal((await call("/ppi/assignments/job/accept","crew","POST")).status,200);
  const {ppiAction}=await import("../src/taskboard/ppi.js");
  const {transaction}=await import("../src/config/database.js");
  await transaction(async db=>{
   await ppiAction(db,"crew","dutySubmitted","duty:job:LOC:crew","LOC submitted","crew","job");
   await ppiAction(db,"crew","dutySubmitted","duty:job:LOC:crew","LOC submitted","crew","job");
  });
  let state=(await call("/ppi/crew","crew")).data;
  assert.equal(state.score,25);
  assert.equal(state.history.filter(x=>x.kind==="dutySubmitted").length,1);
  assert.equal(state.history.filter(x=>x.kind==="accept30").length,1);
  // Fixed midday keeps the 01:00–04:00 UTC attendance fixture in the past.
  t.mock.timers.enable({apis:["Date"],now:new Date(day+"T12:00:00Z")});
  await pool.query("UPDATE legalflow.task_assignments SET data=jsonb_set(data,'{date}',to_jsonb(($1::date-1)::text)) WHERE id='job'",[day]);
  await pool.query("UPDATE legalflow.crew_standing SET adjustment=40 WHERE member='crew'");
  state=(await call("/ppi/crew","crew")).data;
  assert.ok(state.kpi>=65);
  await pool.query("UPDATE legalflow.ppi_events SET occurred_at=$1::timestamptz + CASE WHEN kind='accept30' THEN interval '1 minute' ELSE interval '2 minutes' END WHERE member='crew'",[day+"T00:00:00Z"]);
  // The fixture's historical KPI must match the eligible state at the time.
  await pool.query("UPDATE legalflow.ppi_events SET kpi=100,earning_policy=NULL WHERE member='crew'");
  await pool.query("INSERT INTO legalflow.field_rates VALUES('crew',20,0,20,0,'test',true,true)");
  await pool.query("INSERT INTO legalflow.task_time(id,user_id,started_at,ended_at,status) VALUES('shift','crew',$1,$2,'Pending')",[day+"T01:00:00Z",day+"T04:00:00Z"]);
  state=(await call("/ppi/crew","crew")).data;
  assert.equal(Number(state.eligible),10800);
  assert.equal(Number(state.base),60);
  assert.equal(Number(state.approved_incentive),0);
  assert.equal(state.slots.length,12);
  await pool.query("UPDATE legalflow.task_time SET status='Approved' WHERE id='shift'");
  const approved=(await call("/ppi/crew","crew")).data;
  assert.equal(Number(approved.approved_incentive),Number(approved.incentive));
  const again=(await call("/ppi/crew","crew")).data;
  assert.equal(again.slots.length,12);
  assert.equal(again.incentive,approved.incentive);
  const audit=(await call("/ppi/crew","manager")).data;
  assert.ok(audit.audit.length>0);
  await pool.query("DELETE FROM legalflow.ppi_slots WHERE member='crew'");
  await pool.query("DELETE FROM legalflow.ppi_events WHERE member='crew'");
  await pool.query("UPDATE legalflow.ppi_member_settings SET settings=$1 WHERE member='crew'",[JSON.stringify({rank:"C3",dailyHours:8,fraction:.25,thresholdOverride:0})]);
  await pool.query("INSERT INTO legalflow.ppi_events(id,member,day,occurred_at,kind,points,score_after,source_key,reason) VALUES('11111111-1111-4111-8111-111111111111','crew',$1,$2,'manual',60,60,'fixture','fixture')",[day,day+"T00:00:00Z"]);
  const limited=(await call("/ppi/crew","crew")).data;
  assert.equal(Number(limited.eligible),2700);
  assert.equal(Number(limited.incentive),9);
  assert.equal((await call("/ppi/crew","crew")).data.incentive,limited.incentive);
  for(const [fraction,seconds] of [[.5,5400],[.75,8100],[1,10800]]){
   await pool.query("DELETE FROM legalflow.ppi_slots WHERE member='crew'");
   await pool.query("UPDATE legalflow.ppi_member_settings SET settings=$1 WHERE member='crew'",[JSON.stringify({rank:"C3",dailyHours:8,fraction,thresholdOverride:0})]);
   const result=(await call("/ppi/crew","crew")).data;
   assert.equal(Number(result.eligible),seconds);
   assert.equal(Number(result.incentive),seconds/3600*12);
  }
  // A service timer alone must never generate payroll. A corrected day
  // replaces the reference time, and repeated reads must not duplicate pay.
  await pool.query("DELETE FROM legalflow.ppi_slots WHERE member='crew'");
  await pool.query("DELETE FROM legalflow.task_time WHERE id='shift'");
  await pool.query("INSERT INTO legalflow.task_time(id,user_id,assignment_id,started_at,ended_at,status) VALUES('service','crew','job',$1,$2,'Pending')",[day+"T01:00:00Z",day+"T02:00:00Z"]);
  let refs=(await call("/ppi/crew","crew")).data;
  assert.equal(Number(refs.base),0);
  await pool.query("INSERT INTO legalflow.task_time(id,user_id,started_at,ended_at,status) VALUES('shift','crew',$1,$2,'Approved')",[day+"T01:00:00Z",day+"T03:00:00Z"]);
  refs=(await call("/ppi/crew","crew")).data;
  assert.equal(Number(refs.base),40);
  assert.equal(Number(refs.approved_base),40);
  await pool.query("UPDATE legalflow.task_time SET ended_at=$1,status='Pending' WHERE id='shift'",[day+"T04:00:00Z"]);
  refs=(await call("/ppi/crew","crew")).data;
  assert.equal(Number(refs.base),60);
  assert.equal(Number(refs.approved_base),0);
  await pool.query("UPDATE legalflow.task_time SET status='Approved' WHERE id='shift'");
  refs=(await call("/ppi/crew","crew")).data;
  assert.equal(Number(refs.approved_base),60);
  assert.equal((await call("/ppi/crew","crew")).data.base,refs.base);
  await pool.query("DELETE FROM legalflow.task_time WHERE id='service'");
  // A prior day consumes the weekly budget, leaving only one hour today.
  await pool.query("DELETE FROM legalflow.ppi_slots WHERE member='crew'");
  await pool.query("UPDATE legalflow.ppi_member_settings SET settings=$1 WHERE member='crew'",[JSON.stringify({rank:"C3",dailyHours:8,fraction:1,weeklyHours:2,thresholdOverride:0})]);
  const weekDay=(new Date(day+"T12:00:00Z").getUTCDay()+6)%7;
  if(weekDay>0){
   await pool.query(`INSERT INTO legalflow.ppi_slots(member,day,slot_start,slot_end,worked_seconds,eligible_seconds,ppi,kpi,threshold,hourly_rate,base_amount,incentive_amount,approved,settings)
    VALUES('crew',$1::date-1,$1::date-interval '2 hours',$1::date-interval '1 hour',3600,3600,60,80,0,12,20,12,true,'{}')`,[day]);
   const weekly=(await call("/ppi/crew","crew")).data;
   assert.equal(Number(weekly.eligible),3600);
  }
  await pool.query("DELETE FROM legalflow.ppi_slots WHERE member='crew'");
  await pool.query("UPDATE legalflow.crew_standing SET adjustment=-100 WHERE member='crew'");
  const low=(await call("/ppi/crew","crew")).data;
  assert.ok(low.kpi<65);
  assert.equal(Number(low.eligible),0);
  assert.equal(Number(low.rate),0);
  await pool.query("UPDATE legalflow.crew_standing SET adjustment=40 WHERE member='crew'");
  const recovered=(await call("/ppi/crew","crew")).data;
  assert.ok(recovered.kpi>=65);
  // Previously stored slots remain unchanged on recovery.
  assert.equal(Number(recovered.eligible),0);
  await pool.query("DELETE FROM legalflow.ppi_slots WHERE member='crew'");
  const rebuilt=(await call("/ppi/crew","crew")).data;
  assert.ok(Number(rebuilt.eligible)>0);
  await pool.query("DELETE FROM legalflow.ppi_slots WHERE member='crew'");
  await pool.query("DELETE FROM legalflow.ppi_events WHERE member='crew'");
  const body={points:60,reason:"Test points",requestId:"12345678-1234-4123-8123-123456789012"};
  assert.equal((await call("/ppi/crew/adjust","manager","POST",body)).status,200);
  assert.equal((await call("/ppi/crew/adjust","manager","POST",body)).status,200);
  const data=await call("/ppi/crew","crew");assert.equal(data.status,200);assert.equal(data.data.score,60);assert.equal(data.data.history.length,1);assert.equal(data.data.rank,"C3");
  // A manual adjustment changes the live score and future intervals only.
  const before=(await call("/ppi/crew","crew")).data;
  const adjusted=await call("/ppi/crew/adjust","manager","POST",{points:-15,reason:"Set test score to 45",requestId:"22345678-1234-4123-8123-123456789012"});
  assert.equal(adjusted.status,200);
  const after=(await call("/ppi/crew","crew")).data;
  assert.equal(after.score,45);
  assert.equal(after.base,before.base);
  assert.equal(after.incentive,before.incentive);
  assert.equal(after.approved_incentive,before.approved_incentive);
  assert.deepEqual(after.slots.map(x=>[x.slot_start,x.ppi,x.hourly_rate]),before.slots.map(x=>[x.slot_start,x.ppi,x.hourly_rate]));
  // An event inside a quarter applies only after its timestamp.
  await pool.query("DELETE FROM legalflow.ppi_slots WHERE member='crew'");
  await pool.query("DELETE FROM legalflow.ppi_events WHERE member='crew'");
  await pool.query("UPDATE legalflow.ppi_member_settings SET settings=$1 WHERE member='crew'",[JSON.stringify({thresholdOverride:40,dailyHours:8,weeklyHours:40,fraction:1})]);
  await pool.query("UPDATE legalflow.crew_standing SET rank='C1' WHERE member='crew'");
  await pool.query("UPDATE legalflow.task_time SET started_at=$1,ended_at=$2,status='Approved' WHERE id='shift'",[day+"T10:00:00Z",day+"T11:00:00Z"]);
  await pool.query("INSERT INTO legalflow.ppi_events(id,member,day,occurred_at,kind,points,score_after,kpi,source_key,reason) VALUES('33333333-3333-4333-8333-333333333333','crew',$1,$2,'manual',45,45,80,'boundary','test')",[day,day+"T10:07:00Z"]);
  const boundary=(await call("/ppi/crew","crew")).data;
  assert.equal(Number(boundary.base),20);
  assert.ok(Math.abs(Number(boundary.incentive)-53/60*.5)<.00001);
  assert.equal(Number(boundary.approved_incentive),Number(boundary.incentive));

 }finally{if(server)await new Promise(r=>server.close(r));await pool.end();await socket.stop();await db.close();}
});
