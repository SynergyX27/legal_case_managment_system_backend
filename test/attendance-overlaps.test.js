import test from "node:test";
import assert from "node:assert/strict";
import {PGlite} from "@electric-sql/pglite";
import {dayOverlapDetails,dayOverlapPredicate} from "../src/taskboard/attendance-overlaps.js";

test("only overlapping day records for the same member block approval",async()=>{
 const db=new PGlite();
 try {
  await db.exec(`CREATE SCHEMA legalflow;
   CREATE TABLE legalflow.task_time(id text,user_id text,assignment_id text,started_at timestamptz,ended_at timestamptz,status text,breaks jsonb);
   INSERT INTO legalflow.task_time VALUES
   ('day','u',null,'2026-01-01 09:00Z','2026-01-01 17:00Z','Pending','[]'),
   ('overlap','u',null,'2026-01-01 16:00Z','2026-01-01 18:00Z','Approved','[]'),
   ('adjacent','u',null,'2026-01-01 17:00Z','2026-01-01 19:00Z','Pending','[]'),
   ('service','u','job','2026-01-01 10:00Z','2026-01-01 11:00Z','Recorded','[]'),
   ('other','v',null,'2026-01-01 10:00Z','2026-01-01 11:00Z','Pending','[]');`);
  const {rows}=await db.query(`SELECT ${dayOverlapDetails("t")} AS conflicts FROM legalflow.task_time t WHERE t.id='day'`);
  assert.deepEqual(rows[0].conflicts.map(r=>r.id),["overlap"]);
  const check=await db.query(`SELECT o.id FROM legalflow.task_time o JOIN legalflow.task_time t ON t.id='day' WHERE ${dayOverlapPredicate("o","t")}`);
  assert.deepEqual(check.rows.map(r=>r.id),["overlap"]);
 } finally {await db.close();}
});
