import test from "node:test";
import assert from "node:assert/strict";
import {readFile,readdir} from "node:fs/promises";
import {PGlite} from "@electric-sql/pglite";
import {PDFDocument} from "pdf-lib";
import {codes,mergeParagraph,resolveValues,renderPdf,combinePdfs,generateNext,archiveItem} from "../src/services/document-automation.service.js";
const p={runs:[{text:"Name: (",bold:true},{text:"@znme) # (@tscne)"}]};
const blocks=[{type:"paragraph",paragraph:p},{type:"table",rows:[[[{runs:[{text:"(@address)"}]}],[{runs:[{text:"Date (@dtxc)"}]}]]]},{type:"signature",value:"Rajitha Prasad"}];
const layout={paper:"letter",landscape:false,margin:"normal"};
test("placeholder lookup supports split formatting, tables, custom mappings and manual values",()=>{
 assert.deepEqual(codes(blocks),["znme","tscne","address","dtxc"]);
 const values=resolveValues({blocks,mappings:{address:"manual"}},{number:"C-01",data:{residentName:"Jane Doe",residentAddress:"Old"}},{address:"New"},"2027-01-01");
 assert.deepEqual(values,{znme:"Jane Doe",tscne:"C-01",address:"New",dtxc:"2027-01-01"});
 assert.equal(mergeParagraph(p,values).runs.map(x=>x.text).join(""),"Name: Jane Doe # C-01");
 assert.equal(resolveValues({blocks,mappings:{}},null).znme,"");
});
test("PDF renderer generates a real PDF, combined PDF preserves page count",async()=>{
 const pdf=await renderPdf(blocks,layout,{znme:"Jane Doe",tscne:"C-01",address:"New",dtxc:"2027-01-01"});
 const parsed=await PDFDocument.load(pdf);assert.equal(parsed.getPageCount(),1);
 assert.equal((await PDFDocument.load(await combinePdfs([pdf,pdf]))).getPageCount(),2);
});
test("migration, durable queued generation, and idempotent case filing",async()=>{
 const db=await PGlite.create();
 try{
 const dir=new URL("../migrations/",import.meta.url);
 for(const f of (await readdir(dir)).filter(f=>f.endsWith(".sql")).sort())await db.exec(await readFile(new URL(f,dir),"utf8"));
 await db.exec(`INSERT INTO legalflow.users(id,name,email,username,password_hash,role) VALUES('u','Owner','u@test.invalid','u','test','owner'); INSERT INTO legalflow.clients(id,data) VALUES('cl','{}'); INSERT INTO legalflow.cases(id,number,client_id,staff_id,manager_id,data) VALUES('c','C-01','cl','u','u','{}'); INSERT INTO legalflow.automation_jobs(id,owner_id) VALUES('j','u');`);
 await db.query("INSERT INTO legalflow.automation_items(id,job_id,case_id,name,blocks,layout,field_values) VALUES('i','j','c','Notice.pdf',$1,$2,$3)",[JSON.stringify(blocks),layout,{znme:"Jane",tscne:"C-01",address:"Main",dtxc:"2027-01-01"}]);
 await db.exec("BEGIN");assert.equal(await generateNext(db),true);await db.exec("COMMIT");
 const item=(await db.query("SELECT * FROM legalflow.automation_items WHERE id='i'")).rows[0];assert.equal(item.status,"ready");assert.ok(item.pdf.length);
 await db.exec("BEGIN");await archiveItem(db,item,{id:"u"});await archiveItem(db,item,{id:"u"});await db.exec("COMMIT");
 assert.equal((await db.query("SELECT count(*)::int AS n FROM legalflow.documents WHERE automation_item_id='i'")).rows[0].n,1);
 }finally{await db.close();}
});
