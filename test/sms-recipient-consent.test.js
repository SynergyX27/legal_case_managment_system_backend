import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {PGlite} from "@electric-sql/pglite";
import {normalizeConsentPhone,smsConsentConfig,hasConfirmedSmsConsent,recordWebConsent,consentInboundEvent,recordIncomingConsent} from "../src/services/sms-consent.service.js";
const settings={SMS_CONSENT_ENABLED:"true",TWILIO_FROM_NUMBER:"+12125550234",TWILIO_MESSAGING_SERVICE_SID:"MG"+"a".repeat(32),APP_ENCRYPTION_KEY:"a".repeat(64),TWILIO_ACCOUNT_SID:"AC"+"a".repeat(32),TWILIO_AUTH_TOKEN:"test-only",TWILIO_INCOMING_WEBHOOK_URL:"https://platform.relmm.com/api/twilio/sms/incoming"};
const config=smsConsentConfig(settings);
const single=smsConsentConfig({...settings,SMS_CONSENT_MODE:"single"});
const phone="+13105550123";
const inbound=(body,opt,n,extra={})=>new URLSearchParams({From:phone,To:config.number,Body:body,OptOutType:opt,MessageSid:"SM"+String(n).padStart(32,"0"),MessagingServiceSid:config.service,...extra});
test("configuration and number normalization reject example sender and non-US formats",()=>{
 assert.equal(config.enabled,true);
 assert.equal(smsConsentConfig({...settings,SMS_CONSENT_ENABLED:undefined}).enabled,true);
 assert.equal(smsConsentConfig({...settings,TWILIO_FROM_NUMBER:"+12025550142"}).enabled,false);
 assert.equal(smsConsentConfig({...settings,SMS_CONSENT_ENABLED:"false"}).enabled,false);
 assert.equal(normalizeConsentPhone("(310) 555-0123"),phone);
 assert.equal(normalizeConsentPhone("+44 1234567890"),null);
});
test("recipient must complete form and START; STOP revokes; replay, expiration and wrong sender fail closed",async()=>{
 const db=new PGlite();
 try{
  await db.exec("CREATE SCHEMA legalflow;");
  await db.exec(await readFile(new URL("../migrations/060_sms_recipient_consent.sql",import.meta.url),"utf8"));
  const tx=f=>db.transaction(f);
  const event=(body,opt,n,extra)=>consentInboundEvent(inbound(body,opt,n,extra),config);
  const active=()=>hasConfirmedSmsConsent(db,phone,config);
  assert.equal(await active(),false);
  await tx(t=>recordIncomingConsent(t,event("START","START",1))); // no form
  assert.equal(await active(),false);
  await tx(t=>recordWebConsent(t,phone,config));
  assert.equal(await active(),false);
  assert.equal(event("START","START",2,{To:"+14155550234"}),null);
  assert.equal(event("START","",2),null);
  await tx(t=>recordIncomingConsent(t,event("START","START",1))); // replay cannot activate
  assert.equal(await active(),false);
  await tx(t=>recordIncomingConsent(t,event("START","START",2)));
  assert.equal(await active(),true);
  await tx(t=>recordWebConsent(t,phone,config)); // does not revoke
  assert.equal(await active(),true);
  await tx(t=>recordIncomingConsent(t,event("STOP","STOP",3)));
  assert.equal(await active(),false);
  await tx(t=>recordIncomingConsent(t,event("START","START",4)));
  assert.equal(await active(),false);
  await tx(t=>recordWebConsent(t,phone,config));
  await db.query("UPDATE legalflow.sms_recipient_consent SET pending_until=now()-interval '1 second'");
  await tx(t=>recordIncomingConsent(t,event("START","START",5)));
  assert.equal(await active(),false);
  await tx(t=>recordWebConsent(t,phone,config));
  await tx(t=>recordIncomingConsent(t,event("START","START",6)));
  assert.equal(await active(),true);
  await tx(t=>recordIncomingConsent(t,event("STOP","STOP",3))); // duplicate old stop
  assert.equal(await active(),true);
  await tx(t=>recordIncomingConsent(t,event("STOP","",7)));
  assert.equal(await active(),false);
  assert.equal(await hasConfirmedSmsConsent(db,phone,{...config,enabled:false}),false);
  assert.equal(consentInboundEvent(inbound("STOP","STOP",8),{...config,enabled:false}).kind,"stop");
  assert.equal(consentInboundEvent(inbound("START","START",9),{...config,enabled:false}),null);
  const rows=(await db.query("SELECT * FROM legalflow.sms_recipient_consent")).rows;
  assert.equal(rows.length,1);assert.ok(!JSON.stringify(rows).includes(phone));
 }finally{await db.close();}
});
test("public form CORS, explicit consent, and sender gateway fail-closed",async()=>{
 Object.assign(process.env,settings,{
 NODE_ENV:"test",DATABASE_URL:"postgresql://test:test@127.0.0.1:1/test",DB_SSL_MODE:"disable",
 SESSION_SECRET:"test-only-session-secret-0123456789",APP_ORIGIN:"http://localhost:8080",DROPBOX_REDIRECT_URI:"http://localhost:8080/api/integrations/dropbox/callback",TWILIO_SMS_ENABLED:"true",SMTP_ENABLED:"false",IMAP_ENABLED:"false"
 });
 const {createSmsConsentRouter}=await import("../src/routes/sms-consent.routes.js");
 const {pool}=await import("../src/config/database.js");
 const {sendStudioSms}=await import("../src/services/studio-sms.service.js");
 const express=(await import("express")).default;
 const {once}=await import("node:events");
 const db=new PGlite();
 await db.exec("CREATE SCHEMA legalflow;");
 await db.exec(await readFile(new URL("../migrations/060_sms_recipient_consent.sql",import.meta.url),"utf8"));
 const app=express();
 let routeConfig=config;
 app.use("/api/public/sms-consent",createSmsConsentRouter({config:()=>routeConfig,runTransaction:f=>db.transaction(f)}));
 const server=app.listen(0,"127.0.0.1");await once(server,"listening");
 const url="http://127.0.0.1:"+server.address().port+"/api/public/sms-consent";
 const send=(body,origin="https://relmm.com")=>fetch(url,{method:"POST",headers:{Origin:origin,"Content-Type":"application/json"},body:JSON.stringify(body)});
 let calls=0;const query=pool.query;pool.query=(...args)=>db.query(...args);
 const mockFetch=async(url,options)=>{calls++; const form=new URLSearchParams(options.body); assert.equal(form.get("From"),config.number); assert.equal(form.has("MessagingServiceSid"),false); assert.equal(options.headers.Authorization,"Basic "+Buffer.from(settings.TWILIO_ACCOUNT_SID+":"+settings.TWILIO_AUTH_TOKEN).toString("base64"));return {ok:true,json:async()=>({sid:"SM"+"a".repeat(32),status:"accepted"})};};
 try{
  const valid={phone,consent:true,version:"relmm-signing-v1"};
  const preflight=await fetch(url,{method:"OPTIONS",headers:{Origin:"https://relmm.com","Access-Control-Request-Method":"POST","Access-Control-Request-Headers":"content-type"}});
  assert.equal(preflight.status,204);
  assert.equal(preflight.headers.get("access-control-allow-origin"),"https://relmm.com");
  assert.equal((await send(valid,"https://evil.invalid")).status,403);
  assert.equal((await send({...valid,consent:false})).status,422);
  assert.equal((await send({...valid,version:"unknown"})).status,422);
  const response=await send(valid);
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{ok:true,next:"text-start",senderNumber:config.number});
  await assert.rejects(sendStudioSms(phone,"test",{fetcher:mockFetch}),/consent/);
  assert.equal(calls,0);
  await db.transaction(t=>recordIncomingConsent(t,consentInboundEvent(inbound("START","START",100),config)));
  assert.equal((await sendStudioSms(phone,"test",{fetcher:mockFetch})).status,"accepted");
  assert.equal(calls,1);
  await db.transaction(t=>recordIncomingConsent(t,consentInboundEvent(inbound("STOP","STOP",101),config)));
  await assert.rejects(sendStudioSms(phone,"test",{fetcher:mockFetch}),/consent/);
  assert.equal(calls,1);
  // Revised method requires explicit activation and a fresh v2 checkbox.
  const newPhone="+14155550123", singleForm={phone:newPhone,consent:true,version:"relmm-signing-v2"};
  assert.equal((await send(singleForm)).status,422);
  routeConfig=single;
  const enrolled=await send(singleForm);
  assert.equal(enrolled.status,200);
  assert.deepEqual(await enrolled.json(),{ok:true,next:"web-consent-recorded",senderNumber:config.number});
  assert.equal(await hasConfirmedSmsConsent(db,newPhone,single),true);
  assert.equal(await hasConfirmedSmsConsent(db,newPhone,config),false);
  assert.equal((await sendStudioSms(newPhone,"test",{fetcher:mockFetch,consentConfig:single})).status,"accepted");
  assert.equal(calls,2);
  const stop=consentInboundEvent(inbound("STOP","STOP",102,{From:newPhone}),single);
  await db.transaction(t=>recordIncomingConsent(t,stop));
  assert.equal(await hasConfirmedSmsConsent(db,newPhone,single),false);
  assert.equal((await send(singleForm)).status,200);
  assert.equal(await hasConfirmedSmsConsent(db,newPhone,single),false);
  await assert.rejects(sendStudioSms(newPhone,"test",{fetcher:mockFetch,consentConfig:single}),/consent/);
  assert.equal(calls,2);
  await db.transaction(t=>recordIncomingConsent(t,consentInboundEvent(inbound("START","START",103,{From:newPhone}),single)));
  assert.equal(await hasConfirmedSmsConsent(db,newPhone,single),true);
 }finally{pool.query=query;await pool.end();await new Promise(r=>server.close(r));await db.close();}
});
