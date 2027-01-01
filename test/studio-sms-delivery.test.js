import test from "node:test";
import {createHmac} from "node:crypto";
import assert from "node:assert/strict";
import {PGlite} from "@electric-sql/pglite";
import {PGLiteSocketServer} from "@electric-sql/pglite-socket";
import {PDFDocument,PDFName} from "pdf-lib";

test("studio SMS and email delivery, consent, correction, queued reminders and SMS-only operation",async()=>{
 const db=await PGlite.create(),socket=new PGLiteSocketServer({db,host:"127.0.0.1",port:0});await socket.start();
 Object.assign(process.env,{NODE_ENV:"test",DATABASE_URL:"postgresql://test:test@127.0.0.1:"+socket.getServerConn().split(":").at(-1)+"/test",DB_SSL_MODE:"disable",DB_POOL_MAX:"1",SESSION_SECRET:"test-secret-0123456789-abcdefghijklmnopqrstuvwxyz",APP_ENCRYPTION_KEY:"a".repeat(64),APP_ORIGIN:"http://localhost:8080",DROPBOX_REDIRECT_URI:"http://localhost:8080/api/integrations/dropbox/callback",SMTP_ENABLED:"true",SMTP_HOST:"localhost",SMTP_USER:"test",SMTP_PASSWORD:"test",MAIL_FROM:"test@example.com",TWILIO_SMS_ENABLED:"true",TWILIO_ACCOUNT_SID:"AC"+"a".repeat(32),TWILIO_AUTH_TOKEN:"fake-test-token",TWILIO_FROM_NUMBER:"+12125550234",TWILIO_INCOMING_WEBHOOK_URL:"https://platform.relmm.com/api/twilio/sms/incoming",TWILIO_MESSAGING_SERVICE_SID:"MG"+"c".repeat(32),SMS_CONSENT_ENABLED:"true"});
 const {pool}=await import("../src/config/database.js"),{env}=await import("../src/config/env.js"),{migrate}=await import("../scripts/migrate.js"),{createApp}=await import("../src/app.js"),{createUserRecord}=await import("../src/controllers/auth.controller.js"),{smtpTransport}=await import("../src/services/email.service.js"),{processStudioMail}=await import("../src/services/studio-notifications.service.js"),{normalizeUSPhone}=await import("../src/services/studio-sms.service.js");
 const originalFetch=globalThis.fetch,mails=[],texts=[];
 let rejectPhone=null,server;
 smtpTransport().sendMail=async message=>{mails.push(message);return {accepted:[message.to],rejected:[]};};
 globalThis.fetch=async(url,options)=>{
  if(!String(url).startsWith("https://api.twilio.com/"))return originalFetch(url,options);
  assert.equal(String(url),"https://api.twilio.com/2010-04-01/Accounts/AC"+"a".repeat(32)+"/Messages.json");
  assert.equal(options.headers.Authorization,"Basic "+Buffer.from("AC"+"a".repeat(32)+":fake-test-token").toString("base64"));
  const form=new URLSearchParams(options.body);
  assert.equal(form.get("From"),"+12125550234");assert.equal(form.has("MessagingServiceSid"),false);
  const to=form.get("To"),body=form.get("Body");assert.match(to,/^\+1\d{10}$/);assert.match(body,/RELMM:/);assert.match(body,/Reply STOP/);
  texts.push({to,body});
  return to===rejectPhone?new Response(JSON.stringify({code:21610,message:"Opted out"}),{status:400}):new Response(JSON.stringify({sid:"SM"+texts.length.toString(16).padStart(32,"0"),status:"queued"}),{status:201});
 };
 const waitForServer=()=>new Promise(r=>server.once("listening",r));
 try{
  assert.equal(normalizeUSPhone("(212) 555-0123"),"+12125550123");
  assert.equal(normalizeUSPhone("1 212 555 0123"),"+12125550123");
  assert.equal(normalizeUSPhone("+94 77 123 4567"),null);
  assert.equal(normalizeUSPhone("+2125550123"),null);
  assert.equal(normalizeUSPhone("1235550123"),null);
  await migrate();
  const owner=await createUserRecord({name:"Owner Test",email:"owner@test.invalid",username:"owner",password:"Test-password-12345",role:"owner"},{role:"owner"});
  await pool.query("UPDATE legalflow.users SET phone='(212) 555-0123' WHERE id=$1",[owner.id]);
  server=createApp().listen(0,"127.0.0.1");await waitForServer();
  const base="http://127.0.0.1:"+server.address().port+"/api";
  function client(){let cookie="",csrf="";return async(path,method="GET",body,extra={})=>{
   const form=body instanceof FormData;
   const r=await originalFetch(base+path,{method,headers:{Origin:"http://localhost:8080",...(cookie?{Cookie:cookie}:{}),...(csrf?{"X-CSRF-Token":csrf}:{}),...(body&&!form?{"Content-Type":"application/json"}:{}),...extra},body:body?(form?body:JSON.stringify(body)):undefined});
   if(r.headers.get("set-cookie"))cookie=r.headers.get("set-cookie").split(";")[0];
   const data=r.headers.get("content-type")?.includes("json")?await r.json():await r.arrayBuffer();if(data?.csrfToken)csrf=data.csrfToken;
   return {status:r.status,data};
  };}
  const office=client(),guest=client(),root="/document-studio",publicPath="/public/studio-signing";
  await office("/auth/session");assert.equal((await office("/auth/login","POST",{identity:"owner",password:"Test-password-12345"})).status,200);
  const terms=(await office("/moderation/terms")).data;
  assert.equal((await office("/moderation/terms","POST",{version:terms.version,accepted:true})).status,200);
  const options=(await office(root+"/options")).data;
  assert.deepEqual(options.delivery,{email:true,sms:true});assert.equal(options.users.find(u=>u.id===owner.id).phone,"(212) 555-0123");
  const wid=(await office(root+"/workspaces","POST",{name:"SMS testing workspace"})).data.id,wpath=root+"/workspaces/"+wid;
  const pdf=await PDFDocument.create(),page=pdf.addPage([612,792]);page.drawText("Example agreement",{x:40,y:730});
  for(const [i,n] of ["SignatureA","SignatureB"].entries()){const f=pdf.getForm().createTextField(n);f.addToPage(page,{x:40,y:500-i*90,width:220,height:40});f.acroField.dict.set(PDFName.of("FT"),PDFName.of("Sig"));f.acroField.dict.delete(PDFName.of("V"));}
  const bytes=await pdf.save({updateFieldAppearances:false});
  const form=data=>{const f=new FormData();f.append("file",new Blob([bytes],{type:"application/pdf"}),"Test.pdf");f.append("request",JSON.stringify(data));return f;};
  const signers=[{userId:owner.id,email:"override@example.com",phone:"(310) 555-0124",deliveryMethod:"both",smsConsent:true,fields:["SignatureA"]},{name:"External SMS",phone:"415-555-0134",deliveryMethod:"sms",smsConsent:true,fields:["SignatureB"]}];
  const request={workspaceId:wid,title:"SMS test agreement",ordered:true,expirationDays:7,reminderDays:1,expirationWarningDays:2,signers};
  const send=data=>office(root+"/send","POST",form(data));
  assert.equal((await send({...request,signers:[signers[0],{...signers[1],phone:"+94771234567"}]})).status,422);
  assert.equal((await send({...request,signers:[signers[0],{...signers[1],smsConsent:false}]})).status,422);
  assert.equal((await send({...request,signers:[signers[0],{...signers[1],phone:"3105550124"}]})).status,422);
  assert.equal(texts.length,0);assert.equal(mails.length,0);
  // Admin attestation is insufficient. Verify the actual public route and signed
  // webhook record consent before any invite can reach Twilio.
  assert.equal((await send(request)).status,422);
  let inboundId=0;
  async function keyword(phone,word){
   const values={AccountSid:env.TWILIO_ACCOUNT_SID,MessageSid:"SM"+(++inboundId).toString(16).padStart(32,"0"),From:phone,To:env.TWILIO_FROM_NUMBER,Body:word,OptOutType:word,MessagingServiceSid:env.TWILIO_MESSAGING_SERVICE_SID};
   const signature=createHmac("sha1",env.TWILIO_AUTH_TOKEN).update(env.TWILIO_INCOMING_WEBHOOK_URL+Object.keys(values).sort().map(k=>k+values[k]).join("")).digest("base64");
   const response=await originalFetch(base+"/twilio/sms/incoming",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded","X-Twilio-Signature":signature},body:new URLSearchParams(values)});
   assert.equal(response.status,200);
  }
  for(const phone of ["+13105550124","+14155550134","+14155550135"]){
   const response=await originalFetch(base+"/public/sms-consent",{method:"POST",headers:{Origin:"https://relmm.com","Content-Type":"application/json"},body:JSON.stringify({phone,consent:true,version:"relmm-signing-v1"})});
   assert.equal(response.status,200);
   await keyword(phone,"START");
  }
  env.TWILIO_SMS_ENABLED=false;assert.equal((await send(request)).status,503);env.TWILIO_SMS_ENABLED=true;
  const result=await send(request);assert.equal(result.status,201,JSON.stringify(result.data));assert.equal(result.data.sent,2);
  const eid=result.data.id,epath=root+"/envelopes/"+eid;
  assert.equal(mails.length,1);assert.equal(mails[0].to,"override@example.com");
  assert.equal(texts.length,2);
  const summary=(await office(wpath)).data.envelopes.find(e=>e.id===eid);
  assert.equal(summary.signers[0].userId,owner.id);assert.equal(summary.signers[0].emailDelivery,"sent");assert.equal(summary.signers[0].smsDelivery,"sent");assert.equal(summary.signers[1].email,"");assert.equal(summary.signers[1].smsDelivery,"sent");
  const account=(await pool.query("SELECT email,phone FROM legalflow.users WHERE id=$1",[owner.id])).rows[0];assert.equal(account.email,"owner@test.invalid");assert.equal(account.phone,"(212) 555-0123");
  const smsToken=to=>new URL(texts.findLast(t=>t.to===to&&t.body.includes("http")).body.match(/http[^\s]+/)[0]).hash.slice(1);
  const header=to=>({"X-Signing-Token":smsToken(to)});
  const first=header("+13105550124"),second=header("+14155550134");
  assert.equal(first["X-Signing-Token"],new URL(mails[0].text.match(/http[^\s]+/)[0]).hash.slice(1));
  assert.equal((await guest(publicPath,"GET",undefined,second)).data.status,"waiting");
  // Automatic reminders and warnings dispatch independently to both selected channels.
  await pool.query("UPDATE legalflow.studio_signers SET next_reminder_at=now()-interval '1 minute' WHERE id=$1",[summary.signers[0].id]);
  await pool.query("UPDATE legalflow.studio_envelopes SET expires_at=now()+interval '1 day' WHERE id=$1",[eid]);
  await processStudioMail();
  assert.ok(texts.some(t=>t.to==="+13105550124"&&t.body.includes("Reminder:")));
  assert.ok(mails.some(m=>m.to==="override@example.com"&&m.subject.startsWith("Reminder:")));
  assert.ok(texts.some(t=>t.to==="+14155550134"&&t.body.includes("deadline")));
  const oldSecond=second;
  const corrected=await office(epath+"/signers/"+summary.signers[1].id,"PATCH",{name:"Corrected SMS",phone:"4155550135",deliveryMethod:"sms",smsConsent:true});
  assert.equal(corrected.status,200,JSON.stringify(corrected.data));
  assert.equal((await guest(publicPath,"GET",undefined,oldSecond)).status,404);
  await processStudioMail();
  assert.ok(texts.some(t=>t.to==="+14155550135"));
  const signature={name:"Signed Test",consent:true,typedSignature:"Signed Test",values:{}};
  assert.equal((await guest(publicPath+"/complete","POST",signature,first)).status,200);
  await processStudioMail();
  assert.ok(texts.some(t=>t.to==="+14155550135"&&t.body.includes("your turn")));
  assert.equal((await guest(publicPath+"/complete","POST",signature,header("+14155550135"))).status,200);
  await processStudioMail();
  assert.ok(texts.some(t=>t.to==="+14155550135"&&t.body.includes("signed agreement is ready")));
  assert.ok(mails.some(m=>m.to==="override@example.com"&&m.subject.startsWith("Completed:")));
  assert.equal((await guest(publicPath+"/certificate","GET",undefined,header("+14155550135"))).status,200);
  // A partial both-channel failure must not report all recipients delivered.
  rejectPhone="+13105550124";
  const partial=await send({...request,ordered:false});assert.equal(partial.status,201,JSON.stringify(partial.data));assert.equal(partial.data.failed,1);
  const pd=(await office(wpath)).data.envelopes.find(e=>e.id===partial.data.id);
  assert.equal(pd.signers[0].emailDelivery,"sent");assert.equal(pd.signers[0].smsDelivery,"failed");
  rejectPhone=null;
  assert.equal((await office(root+"/envelopes/"+partial.data.id+"/signers/"+pd.signers[0].id+"/remind","POST")).data.sent,true);
  // Scheduled SMS-only sends and reminders must work when SMTP is disabled.
  env.SMTP_ENABLED=false;
  const smsRequest={...request,ordered:false,scheduledAt:new Date(Date.now()+3600000).toISOString(),signers:[{...signers[0],email:"",deliveryMethod:"sms"},{...signers[1]}]};
  const scheduled=await send(smsRequest);assert.equal(scheduled.status,201,JSON.stringify(scheduled.data));assert.equal(scheduled.data.scheduled,true);
  const before=texts.length;
  await pool.query("UPDATE legalflow.studio_envelopes SET scheduled_at=now()-interval '1 minute',expires_at=now()+interval '5 days' WHERE id=$1",[scheduled.data.id]);
  await processStudioMail();assert.ok(texts.length>=before+2);
  assert.equal((await pool.query("SELECT count(*)::int n FROM legalflow.studio_mail_jobs WHERE envelope_id=$1 AND channel='sms' AND kind='invitation' AND state='sent'",[scheduled.data.id])).rows[0].n,2);
  await pool.query("UPDATE legalflow.studio_signers SET next_reminder_at=now()-interval '1 minute' WHERE envelope_id=$1",[scheduled.data.id]);
  await processStudioMail();
  assert.equal((await pool.query("SELECT count(*)::int n FROM legalflow.studio_mail_jobs WHERE envelope_id=$1 AND channel='sms' AND kind='reminder' AND state='sent'",[scheduled.data.id])).rows[0].n,2);
  env.SMTP_ENABLED=true;
  await keyword("+13105550124","STOP");
  const stoppedCount=texts.length;
  const blocked=await office(root+"/envelopes/"+partial.data.id+"/signers/"+pd.signers[0].id+"/remind","POST");
  assert.equal(blocked.data.sent,false);
  assert.equal(texts.length,stoppedCount);
 }finally{globalThis.fetch=originalFetch;await new Promise(r=>server?server.close(r):r());await pool.end();await socket.stop();await db.close();}
});
