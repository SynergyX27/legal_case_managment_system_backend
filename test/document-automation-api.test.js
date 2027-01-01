import test from "node:test";
import assert from "node:assert/strict";
import {PGlite} from "@electric-sql/pglite";
import {PGLiteSocketServer} from "@electric-sql/pglite-socket";
import {PDFDocument,PDFName} from "pdf-lib";
import {generateNext} from "../src/services/document-automation.service.js";
import {completePdf} from "../src/services/signing-pdf.service.js";
test("classic typed signatures use the bundled script font without changing page count",async()=>{
 const doc=await PDFDocument.create(),page=doc.addPage([612,792]);page.drawText("Original document");
 const field=doc.getForm().createTextField("Signature");field.addToPage(page,{x:70,y:50,width:180,height:48});field.acroField.dict.set(PDFName.of("FT"),PDFName.of("Sig"));field.acroField.dict.delete(PDFName.of("V"));
 const out=await completePdf(await doc.save({updateFieldAppearances:false}),null,["Signature"],{name:"Jane Doe",typedSignature:"Jane Doe",signatureStyle:"classic"});
 assert.equal((await PDFDocument.load(out)).getPageCount(),1);
});
test("automation API requires review, uses customer boundaries, files PDF and queues email once",async()=>{
 const db=await PGlite.create(),socket=new PGLiteSocketServer({db,host:"127.0.0.1",port:0});await socket.start();
 Object.assign(process.env,{NODE_ENV:"test",DATABASE_URL:"postgresql://test:test@127.0.0.1:"+socket.getServerConn().split(":").at(-1)+"/test",DB_SSL_MODE:"disable",DB_POOL_MAX:"1",SESSION_SECRET:"test-secret-0123456789-abcdefghijklmnopqrstuvwxyz",APP_ENCRYPTION_KEY:"a".repeat(64),APP_ORIGIN:"http://localhost:8080",DROPBOX_REDIRECT_URI:"http://localhost:8080/api/integrations/dropbox/callback",SMTP_ENABLED:"true",SMTP_HOST:"localhost",SMTP_USER:"test",SMTP_PASSWORD:"test",MAIL_FROM:"test@example.com"});
 const {pool,transaction}=await import("../src/config/database.js"),{migrate}=await import("../scripts/migrate.js"),{createApp}=await import("../src/app.js"),{createUserRecord}=await import("../src/controllers/auth.controller.js");let server;
 try{
 const {smtpTransport}=await import("../src/services/email.service.js");smtpTransport().sendMail=async message=>({accepted:[message.to],rejected:[]});
 await migrate();const create=(username,role)=>createUserRecord({name:username,email:username+"@test.invalid",username,password:"Test-password-12345",role},{role:"owner"});
 const owner=await create("owner","owner"),customer=await create("customer","customer"),other=await create("other","customer");
 await pool.query("INSERT INTO legalflow.cases(id,number,client_id,staff_id,manager_id,data) VALUES('c1','CASE-1',$1,$3,$3,'{\"residentName\":\"Jane\"}'),('c2','CASE-2',$2,$3,$3,'{}')",[customer.client_id,other.client_id,owner.id]);
 server=createApp().listen(0,"127.0.0.1");await new Promise(r=>server.once("listening",r));const base="http://127.0.0.1:"+server.address().port+"/api";
 async function client(identity){let cookie="",csrf="";const call=async(path,method="GET",body)=>{const r=await fetch(base+path,{method,headers:{Origin:"http://localhost:8080",...(cookie?{Cookie:cookie}:{}),...(csrf?{"X-CSRF-Token":csrf}:{}),...(body?{"Content-Type":"application/json"}:{})},body:body?JSON.stringify(body):undefined});if(r.headers.get("set-cookie"))cookie=r.headers.get("set-cookie").split(";")[0];const data=r.headers.get("content-type")?.includes("json")?await r.json():await r.arrayBuffer();if(data?.csrfToken)csrf=data.csrfToken;return {status:r.status,data};};await call("/auth/session");assert.equal((await call("/auth/login","POST",{identity,password:"Test-password-12345"})).status,200);const terms=(await call("/moderation/terms")).data;assert.equal((await call("/moderation/terms","POST",{version:terms.version,accepted:true})).status,200);return call;}
 const c=await client("customer"),o=await client("owner");const root="/document-automation";
 const opts=await c(root+"/options");assert.equal(opts.status,200,JSON.stringify(opts.data));assert.deepEqual(opts.data.cases.map(v=>v.id),["c1"]);assert.equal(opts.data.cases[0].customerEmail,"customer@test.invalid");assert.ok(opts.data.cases[0].customerName);
 // Verify expanded catalog, relationship resolution and protected values through the API.
 assert.equal(opts.data.fields.vis_ri,"visRI");assert.equal(opts.data.fields.monthly_rent,"monthlyRent");assert.equal(opts.data.fields.assigned_staff,"staff.name");
 assert.ok(!opts.data.fields.notes&&!opts.data.fields.service_instructions);
 const ownerCatalog=await o(root+"/options");assert.equal(ownerCatalog.data.fields.notes,"notes");
 const makeTemplate=(text,mappings={})=>({name:"Case field audit",blocks:[{type:"paragraph",paragraph:{runs:[{text}]}}],layout:{paper:"letter",landscape:false,margin:"normal"},mappings});
 assert.equal((await c(root+"/templates","POST",makeTemplate("(@notes)"))).status,403);
 assert.equal((await c(root+"/templates","POST",makeTemplate("(@alias)",{alias:"instructions"}))).status,403);
 await pool.query("UPDATE legalflow.cases SET data=data||$1::jsonb WHERE id='c1'",[{refId:"GA27-00001",attorney:"Attorney Name",residentPhone:"4045550100",monthlyRent:600,moneyOwed:1200,visRI:"Ready",unit:"B2",serviceTime:"10:00",notes:"Internal only"}]);
 const fullTemplate=await c(root+"/templates","POST",makeTemplate("(@ref_id) (@attorney) (@resident_phone) (@monthly_rent) (@balance_owed) (@vis_ri) (@unit) (@service_time) (@assigned_staff) (@case_manager)"));
 assert.equal(fullTemplate.status,200,JSON.stringify(fullTemplate.data));
 const expandedInput={templateIds:[fullTemplate.data.id],caseIds:["c1"]};
 const expandedCheck=await c(root+"/preflight","POST",expandedInput);assert.deepEqual(expandedCheck.data.missing,[]);
 const expandedJob=await c(root+"/jobs","POST",expandedInput);assert.equal(expandedJob.status,200,JSON.stringify(expandedJob.data));
 const expandedRow=(await pool.query("SELECT id,field_values,recipient FROM legalflow.automation_items WHERE job_id=$1",[expandedJob.data.id])).rows[0];
 assert.equal(expandedRow.recipient,"customer@test.invalid");
 const expandedValues=expandedRow.field_values;
 assert.deepEqual(expandedValues,{ref_id:"GA27-00001",attorney:"Attorney Name",resident_phone:"4045550100",monthly_rent:"600.00",balance_owed:"1200.00",vis_ri:"Ready",unit:"B2",service_time:"10:00",assigned_staff:"owner",case_manager:"owner"});
 await transaction(generateNext);
 const expandedPath=root+"/jobs/"+expandedJob.data.id;
 const expandedHistory=await c(expandedPath);assert.equal(expandedHistory.data.items[0].customerEmail,"customer@test.invalid");assert.ok(expandedHistory.data.items[0].pdfBytes>0);
 // Old or print-only documents can be assigned without regenerating; edits do not touch the customer's address.
 assert.equal((await c(expandedPath+"/recipients","PATCH",{entries:[{itemId:expandedRow.id,recipient:""}]})).status,200);
 assert.equal((await c(expandedPath)).data.items[0].recipient,null);
 assert.equal((await o(expandedPath+"/recipients","PATCH",{entries:[{itemId:expandedRow.id,recipient:"owner@test.invalid"}]})).status,404);
 assert.equal((await c(expandedPath+"/recipients","PATCH",{entries:[{itemId:expandedRow.id,recipient:"customer@test.invalid"}]})).status,200);
 assert.equal((await c(expandedPath)).data.items[0].recipient,"customer@test.invalid");
 const tpl=await c(root+"/templates","POST",{name:"Notification",blocks:[{type:"paragraph",paragraph:{runs:[{text:"Dear (@znme), case (@tscne) — (@address)"}]}}],layout:{paper:"letter",landscape:false,margin:"normal"}});assert.equal(tpl.status,200,JSON.stringify(tpl.data));
 const data={templateIds:[tpl.data.id],caseIds:["c1"],recipients:{c1:"jane@test.invalid"}};
 assert.equal((await c(root+"/preflight","POST",{...data,caseIds:["c2"]})).status,404);
 const missing=await c(root+"/preflight","POST",data);assert.equal(missing.status,200,JSON.stringify(missing.data));assert.equal(missing.data.missing[0].code,"address");
 assert.equal((await c(root+"/jobs","POST",data)).status,422);
 const job=await c(root+"/jobs","POST",{...data,overrides:{c1:{address:"Main Street"}}});assert.equal(job.status,200,JSON.stringify(job.data));const j=root+"/jobs/"+job.data.id;
 assert.equal((await o(j)).status,404);
 await transaction(generateNext);const status=await c(j);assert.equal(status.status,200,JSON.stringify(status.data));const i=status.data.items[0].id;assert.equal(status.data.items[0].status,"ready");
 assert.equal((await c(j+"/email","POST",{itemIds:[i]})).status,422);
 assert.equal((await c(j+"/items/"+i+"/pdf")).status,200);
 assert.equal((await c(j+"/approve","POST",{itemIds:[i]})).status,200);
 assert.equal((await c(j)).data.items[0].recipient,"jane@test.invalid");
 assert.equal((await c(j+"/email","POST",{itemIds:[i],expectedRecipients:{[i]:"wrong@test.invalid"}})).status,409);
 const file=(await pool.query("SELECT id FROM legalflow.documents WHERE automation_item_id=$1",[i])).rows[0];assert.ok(file);
 assert.equal((await c("/documents/"+file.id+"/content")).status,200);
 assert.equal((await c(j+"/email","POST",{itemIds:[i],expectedRecipients:{[i]:"jane@test.invalid"}})).status,200);
 assert.equal((await c(j+"/email","POST",{itemIds:[i]})).status,200);
 assert.equal((await pool.query("SELECT count(*)::int AS n FROM legalflow.email_outbox WHERE id=$1",["automation-"+i])).rows[0].n,1);
 assert.equal((await c(j+"/combined")).status,200);assert.equal((await c(j+"/zip")).status,200);
 const sign=await c(j+"/items/"+i+"/sign","POST",{recipient:"signer@test.invalid"});assert.equal(sign.status,201,JSON.stringify(sign.data));
 assert.equal((await c(j+"/items/"+i+"/sign","POST",{recipient:"signer@test.invalid"})).status,409);
 assert.equal((await c(j)).data.items[0].signingStatus,"pending");
 assert.equal((await pool.query("SELECT restricted FROM legalflow.studio_workspaces WHERE id=$1",["automation-private-"+customer.id])).rows[0].restricted,true);
 await pool.query("INSERT INTO legalflow.cases(id,number,client_id,staff_id,manager_id,data) SELECT 'bulk-'||n,'BULK-'||n,$1,$2,$2,'{\"residentName\":\"Example\",\"residentAddress\":\"Main Street\"}'::jsonb FROM generate_series(1,1000) n",[customer.client_id,owner.id]);
 const bulk=await c(root+"/jobs","POST",{templateIds:[tpl.data.id],caseIds:Array.from({length:1000},(_,i)=>"bulk-"+(i+1))});
 assert.equal(bulk.status,200,JSON.stringify(bulk.data));assert.equal(bulk.data.total,1000);
 assert.equal((await pool.query("SELECT count(*)::int AS n FROM legalflow.automation_items WHERE job_id=$1 AND recipient='customer@test.invalid'",[bulk.data.id])).rows[0].n,1000);
 const printOnly=await c(root+"/jobs","POST",{...data,recipients:{c1:""},overrides:{c1:{address:"Main Street"}}});assert.equal(printOnly.status,200);assert.equal((await pool.query("SELECT recipient FROM legalflow.automation_items WHERE job_id=$1",[printOnly.data.id])).rows[0].recipient,null);
 // Distinct customer emails are applied per case in one mixed-company batch.
 const ot=await o(root+"/templates","POST",makeTemplate("Case (@tscne)"));assert.equal(ot.status,200);
 const mixed=await o(root+"/jobs","POST",{templateIds:[ot.data.id],caseIds:["c1","c2"]});assert.equal(mixed.status,200,JSON.stringify(mixed.data));
 assert.deepEqual((await pool.query("SELECT case_id,recipient FROM legalflow.automation_items WHERE job_id=$1 ORDER BY case_id",[mixed.data.id])).rows,[{case_id:"c1",recipient:"customer@test.invalid"},{case_id:"c2",recipient:"other@test.invalid"}]);
 }finally{if(server)await new Promise(r=>server.close(r));await pool.end();await socket.stop();await db.close();}
});
