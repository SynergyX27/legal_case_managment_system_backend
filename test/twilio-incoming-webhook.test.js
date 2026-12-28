import test from "node:test";
import assert from "node:assert/strict";
import {createHmac} from "node:crypto";
import {once} from "node:events";
import {verifyTwilioFormSignature,TWILIO_INCOMING_SMS_PATH} from "../src/services/twilio-incoming-webhook.service.js";

const account = "AC" + "a".repeat(32);
const token = "test-only-not-a-real-twilio-auth-token";
const url = "https://platform.relmm.com" + TWILIO_INCOMING_SMS_PATH;
const base = {
  AccountSid: account,
  MessageSid: "SM" + "b".repeat(32),
  From: "+12125550123",
  To: "+13105550124",
  Body: "Hello & thank you + ☀️",
  NumMedia: "0",
  FutureTwilioParameter: "new value",
};
const payload=(record)=>new URLSearchParams(record);
const signature=(record, signedUrl=url)=>createHmac("sha1", token)
  .update(signedUrl+Object.keys(record).sort().map(key=>key+record[key]).join(""))
  .digest("base64");

test("standard Twilio form signature verifies all fields and rejects duplicates and tampering",()=>{
  assert.equal(verifyTwilioFormSignature(token,url,payload(base),signature(base)),true);
  const reversed=new URLSearchParams(Object.entries(base).reverse());
  assert.equal(verifyTwilioFormSignature(token,url,reversed,signature(base)),true);
  assert.equal(verifyTwilioFormSignature(token,url,payload({...base,Body:"changed"}),signature(base)),false);
  assert.equal(verifyTwilioFormSignature(token,url,payload(base),signature(base,url+"/")),false);
  assert.equal(verifyTwilioFormSignature(token,url,payload(base),"not-a-signature"),false);
  assert.equal(verifyTwilioFormSignature(token,url,payload(base),undefined),false);
  const duplicate=payload(base);duplicate.append("Body","STOP");
  assert.equal(verifyTwilioFormSignature(token,url,duplicate,signature(base)),false);
});

test("full RELMM HTTP webhook accepts signed inbound SMS before session and CSRF; never replies",async()=>{
  Object.assign(process.env,{
    NODE_ENV:"test",
    DATABASE_URL:"postgresql://test:test@127.0.0.1:1/test",
    DB_SSL_MODE:"disable",
    SESSION_SECRET:"test-only-session-secret-0123456789",
    APP_ENCRYPTION_KEY:"a".repeat(64),
    APP_ORIGIN:"http://localhost:8080",
    DROPBOX_REDIRECT_URI:"http://localhost:8080/api/integrations/dropbox/callback",
    TWILIO_SMS_ENABLED:"false",
    TWILIO_ACCOUNT_SID:account,
    TWILIO_AUTH_TOKEN:token,
    TWILIO_INCOMING_WEBHOOK_URL:url,
    SMTP_ENABLED:"false",
    IMAP_ENABLED:"false",
  });
  const {createApp}=await import("../src/app.js");
  const {pool}=await import("../src/config/database.js");
  const {env}=await import("../src/config/env.js");
  const servers=[];
  const start=async()=>{
    const server=createApp().listen(0,"127.0.0.1");servers.push(server);
    await once(server,"listening");
    return "http://127.0.0.1:"+server.address().port+TWILIO_INCOMING_SMS_PATH;
  };
  try {
    const local=await start();
    const post=(record,sign=signature(record),target=local,headers={})=>fetch(target,{
      method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded",...(sign?{"X-Twilio-Signature":sign}:{}),...headers},body:payload(record),
    });
    for(const message of [base,{...base,Body:"STOP",OptOutType:"STOP"},{...base,Body:"START",OptOutType:"START"},{...base,Body:"HELP",OptOutType:"HELP"},{...base,Body:"",NumMedia:"1",MediaUrl0:"https://example.invalid/private"}]){
      const response=await post(message);
      assert.equal(response.status,200);
      assert.match(response.headers.get("content-type"),/xml/);
      assert.equal(await response.text(),'<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
      assert.equal(response.headers.get("set-cookie"),null);
      assert.equal(response.headers.get("cache-control"),"no-store");
    }
    assert.equal((await post(base,"")).status,403);
    assert.equal((await post({...base,Body:"changed"},signature(base))).status,403);
    assert.equal((await post({...base,AccountSid:"AC"+"f".repeat(32)})).status,403);
    assert.equal((await post({...base,MessageSid:"CA"+"b".repeat(32)})).status,400);
    assert.equal((await post(base,signature(base,"https://wrong.example"+TWILIO_INCOMING_SMS_PATH))).status,403);
    assert.equal((await post(base,signature(base),local+"?another=1")).status,404);
    assert.equal((await post(base,signature(base),local,{"Content-Type":"application/json"})).status,415);
    assert.equal((await fetch(local)).status,405);
    assert.equal((await post(base)).status,200); // provider retries are side-effect free
    env.TWILIO_INCOMING_WEBHOOK_URL="";
    const disabled=await start();
    assert.equal((await post(base,signature(base),disabled)).status,503);
  } finally {
    for(const server of servers) await new Promise(resolve=>server.close(resolve));
    await pool.end();
  }
});
