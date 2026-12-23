import test from "node:test";
import assert from "node:assert/strict";
import {PGlite} from "@electric-sql/pglite";
import {requireElapsedAttendance} from "../src/taskboard/attendance-approval.js";
test("approval rejects future finishes and accepts elapsed finishes",async()=>{
 const db=new PGlite();
 try{
  await requireElapsedAttendance(db,{ended_at:"2000-01-01T00:00:00Z"});
  await assert.rejects(()=>requireElapsedAttendance(db,{ended_at:"2100-01-01T00:00:00Z"}),/future/);
 }finally{await db.close();}
});
