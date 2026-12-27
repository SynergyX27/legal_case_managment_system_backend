import test from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { PDFDocument,PDFName } from "pdf-lib";
import { png } from "./fixtures/signing-png.js";
import { digest } from "../src/services/signing-pdf.service.js";

test("studio permissions, optional links, persistent files, all-recipient delivery and strict order",async()=>{
 const db=await PGlite.create(),socket=new PGLiteSocketServer({db,host:"127.0.0.1",port:0});await socket.start();
 Object.assign(process.env,{NODE_ENV:"test",DATABASE_URL:"postgresql://test:test@127.0.0.1:"+socket.getServerConn().split(":").at(-1)+"/test",DB_SSL_MODE:"disable",DB_POOL_MAX:"1",SESSION_SECRET:"test-secret-0123456789-abcdefghijklmnopqrstuvwxyz",APP_ENCRYPTION_KEY:"a".repeat(64),APP_ORIGIN:"http://localhost:8080",DROPBOX_REDIRECT_URI:"http://localhost:8080/api/integrations/dropbox/callback",SMTP_ENABLED:"true",SMTP_HOST:"localhost",SMTP_USER:"test",SMTP_PASSWORD:"test",MAIL_FROM:"test@example.com"});
 const {pool}=await import("../src/config/database.js"),{migrate}=await import("../scripts/migrate.js"),{createApp}=await import("../src/app.js"),{createUserRecord}=await import("../src/controllers/auth.controller.js"),{smtpTransport}=await import("../src/services/email.service.js");
 const mails=[];let server;let rejectEmail=null;
 smtpTransport().sendMail=async message=>{mails.push(message);return message.to===rejectEmail?{accepted:[],rejected:[message.to]}:{accepted:[message.to],rejected:[]};};
 try{
  await migrate();
  const create=(username,role)=>createUserRecord({name:username,email:username+"@test.invalid",username,password:"Test-password-12345",role},{role:"owner"});
  const owner=await create("owner","owner"),manager=await create("manager","manager"),customer=await create("customer","customer");
  server=createApp().listen(0,"127.0.0.1");await new Promise(r=>server.once("listening",r));
  const base="http://127.0.0.1:"+server.address().port+"/api",origin="http://localhost:8080";
  function client(){
   let cookie="",csrf="";
   return async(path,method="GET",body,extra={})=>{
    const form=body instanceof FormData;
    const r=await fetch(base+path,{method,headers:{Origin:origin,...(cookie?{Cookie:cookie}:{}),...(csrf?{"X-CSRF-Token":csrf}:{}),...(body&&!form?{"Content-Type":"application/json"}:{}),...extra},body:body?(form?body:JSON.stringify(body)):undefined});
    if(r.headers.get("set-cookie"))cookie=r.headers.get("set-cookie").split(";")[0];
    const data=r.headers.get("content-type")?.includes("json")?await r.json():await r.arrayBuffer();
    if(data?.csrfToken)csrf=data.csrfToken;
    return {status:r.status,data};
   };
  }
  const office=client(),employee=client(),external=client(),guest=client();
  for(const [c,identity] of [[office,"owner"],[employee,"manager"],[external,"customer"]]){
   await c("/auth/session");assert.equal((await c("/auth/login","POST",{identity,password:"Test-password-12345"})).status,200);
  }
  const root="/document-studio";
  assert.equal((await employee(root+"/workspaces")).status,403);
  assert.equal((await external(root+"/workspaces")).status,403);
  const opts=await office(root+"/options");assert.equal(opts.status,200);assert.ok(opts.data.users.some(u=>u.id===owner.id&&u.role==="owner"));
  assert.equal((await office(root+"/workspaces","POST",{name:"Invalid",caseId:"missing"})).status,422);
  const empty=await office(root+"/workspaces","POST",{name:"No links"});assert.equal(empty.status,201);
  await pool.query("INSERT INTO legalflow.cases(id,number,client_id,staff_id,manager_id,data) VALUES('studio-case','STUDIO-001',$1,$3,$2,'{}')",[customer.client_id,manager.id,owner.id]);
  const linked=await office(root+"/workspaces","POST",{name:"Agreement",caseId:"studio-case"});
  assert.equal(linked.status,201,JSON.stringify(linked.data));const wid=linked.data.id;
  // Grant the explicit permission through the same persisted role/user data used by the permission screen.
  const role=(await pool.query("SELECT permissions,updated_at FROM legalflow.role_permissions WHERE role='manager'")).rows[0];
  const grant=await office("/permissions/manager","PUT",{permissions:{...role.permissions,"document_studio.manage":true},updatedAt:role.updated_at.toISOString()});assert.equal(grant.status,200,JSON.stringify(grant.data));
  assert.equal((await employee(root+"/workspaces")).status,200);
  const list=await employee(root+"/workspaces");assert.equal(list.data.workspaces.length,2);assert.equal(list.data.workspaces.find(w=>w.id===wid).clientId,customer.client_id);assert.equal(list.data.workspaces.find(w=>w.id===wid).caseNumber,"STUDIO-001");
  const doc=await PDFDocument.create();
  for(let i=0;i<11;i++)doc.addPage([612,792]).drawText("Agreement page "+(i+1),{x:50,y:700,size:20});
  const page=doc.getPages()[10];
  for(const [i,n] of ["OwnerSignature","ClientSignature"].entries()){
   const field=doc.getForm().createTextField(n);field.addToPage(page,{x:50,y:100+i*90,width:190,height:48});field.acroField.dict.set(PDFName.of("FT"),PDFName.of("Sig"));field.acroField.dict.delete(PDFName.of("V"));
  }
  const bytes=new Uint8Array(await doc.save({updateFieldAppearances:false}));
  const fileForm=()=>{const f=new FormData();f.append("file",new Blob([bytes],{type:"application/pdf"}),"Agreement.pdf");return f;};
  const file=await employee(root+"/workspaces/"+wid+"/files","POST",fileForm());assert.equal(file.status,201);
  assert.equal((await employee(root+"/workspaces/"+wid+"/files/"+file.data.id)).status,200);
  const baseData={workspaceId:wid,title:"Agreement",ordered:true,signers:[{userId:owner.id,fields:["OwnerSignature"]},{email:"guest@example.com",fields:["ClientSignature"]}]};
  const form=(data)=>{const f=fileForm();f.append("request",JSON.stringify(data));return f;};
  assert.equal((await employee(root+"/send","POST",form({...baseData,signers:[{userId:owner.id,fields:["OwnerSignature"]}]}))).status,422);
  const req=await employee(root+"/send","POST",form(baseData));assert.equal(req.status,201,JSON.stringify(req.data));assert.equal(req.data.sent,2);assert.equal(mails.length,2);
  const tokenFor=address=>new URL(mails.find(m=>m.to===address).text.match(/http[^\s]+/)[0]).hash.slice(1);
  const first={"X-Signing-Token":tokenFor("owner@test.invalid")}, second={"X-Signing-Token":tokenFor("guest@example.com")};
  const route="/public/studio-signing",payload={name:"Signer Name",consent:true,signature:"data:image/png;base64,"+png().toString("base64")};
  const firstView=await guest(route,"GET",undefined,first),secondView=await guest(route,"GET",undefined,second);
  assert.equal(firstView.data.fields[0].name,"OwnerSignature");assert.equal(firstView.data.canSign,true);
  assert.equal(secondView.data.status,"waiting");assert.equal(secondView.data.canSign,false);assert.equal(secondView.data.fields[0].name,"ClientSignature");
  assert.equal((await guest(route+"/complete","POST",payload,second)).status,409);
  const inbox=await office("/signing/inbox-v2");assert.equal(inbox.data.requests.length,1);
  const signerId=inbox.data.requests[0].id;
  assert.equal((await external("/signing/inbox-v2/"+signerId)).status,404);
  assert.equal((await office("/signing/inbox-v2/"+signerId+"/complete","POST",payload)).status,200);
  assert.equal((await guest(route+"/complete","POST",payload,first)).status,409);
  // Simulate the exact previous-release pending state after the first signer.
  const legacy=await PDFDocument.load(bytes), oldField=legacy.getForm().getField("OwnerSignature");
  const oldImage=await legacy.embedPng(png());
  legacy.getPages()[10].drawImage(oldImage,{x:50,y:100,width:96,height:48});
  legacy.getForm().removeField(oldField);
  const old=Buffer.from(await legacy.save({updateFieldAppearances:false}));
  const before=(await PDFDocument.load(old)).getPages()[10];
  assert.ok(before.node.Annots().asArray().some(ref=>!before.doc.context.lookup(ref)));
  await pool.query("UPDATE legalflow.studio_envelopes SET working_pdf=$2 WHERE id=$1",[req.data.id,old]);
  await pool.query("UPDATE legalflow.studio_signers SET signed_hash=$2 WHERE id=$1",[signerId,digest(old)]);
  const next=await guest(route,"GET",undefined,second);assert.equal(next.data.canSign,true);assert.equal(next.data.pageCount,11);
  const partial=await guest(route+"/pdf","GET",undefined,second);assert.equal(partial.status,200);
  const preview=await PDFDocument.load(partial.data);
  assert.deepEqual(preview.getForm().getFields().map(f=>f.getName()),["ClientSignature"]);
  assert.ok(preview.getPages()[10].node.Annots().asArray().every(ref=>preview.context.lookup(ref)));
  const stored=(await pool.query("SELECT working_pdf FROM legalflow.studio_envelopes WHERE id=$1",[req.data.id])).rows[0].working_pdf;
  assert.equal(digest(stored),digest(old),"preview does not rewrite the signed artifact");
  assert.equal((await guest(route+"/complete","POST",payload,second)).status,200);
  const result=await employee(root+"/envelopes/"+req.data.id+"/pdf");assert.equal(result.status,200);
  const final=await PDFDocument.load(result.data);assert.equal(final.getForm().getFields().length,0);assert.equal(final.getPageCount(),11);
  assert.equal((await pool.query("SELECT signed_hash FROM legalflow.studio_signers WHERE id=$1",[signerId])).rows[0].signed_hash,digest(old),"first signature audit hash remains intact");
  const detail=await office(root+"/workspaces/"+wid);
  assert.equal(detail.data.envelopes[0].status,"completed");assert.equal(detail.data.envelopes[0].signers.every(s=>s.signedAt&&s.consentAt&&s.signedHash),true);
  assert.equal(detail.data.files.length,2);
  // Parallel signing request with a rejected SMTP recipient is retained and can be retried, then declined.
  rejectEmail="guest@example.com";const parallel=await employee(root+"/send","POST",form({...baseData,ordered:false}));assert.equal(parallel.status,201);assert.equal(parallel.data.failed,1);
  const detail2=await office(root+"/workspaces/"+wid),envelope=detail2.data.envelopes.find(e=>e.id===parallel.data.id);
  const failed=envelope.signers.find(s=>s.email===rejectEmail);assert.equal(failed.delivery,"failed");rejectEmail=null;
  const retry=await employee(root+"/envelopes/"+parallel.data.id+"/signers/"+failed.id+"/remind","POST");assert.equal(retry.data.sent,true);
  const latest=new URL(mails.at(-1).text.match(/http[^\s]+/)[0]).hash.slice(1);
  const h={"X-Signing-Token":latest};
  assert.equal((await guest(route,"GET",undefined,h)).data.canSign,true);
  assert.equal((await guest(route+"/decline","POST",{},h)).status,200);
  assert.equal((await guest(route+"/complete","POST",payload,h)).status,409);
  // Extended workflow: template roles, custom emails/deadline, automatic reminders,
  // next signer notification, completion email, audit history and certificate.
  const {processStudioMail}=await import("../src/services/studio-notifications.service.js");
  await processStudioMail(); // drain old test's completion notices
  const advancedDoc=await PDFDocument.load(bytes),advancedPage=advancedDoc.getPages()[10];
  for(const [i,kind] of ["name","date","initials"].entries()){
    const f=advancedDoc.getForm().createTextField("Client_"+kind);
    f.addToPage(advancedPage,{x:50,y:320+i*38,width:180,height:25});
    f.acroField.dict.set(PDFName.of("RelmmSigningKind"),PDFName.of(kind));
  }
  const advancedBytes=await advancedDoc.save({updateFieldAppearances:false});
  const advancedForm=(data,file=advancedBytes)=>{const f=new FormData();f.append("file",new Blob([file],{type:"application/pdf"}),"Advanced.pdf");f.append("request",JSON.stringify(data));return f;};
  const advancedSettings={ordered:true,expirationDays:14,reminderDays:1,notifyNext:true,notifyComplete:true,emailSubject:"Custom agreement subject",emailMessage:"Please review all pages."};
  const roles=[{name:"Company",fields:["OwnerSignature"]},{name:"Client",fields:["ClientSignature","Client_name","Client_date","Client_initials"]}];
  const saved=await office(root+"/templates","POST",advancedForm({...advancedSettings,name:"Reusable agreement",title:"Advanced agreement",roles}));
  assert.equal(saved.status,201,JSON.stringify(saved.data));
  assert.equal((await external(root+"/templates")).status,403);
  const templates=await employee(root+"/templates");assert.equal(templates.status,200);assert.equal(templates.data.templates[0].name,"Reusable agreement");
  const tmpl=await employee(root+"/templates/"+saved.data.id);assert.equal(tmpl.status,200);assert.deepEqual(tmpl.data.roles,roles);
  assert.equal(tmpl.data.fields.find(f=>f.name==="Client_date").kind,"date");
  const templatePdf=await employee(root+"/templates/"+saved.data.id+"/pdf");assert.equal(templatePdf.status,200);assert.equal(digest(Buffer.from(templatePdf.data)),digest(advancedBytes));
  const advanced=await employee(root+"/send","POST",advancedForm({...tmpl.data.settings,title:tmpl.data.title,workspaceId:wid,signers:[{email:"alpha@example.com",fields:roles[0].fields},{email:"beta@example.com",fields:roles[1].fields}]},templatePdf.data));
  assert.equal(advanced.status,201,JSON.stringify(advanced.data));
  const aHeader={"X-Signing-Token":tokenFor("alpha@example.com")},bHeader={"X-Signing-Token":tokenFor("beta@example.com")};
  const aView=await guest(route,"GET",undefined,aHeader);
  assert.equal(aView.status,200);assert.ok(new Date(aView.data.expiresAt)-Date.now()>13.9*86400000);
  assert.equal(mails.find(m=>m.to==="alpha@example.com").subject,"Custom agreement subject");
  assert.ok(mails.find(m=>m.to==="beta@example.com").text.includes("Please review all pages."));
  assert.equal((await guest(route+"/certificate","GET",undefined,bHeader)).status,403);
  await pool.query("UPDATE legalflow.studio_signers SET next_reminder_at=now()-interval '1 minute' WHERE envelope_id=$1 AND position=1",[advanced.data.id]);
  const beforeReminders=mails.length;await processStudioMail();
  assert.equal(mails.length,beforeReminders+1);assert.equal(mails.at(-1).to,"alpha@example.com");assert.match(mails.at(-1).subject,/Reminder/);
  const reminderHeader={"X-Signing-Token":new URL(mails.at(-1).text.match(/http[^\s]+/)[0]).hash.slice(1)};
  assert.equal((await guest(route,"GET",undefined,reminderHeader)).status,200);
  assert.equal((await guest(route+"/complete","POST",{...payload,name:"Alpha Signer"},aHeader)).status,200,"original invitation survives reminder");
  const beforeReady=mails.length;rejectEmail="beta@example.com";await processStudioMail();assert.equal(mails.length,beforeReady+1);assert.equal(mails.at(-1).to,"beta@example.com");assert.match(mails.at(-1).subject,/Your turn/);
  const pendingJob=(await pool.query("SELECT state,attempts FROM legalflow.studio_mail_jobs WHERE envelope_id=$1 AND kind='ready'",[advanced.data.id])).rows[0];assert.equal(pendingJob.state,"pending");assert.equal(pendingJob.attempts,1);
  rejectEmail=null;await pool.query("UPDATE legalflow.studio_mail_jobs SET next_at=now()-interval '1 minute' WHERE envelope_id=$1 AND kind='ready'",[advanced.data.id]);await processStudioMail();
  assert.equal(mails.length,beforeReady+2);assert.equal((await pool.query("SELECT state FROM legalflow.studio_mail_jobs WHERE envelope_id=$1 AND kind='ready'",[advanced.data.id])).rows[0].state,"sent");
  const bView=await guest(route,"GET",undefined,bHeader);assert.equal(bView.status,200);
  assert.deepEqual(new Set(bView.data.fields.map(f=>f.kind)),new Set(["signature","name","date","initials"]));
  assert.equal((await guest(route+"/complete","POST",payload,bHeader)).status,422,"initials required");
  assert.equal((await guest(route+"/complete","POST",{...payload,name:"Beta Signer",initials:"BS"},bHeader)).status,200);
  const beforeComplete=mails.length;await processStudioMail();assert.equal(mails.length,beforeComplete+2);assert.ok(mails.slice(-2).every(m=>m.subject.startsWith("Completed: ")));
  const beforeRepeat=mails.length;await processStudioMail();assert.equal(mails.length,beforeRepeat,"jobs are not sent twice in normal worker operation");
  const certificate=await guest(route+"/certificate","GET",undefined,bHeader);assert.equal(certificate.status,200);
  const certDoc=await PDFDocument.load(certificate.data);assert.ok(certDoc.getPageCount()>=1&&certDoc.getPageCount()<20);
  const officeCert=await office(root+"/envelopes/"+advanced.data.id+"/certificate");assert.equal(officeCert.status,200);
  assert.equal((await external(root+"/envelopes/"+advanced.data.id+"/certificate")).status,403);
  const advancedFinal=await guest(route+"/pdf","GET",undefined,bHeader);assert.equal(advancedFinal.status,200);
  const advancedFinalDoc=await PDFDocument.load(advancedFinal.data);assert.equal(advancedFinalDoc.getPageCount(),11);assert.equal(advancedFinalDoc.getForm().getFields().length,0);
  const finalDetail=await office(root+"/workspaces/"+wid);
  const adv=finalDetail.data.envelopes.find(e=>e.id===advanced.data.id);
  assert.equal(adv.completedHash,digest(Buffer.from(advancedFinal.data)));
  assert.equal(adv.signers[1].initials,"BS");assert.ok(adv.events.some(e=>e.kind==="ready_sent")&&adv.events.some(e=>e.kind==="reminder_sent")&&adv.events.filter(e=>e.kind==="completed_sent").length===2);
  assert.equal((await office(root+"/templates/"+saved.data.id,"DELETE")).status,200);
  assert.equal((await office(root+"/templates/"+saved.data.id)).status,404);
  assert.equal((await guest(route+"/pdf","GET",undefined,bHeader)).status,200,"deleting template does not modify completed document");
  const updatedRole=(await pool.query("SELECT permissions,updated_at FROM legalflow.role_permissions WHERE role='manager'")).rows[0];
  const revoke=await office("/permissions/manager","PUT",{permissions:{...updatedRole.permissions,"document_studio.manage":false},updatedAt:updatedRole.updated_at.toISOString()});assert.equal(revoke.status,200);
  assert.equal((await employee(root+"/workspaces/"+wid)).status,403);
 }finally{
  if(server)await new Promise(r=>server.close(r));await pool.end();await socket.stop();await db.close();
 }
});
