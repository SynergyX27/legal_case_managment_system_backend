import test from "node:test";
import assert from "node:assert/strict";
import {readFile,readdir} from "node:fs/promises";
import {PGlite} from "@electric-sql/pglite";
import {createHash} from "node:crypto";
import {PDFDocument} from "pdf-lib";

test("054 migrates historical workspace links and preserves existing signed archive records",async()=>{
 const db=await PGlite.create();
 try{
  const folder=new URL("../migrations/",import.meta.url);
  for(const file of (await readdir(folder)).filter(f=>f.endsWith(".sql")&&f<"054").sort())
    await db.exec(await readFile(new URL(file,folder),"utf8"));
  await db.exec(`
    INSERT INTO legalflow.clients(id,data) VALUES('legacy-client','{"name":"Legacy client"}'),('actual-client','{"name":"Actual case client"}');
    INSERT INTO legalflow.users(id,name,email,username,password_hash,role) VALUES('legacy-owner','Legacy owner','legacy@test.invalid','legacy-owner','test','owner');
    INSERT INTO legalflow.cases(id,number,client_id,staff_id,manager_id,data) VALUES
      ('old-case','OLD-001','legacy-client','legacy-owner','legacy-owner','{}'),
      ('actual-case','OLD-002','actual-client','legacy-owner','legacy-owner','{}');
    INSERT INTO legalflow.studio_workspaces(id,name,client_id,case_id,created_by) VALUES
      ('old-workspace','Old workspace','legacy-client','old-case','legacy-owner'),
      ('client-only','Client only','legacy-client',NULL,'legacy-owner'),
      ('empty-workspace','Empty workspace',NULL,'old-case','legacy-owner');
    INSERT INTO legalflow.file_collections(id,name,section,case_id,position,studio_agreements) VALUES
      ('existing-folder','Agreements','docs','actual-case',6,true),
      ('old-manual-folder','Agreements','docs','old-case',10,false);
  `);
  const pdf=await PDFDocument.create();pdf.addPage().drawText("Existing signed agreement");
  const bytes=Buffer.from(await pdf.save()),hash=createHash("sha256").update(bytes).digest("hex");
  for (const [id,wid,status] of [["existing","old-workspace","completed"],["missing-archive","old-workspace","completed"],["pending","old-workspace","pending"],["legacy-client-only","client-only","completed"]]){
    await db.query("INSERT INTO legalflow.studio_files(id,workspace_id,name,mime,contents,created_by) VALUES($1,$2,'Stored.pdf','application/pdf',$3,'legacy-owner')",["file-"+id,wid,bytes]);
    await db.query(`INSERT INTO legalflow.studio_envelopes(id,workspace_id,file_id,title,created_by,source_hash,working_pdf,status,completed_hash,completed_at)
      VALUES($1,$2,$3,$1,'legacy-owner',$4,$5,$6,CASE WHEN $6='completed' THEN $4 ELSE NULL END,CASE WHEN $6='completed' THEN '2026-12-27T00:00:00Z'::timestamptz ELSE NULL END)`,[id,wid,"file-"+id,hash,bytes,status]);
    await db.query(`INSERT INTO legalflow.studio_signers(id,envelope_id,user_id,email,display_name,position,field_names,token_hash,delivery,signed_at,signed_hash)
      VALUES($1,$2,'legacy-owner','legacy@test.invalid','Legacy owner',1,'["signature"]',$3,'sent',CASE WHEN $4='completed' THEN '2026-12-27T00:00:00Z'::timestamptz ELSE NULL END,CASE WHEN $4='completed' THEN $5 ELSE NULL END)`,["signer-"+id,id,"token-"+id,status,hash]);
  }
  // A previously archived document points at an actual case distinct from the legacy workspace.
  await db.query(`INSERT INTO legalflow.documents(id,case_id,name,mime,bytes,kind,dropbox_path,uploaded_by,state,collection_id,approval,upload_hash,studio_envelope_id)
    VALUES('old-document-id','actual-case','Original signed.pdf','application/pdf',$1,'pdf','studio://existing','legacy-owner','ready','existing-folder','approved',$2,'existing')`,[bytes.length,hash]);
  const previous=(await db.query("SELECT * FROM legalflow.documents WHERE id='old-document-id'")).rows[0];
  const signers=(await db.query("SELECT * FROM legalflow.studio_signers ORDER BY id")).rows;
  const migration=await readFile(new URL("054_studio_agreement_case_links.sql",folder),"utf8");
  await db.exec(migration);
  const rows=(await db.query("SELECT id,case_id,client_id,working_pdf,completed_hash FROM legalflow.studio_envelopes ORDER BY id")).rows;
  const byId=Object.fromEntries(rows.map(e=>[e.id,e]));
  assert.equal(byId.existing.case_id,"actual-case");
  assert.equal(byId.existing.client_id,"actual-client");
  assert.equal(byId["missing-archive"].case_id,"old-case");
  assert.equal(byId.pending.case_id,"old-case");
  assert.equal(byId["legacy-client-only"].case_id,null);
  assert.equal(byId["legacy-client-only"].client_id,"legacy-client");
  assert.ok(rows.every(e=>Buffer.from(e.working_pdf).equals(bytes)));
  assert.equal(byId.existing.completed_hash,hash);
  assert.deepEqual((await db.query("SELECT * FROM legalflow.studio_signers ORDER BY id")).rows,signers);
  assert.deepEqual((await db.query("SELECT * FROM legalflow.documents WHERE id='old-document-id'")).rows[0],previous);
  assert.deepEqual((await db.query("SELECT studio_envelope_id,case_id FROM legalflow.documents ORDER BY studio_envelope_id")).rows,[
    {studio_envelope_id:"existing",case_id:"actual-case"},{studio_envelope_id:"missing-archive",case_id:"old-case"}
  ]);
  assert.equal((await db.query("SELECT studio_agreements FROM legalflow.file_collections WHERE id='old-manual-folder'")).rows[0].studio_agreements,true);
  // Reconciliation is idempotent and cannot duplicate archived documents.
  await db.exec(migration.slice(migration.indexOf("-- Ensure the managed folder")));
  assert.equal((await db.query("SELECT count(*)::int AS n FROM legalflow.documents")).rows[0].n,2);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM legalflow.file_collections WHERE studio_agreements")).rows[0].n,2);
 }finally{await db.close();}
});
