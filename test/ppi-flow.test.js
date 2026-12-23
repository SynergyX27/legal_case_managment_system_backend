import test from "node:test";
import assert from "node:assert/strict";
import {PGlite} from "@electric-sql/pglite";
import {PGLiteSocketServer} from "@electric-sql/pglite-socket";
test("PPI permissions, settings, score and idempotency",async()=>{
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
  const body={points:60,reason:"Test points",requestId:"12345678-1234-4123-8123-123456789012"};
  assert.equal((await call("/ppi/crew/adjust","manager","POST",body)).status,200);
  assert.equal((await call("/ppi/crew/adjust","manager","POST",body)).status,200);
  const data=await call("/ppi/crew","crew");assert.equal(data.status,200);assert.equal(data.data.score,60);assert.equal(data.data.history.filter(e=>e.kind==="manual").length,1);assert.equal(data.data.rank,"C3");
 }finally{if(server)await new Promise(r=>server.close(r));await pool.end();await socket.stop();await db.close();}
});
