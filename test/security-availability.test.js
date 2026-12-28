import test from "node:test";
import assert from "node:assert/strict";
import {PGlite} from "@electric-sql/pglite";
import {PGLiteSocketServer} from "@electric-sql/pglite-socket";
test("availability access and audited approval",async()=>{
 const db=await PGlite.create(),socket=new PGLiteSocketServer({db,host:"127.0.0.1",port:0});await socket.start();
 const port=socket.getServer?.()?.address()?.port??socket.server?.address()?.port??socket.port;
 Object.assign(process.env,{NODE_ENV:"test",WORKDAY_GPS_ENABLED:"true",DATABASE_URL:`postgresql://test:test@127.0.0.1:${port}/test`,DB_SSL_MODE:"disable",DB_POOL_MAX:"1",SESSION_SECRET:"test-security-session-secret-abcdefghijklmnopqrstuvwxyz",APP_ENCRYPTION_KEY:"a".repeat(64),APP_ORIGIN:"http://localhost:8080",DROPBOX_REDIRECT_URI:"http://localhost:8080/callback"});
 const {pool}=await import("../src/config/database.js"),{migrate}=await import("../scripts/migrate.js"),{securityComplianceRoutes}=await import("../src/taskboard/security-compliance.js");
 const express=(await import("express")).default;let server;
 try{
 await migrate();
 await pool.query("INSERT INTO legalflow.users(id,name,email,username,password_hash,role,status) VALUES ('c','Crew','c@test.invalid','c','x','crew','Active'),('o','Owner','o@test.invalid','o','x','owner','Active'),('m','Manager','m@test.invalid','m','x','manager','Active')");
 await pool.query("INSERT INTO legalflow.crew_profiles(user_id,manager_id,data) VALUES('c','m','{}')");
 const app=express(),router=express.Router();app.use(express.json());app.use((req,res,next)=>{const id=req.headers["x-user"]||"c";req.user={id,name:id,role:id==="o"?"owner":id==="m"?"manager":"crew"};next();});securityComplianceRoutes(router);app.use(router);app.use((e,req,res,next)=>res.status(e.status||500).json({error:e.message}));
 server=app.listen(0,"127.0.0.1");await new Promise(r=>server.once("listening",r));
 async function call(path,user="c",body){const r=await fetch("http://127.0.0.1:"+server.address().port+path,{method:body?"POST":"GET",headers:{"content-type":"application/json","x-user":user},body:body?JSON.stringify(body):undefined});return {status:r.status,data:await r.json()};}
 assert.equal((await call("/work-access")).data.blocked,true);
 const day=(await pool.query("SELECT to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD') AS day")).rows[0].day;
 assert.equal((await call("/availability-requests","c",{day,start:"00:00",end:"23:59",off:false,timezone:"UTC",position:{lat:7,lng:80},reason:"Available for test"})).status,200);
 const rows=(await call("/security/availability-requests","m")).data.rows;
 assert.equal(rows.length,1);
 assert.equal((await call("/security/availability-requests/"+rows[0].id+"/decision","m",{approve:true,reason:"Approved test"})).status,403);
 const decision=await call("/security/availability-requests/"+rows[0].id+"/decision","o",{approve:true,reason:"Approved test"});assert.equal(decision.status,200,JSON.stringify(decision));
 assert.equal((await call("/work-access")).data.blocked,false);
 assert.equal((await call("/security/availability-requests","o")).data.rows[0].decided_name,"Owner");
 const gap=(await pool.query("INSERT INTO legalflow.gps_gap_reports(id,member,gap_start,gap_end) VALUES(gen_random_uuid(),'c',now()-interval '1 hour',now()) RETURNING id")).rows[0];
 const queue=await call("/security/gps-gaps?status=pending","m");assert.equal(queue.data.counts.pending,1);
 assert.equal((await call("/security/gps-gaps/"+gap.id+"/complete","c",{reason:"Reviewed GPS issue"})).status,403);
 assert.equal((await call("/security/gps-gaps/"+gap.id+"/complete","m",{reason:"GPS was unavailable indoors"})).status,200);
 assert.equal((await call("/work-access")).data.gaps.length,0);
 const done=await call("/security/gps-gaps?status=completed","o");assert.equal(done.data.rows[0].completed_name,"Manager");
 }finally{if(server)await new Promise(r=>server.close(r));await pool.end();await socket.stop();await db.close();}
});
