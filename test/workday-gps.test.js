import test from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";

test("workday GPS sessions respect office scope and date filters", async () => {
 const db=await PGlite.create();
 Object.assign(process.env,{NODE_ENV:"test",WORKDAY_GPS_ENABLED:"true",DATABASE_URL:"postgresql://test:test@localhost/test",DB_SSL_MODE:"disable",
 SESSION_SECRET:"test-only-0123456789-abcdefghijklmnopqrstuvwxyz",APP_ENCRYPTION_KEY:"a".repeat(64),
 APP_ORIGIN:"http://localhost:8080",DROPBOX_REDIRECT_URI:"http://localhost:8080/callback"});
 const {pool}=await import("../src/config/database.js");
 const {workdayGpsRoutes,locationGaps}=await import("../src/taskboard/workday-gps.js");
 const original=pool.query;
 pool.query=(sql,args)=>db.query(sql,args);
 try {
  await db.exec(`CREATE SCHEMA legalflow;
   CREATE TABLE legalflow.users(id text primary key,name text);
   CREATE TABLE legalflow.crew_profiles(user_id text,manager_id text);
   CREATE TABLE legalflow.field_location_access(member text,viewer text);
   CREATE TABLE legalflow.task_time(id text,ended_at timestamptz,break_started_at timestamptz);
   CREATE TABLE legalflow.shift_location_sessions(id uuid,shift_id text,member text,started_at timestamptz,ended_at timestamptz);
   CREATE TABLE legalflow.shift_positions(shift_id text,at timestamptz,lat float,lng float,accuracy float);
   INSERT INTO legalflow.users VALUES ('a','A'),('b','B'),('c','C');
   INSERT INTO legalflow.crew_profiles VALUES ('a','m'),('b','other'),('c','other');
   INSERT INTO legalflow.field_location_access VALUES ('b','m');
   INSERT INTO legalflow.task_time VALUES ('a','2026-12-23 12:00Z',null),('b','2026-12-23 12:00Z',null),('c','2026-12-23 12:00Z',null);
   INSERT INTO legalflow.shift_location_sessions VALUES
   ('00000000-0000-4000-8000-000000000001','a','a','2026-12-23 10:00Z','2026-12-23 12:00Z'),
   ('00000000-0000-4000-8000-000000000002','b','b','2026-12-23 10:00Z','2026-12-23 12:00Z'),
   ('00000000-0000-4000-8000-000000000003','c','c','2026-12-23 10:00Z','2026-12-23 12:00Z');
   INSERT INTO legalflow.shift_positions VALUES ('a','2026-12-23 10:10Z',1,2,3);`);
  const handlers={};workdayGpsRoutes({get:(path,fn)=>handlers[path]=fn});
  async function call(path,user,query={},params={}) {
   let result;const res={set(){return this},json(v){result=v}};
   await handlers[path]({user,query,params},res);return result;
  }
  const query={from:"2026-12-23",through:"2026-12-23",zone:"UTC"};
  const list=await call("/workday-gps",{role:"manager",id:"m"},query);
  assert.deepEqual(list.rows.map(r=>r.member).sort(),["a","b"]);
  assert.equal((await call("/workday-gps",{role:"owner",id:"o"},query)).rows.length,3);
  assert.equal((await call("/workday-gps",{role:"manager",id:"none"},query)).rows.length,0);
  const detail=await call("/workday-gps/:id",{role:"manager",id:"m"},{},{id:"00000000-0000-4000-8000-000000000001"});
  assert.equal(detail.points.length,1);assert.equal(detail.gaps.length,1);
  await assert.rejects(call("/workday-gps/:id",{role:"manager",id:"m"},{},{id:"00000000-0000-4000-8000-000000000003"}));
  await assert.rejects(call("/workday-gps",{role:"crew",id:"a"},query));
  assert.deepEqual(locationGaps("2026-12-23T10:00Z","2026-12-23T10:15Z",[]),[]);
 } finally {pool.query=original;await pool.end();await db.close();}
});
