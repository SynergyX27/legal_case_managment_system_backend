import test from "node:test";
import assert from "node:assert/strict";
import {PGlite} from "@electric-sql/pglite";

test("scheduling blocks explicit days off and office pauses, leaving unset days unknown",async()=>{
 Object.assign(process.env,{NODE_ENV:"test",DATABASE_URL:"postgresql://test:test@localhost/test",DB_SSL_MODE:"disable",
 SESSION_SECRET:"test-scheduling-secret-abcdefghijklmnopqrstuvwxyz",APP_ENCRYPTION_KEY:"a".repeat(64),
 APP_ORIGIN:"http://localhost:8080",DROPBOX_REDIRECT_URI:"http://localhost:8080/callback"});
 const {requireAvailableOnDay}=await import("../src/taskboard/availability.js");
 const {pool}=await import("../src/config/database.js");
 const db=await PGlite.create();
 try{
  await db.exec(`CREATE SCHEMA legalflow;
   CREATE TABLE legalflow.users(id text primary key,name text);
   CREATE TABLE legalflow.crew_profiles(user_id text primary key,data jsonb);
   CREATE TABLE legalflow.crew_availability(member text,day date,off boolean);
   INSERT INTO legalflow.users VALUES ('a','Available'),('b','Day off'),('c','Paused');
   INSERT INTO legalflow.crew_profiles VALUES ('a','{}'),('b','{}'),('c','{"availabilityPaused":true}');
   INSERT INTO legalflow.crew_availability VALUES ('a','2026-12-25',false),('b','2026-12-25',true);`);
  await requireAvailableOnDay(db,["a","b"],"2026-12-26");
  await requireAvailableOnDay(db,["a"],"2026-12-25");
  await assert.rejects(()=>requireAvailableOnDay(db,["a","b"],"2026-12-25"),/Unavailable.*Day off/);
  await assert.rejects(()=>requireAvailableOnDay(db,["c"],"2026-12-26"),/Unavailable.*Paused/);
 }finally{await db.close();await pool.end();}
});
