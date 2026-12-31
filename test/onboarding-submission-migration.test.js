import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {PGlite} from "@electric-sql/pglite";
test("migration preserves completed crew and saved answers, converts partial submissions to drafts",async()=>{
 const db=await PGlite.create();
 try{
  await db.exec(`CREATE SCHEMA legalflow;
  CREATE TABLE legalflow.onboarding_enrollments(member text PRIMARY KEY,completed_at timestamptz);
  CREATE TABLE legalflow.onboarding_items(member text,code text,position int,required boolean,status text,note text,answers jsonb,file_name text);
  INSERT INTO legalflow.onboarding_enrollments VALUES ('complete',now()),('full',NULL),('partial',NULL),('correction',NULL);
  INSERT INTO legalflow.onboarding_items VALUES
   ('complete','APP',1,true,'Approved','','{"q":"Saved"}',NULL),
   ('full','APP',1,true,'Submitted','','{"q":"Saved"}',NULL),('full','ID',2,true,'Submitted','','{}','id.pdf'),
   ('partial','APP',1,true,'Submitted','','{"q":"Saved"}',NULL),('partial','ID',2,true,'Pending','','{}',NULL),
   ('correction','APP',1,true,'Changes requested','Clarify','{"q":"Saved"}',NULL),('correction','ID',2,true,'Submitted','','{}','id.pdf');`);
  await db.exec(await readFile(new URL("../migrations/066_onboarding_single_submission.sql",import.meta.url),"utf8"));
  const rows=(await db.query("SELECT * FROM legalflow.onboarding_enrollments ORDER BY member")).rows;
  assert.deepEqual(rows.map(r=>r.submission_status),["Approved","Changes requested","Submitted","Draft"]);
  assert.equal(rows.find(r=>r.member==="full").submission_revision,1);
  assert.equal(rows.find(r=>r.member==="correction").submission_note,"APP: Clarify");
  const partial=(await db.query("SELECT * FROM legalflow.onboarding_items WHERE member='partial' AND code='APP'")).rows[0];
  assert.equal(partial.status,"Pending");assert.equal(partial.answers.q,"Saved");
  assert.equal((await db.query("SELECT file_name FROM legalflow.onboarding_items WHERE member='correction' AND code='ID'")).rows[0].file_name,"id.pdf");
 }finally{await db.close();}
});
