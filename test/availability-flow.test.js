import test from "node:test";
import assert from "node:assert/strict";
import {PGlite} from "@electric-sql/pglite";
import {PGLiteSocketServer} from "@electric-sql/pglite-socket";
test("daily availability save, confirm, notification and office visibility",async()=>{
 const db=await PGlite.create(),socket=new PGLiteSocketServer({db,host:"127.0.0.1",port:0});
 await socket.start();
 const port=socket.getServer?.()?.address()?.port??socket.server?.address()?.port??socket.port;
 Object.assign(process.env,{NODE_ENV:"test",DATABASE_URL:`postgresql://test:test@127.0.0.1:${port}/test`,DB_SSL_MODE:"disable",DB_POOL_MAX:"1",
 SESSION_SECRET:"test-availability-session-secret-abcdefghijklmnopqrstuvwxyz",APP_ENCRYPTION_KEY:"a".repeat(64),APP_ORIGIN:"http://localhost:8080",DROPBOX_APP_KEY:"test",DROPBOX_APP_SECRET:"test",DROPBOX_REFRESH_TOKEN:"test",DROPBOX_REDIRECT_URI:"http://localhost:8080/callback"});
 const {pool}=await import("../src/config/database.js"),{migrate}=await import("../scripts/migrate.js"),{availabilityRoutes,sendAvailabilityReminders}=await import("../src/taskboard/availability.js");
 const express=(await import("express")).default;
 let server;
 try{
  await migrate();
  await pool.query("INSERT INTO legalflow.users(id,name,email,username,password_hash,role,status) VALUES ('crew','Crew','crew@test.invalid','crew','x','crew','Active'),('manager','Manager','manager@test.invalid','manager','x','manager','Active'),('owner','Owner','owner@test.invalid','owner','x','owner','Active'),('inactive','Inactive','inactive@test.invalid','inactive','x','owner','Inactive')");
  await pool.query("INSERT INTO legalflow.crew_profiles(user_id,manager_id,data) VALUES('crew','manager','{}')");
  const app=express();app.use(express.json());const router=express.Router();
  app.use((req,res,next)=>{req.user=req.headers['x-test-role']==='manager'?{id:'manager',role:'manager',name:'Manager'}:{id:'crew',role:'crew',name:'Crew'};next();});
  availabilityRoutes(router);app.use('/api/taskboard',router);
  app.use((err,req,res,next)=>res.status(err.status||500).json({error:err.message}));
  server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  const base=`http://127.0.0.1:${server.address().port}/api/taskboard`;
  async function call(path,method='GET',body,role){const r=await fetch(base+path,{method,headers:{'content-type':'application/json',...(role?{'x-test-role':role}:{})},body:body?JSON.stringify(body):undefined});return {status:r.status,data:await r.json()};}
  const day='2026-12-22';
  assert.equal((await call('/availability','PUT',{day,start:'09:00',end:'17:00',off:false,timezone:'America/New_York',reminder:new Date(Date.now()-1000).toISOString()})).status,200);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM legalflow.notifications WHERE user_id='owner' AND kind='crew_availability'")).rows[0].n,1);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM legalflow.notifications WHERE user_id='manager' AND kind='crew_availability'")).rows[0].n,1);
  await sendAvailabilityReminders();
  assert.equal((await call('/availability/'+day+'/confirm','POST',{})).status,200);
  assert.equal((await call('/availability/'+day+'/confirm','POST',{})).status,200);
  const mine=await call('/availability?start='+day+'&end='+day);
  assert.ok(mine.data[0].confirmed_at);assert.ok(mine.data[0].reminded_at);
  const office=await call('/crew-availability?day='+day,'GET',undefined,'manager');
  assert.equal(office.data[0].start,'09:00');assert.ok(office.data[0].confirmed_at);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM legalflow.notifications WHERE user_id='manager' AND kind='crew_availability'")).rows[0].n,1);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM legalflow.notifications WHERE user_id='owner' AND kind='crew_availability'")).rows[0].n,1);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM legalflow.notifications WHERE user_id='inactive' AND kind='crew_availability'")).rows[0].n,0);
  assert.equal((await call('/availability','PUT',{day:'2026-12-23',off:true,timezone:'UTC'})).status,200);
  assert.equal((await call('/availability/2026-12-23','DELETE')).status,200);
  assert.equal((await call('/availability?start=2026-12-23&end=2026-12-23')).data.length,0);
  assert.ok((await call('/availability?start='+day+'&end='+day)).data[0].confirmed_at);
  assert.equal((await call('/availability/'+day,'DELETE',undefined,'manager')).status,403);
  assert.equal((await call('/availability','PUT',{day,start:'09:00',end:'17:00',off:false,timezone:'UTC'},'manager')).status,403);
 }finally{if(server)await new Promise(r=>server.close(r));await pool.end();await socket.stop();await db.close();}
});
