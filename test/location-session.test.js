import test from "node:test";
import assert from "node:assert/strict";
import {PGlite} from "@electric-sql/pglite";
import {PGLiteSocketServer} from "@electric-sql/pglite-socket";

test("workday location requires an explicit open session",async()=>{
 const db=await PGlite.create(),socket=new PGLiteSocketServer({db,host:"127.0.0.1",port:0});
 await socket.start();
 const port=socket.getServer?.()?.address()?.port??socket.server?.address()?.port??socket.port;
 Object.assign(process.env,{NODE_ENV:"test",WORKDAY_GPS_ENABLED:"true",DATABASE_URL:`postgresql://test:test@127.0.0.1:${port}/test`,DB_SSL_MODE:"disable",DB_POOL_MAX:"2",SESSION_SECRET:"test-location-session-secret-abcdefghijklmnopqrstuvwxyz",APP_ENCRYPTION_KEY:"a".repeat(64),APP_ORIGIN:"http://localhost:8080",DROPBOX_APP_KEY:"test",DROPBOX_APP_SECRET:"test",DROPBOX_REFRESH_TOKEN:"test",DROPBOX_REDIRECT_URI:"http://localhost:8080/callback"});
 const {pool}=await import("../src/config/database.js"),{migrate}=await import("../scripts/migrate.js");
 const {travelComplianceRoutes}=await import("../src/taskboard/travel-compliance.js");
 const {syncGaps}=await import("../src/taskboard/gps-gaps.js");
 const express=(await import("express")).default;let server;
 try{
  await migrate();
  await pool.query("INSERT INTO legalflow.users(id,name,email,username,password_hash,role,status) VALUES ('c','Crew','c@test.invalid','crew','x','crew','Active')");
  const app=express();app.use(express.json());app.use((req,res,next)=>{req.user={id:"c",role:"crew"};next();});
  const router=express.Router();travelComplianceRoutes(router,()=>{});app.use(router);
  app.use((e,req,res,next)=>res.status(e.status||400).json({error:e.message}));
  server=app.listen(0,"127.0.0.1");await new Promise(r=>server.once("listening",r));
  const call=async(path,body,headers={})=>{const r=await fetch("http://127.0.0.1:"+server.address().port+path,{method:"POST",headers:{"content-type":"application/json",...headers},body:JSON.stringify(body)});return {status:r.status,data:await r.json()};};
  assert.equal((await call("/shift-gps/start",{})).status,409);
  await pool.query("INSERT INTO legalflow.task_time(id,user_id,started_at) VALUES('shift','c',now()-interval '1 hour')");
  assert.equal((await syncGaps(pool,"c")).length,0);
  const session=await call("/shift-gps/start",{});assert.equal(session.status,200);
  assert.equal((await call("/shift-gps/start",{})).data.id,session.data.id);
  const points=[{at:new Date(Date.now()+1000).toISOString(),lat:40,lng:-74,accuracy:10}];
  assert.notEqual((await call("/shift-gps/shift/points",points)).status,200);
  assert.equal((await call("/shift-gps/shift/points",points,{"X-Location-Session":session.data.id})).status,200);
  assert.equal((await call("/shift-gps/sessions/"+session.data.id+"/stop",{})).status,200);
  assert.equal((await call("/shift-gps/shift/points",points,{"X-Location-Session":session.data.id})).status,409);
 }finally{if(server)await new Promise(r=>server.close(r));await pool.end();await socket.stop();await db.close();}
});
