import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
const here=path.dirname(fileURLToPath(import.meta.url));
const target=path.resolve(process.argv[2]||".");
const edits=new Map();
function edit(file,transform){
 const p=path.join(target,file);
 if(!fs.existsSync(p))throw Error("Missing "+file+". Install the previous SMS delivery and incoming webhook updates first.");
 const original=fs.readFileSync(p,"utf8");
 const normalized=original.replaceAll("\r\n","\n");
 const result=transform(normalized);
 edits.set(file,original.includes("\r\n")?result.replaceAll("\n","\r\n"):result);
}
function replace(s,before,after,file){
 if(s.includes(after))return s;
 const i=s.indexOf(before);
 if(i<0||s.indexOf(before,i+before.length)>=0)throw Error("Cannot safely merge "+file+". Expected code was not found exactly once. No files changed; merge manually.");
 return s.slice(0,i)+after+s.slice(i+before.length);
}
const app="src/app.js";
edit(app,s=>{
 s=replace(s,'import { pool } from "./config/database.js";','import { pool, transaction } from "./config/database.js";',app);
 const source='import { TWILIO_INCOMING_SMS_PATH, createTwilioIncomingSmsHandler } from "./services/twilio-incoming-webhook.service.js";';
 s=replace(s,source,source+'\nimport { createSmsConsentRouter } from "./routes/sms-consent.routes.js";\nimport { consentInboundEvent, recordIncomingConsent } from "./services/sms-consent.service.js";',app);
 const auth='      authToken: env.TWILIO_AUTH_TOKEN,';
 s=replace(s,auth,auth+'\n      onConsentEvent: async (form) => {\n        const event = consentInboundEvent(form);\n        if (event) await transaction(db => recordIncomingConsent(db,event));\n      },',app);
 const route='  app.use("/api/cases/import/commit", express.json({ limit: "10mb" }));';
 return replace(s,route,'  app.use("/api/public/sms-consent", createSmsConsentRouter());\n'+route,app);
});
const hook="src/services/twilio-incoming-webhook.service.js";
edit(hook,s=>{
 s=replace(s,'// No database writes, reply SMS, attachment downloads or message-body logs.\n// Twilio remains the inbox and manages the provider-side STOP/START responses.','// Only signed consent events reach the optional application callback. No message-body logs,\n// SMS replies or attachment downloads; Twilio sends the keyword responses.',hook);
 s=replace(s,'export function createTwilioIncomingSmsHandler({webhookUrl, accountSid, authToken}) {\n  return (req, res) => {','export function createTwilioIncomingSmsHandler({webhookUrl, accountSid, authToken, onConsentEvent}) {\n  return async (req, res) => {',hook);
 return replace(s,'    return res.status(200).type("text/xml").send(emptyTwiml);','    if (onConsentEvent) await onConsentEvent(form);\n    return res.status(200).type("text/xml").send(emptyTwiml);',hook);
});
const gateway="src/services/studio-sms.service.js";
edit(gateway,s=>{
 s=replace(s,'import {env} from "../config/env.js";','import {env} from "../config/env.js";\nimport {pool} from "../config/database.js";\nimport {hasConfirmedSmsConsent,smsConsentConfig} from "./sms-consent.service.js";',gateway);
 s=replace(s,'export const smsEnabled=()=>!!env.TWILIO_SMS_ENABLED;','export const smsEnabled=()=>!!env.TWILIO_SMS_ENABLED&&smsConsentConfig().enabled;',gateway);
 return replace(s,' if(!phone)throw new SmsError("Invalid SMS number");',' if(!phone)throw new SmsError("Invalid SMS number");\n // Fail closed before every invitation, reminder, status or completion text.\n const consentConfig=smsConsentConfig();\n if(config.TWILIO_MESSAGING_SERVICE_SID!==consentConfig.service || !await hasConfirmedSmsConsent(pool,phone,consentConfig))\n   throw new SmsError("Recipient has not confirmed RELMM SMS consent or has opted out");',gateway);
});
const controller="src/controllers/studio.controller.js";
edit(controller,s=>{
 const source='import {normalizeUSPhone,deliveryChannels,channelEnabled,smsEnabled} from "../services/studio-sms.service.js";';
 s=replace(s,source,source+'\nimport {hasConfirmedSmsConsent} from "../services/sms-consent.service.js";',controller);
 const gate='  assert(s.smsConsent,422,"Confirm the recipient agreed to receive signing texts.");';
 return replace(s,gate,gate+'\n  assert(await hasConfirmedSmsConsent(db,phone),422,"This recipient must confirm SMS consent at https://relmm.com/sms-consent before SMS delivery. Choose email if they have not opted in.");',controller);
});
const newFiles=["src/services/sms-consent.service.js","src/routes/sms-consent.routes.js","migrations/060_sms_recipient_consent.sql","test/sms-recipient-consent.test.js"];
for(const file of newFiles){
 const contents=fs.readFileSync(path.join(here,file),"utf8");
 const p=path.join(target,file);
 if(fs.existsSync(p)&&fs.readFileSync(p,"utf8").replaceAll("\r\n","\n")!==contents.replaceAll("\r\n","\n"))throw Error("Existing "+file+" differs. No files changed.");
 edits.set(file,contents);
}
// All anchors and files have been checked. No overwrites of unrelated changes.
for(const [file,contents] of edits){
 const p=path.join(target,file);fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,contents);
 console.log("Updated "+file);
}
console.log("Review the diff and run npm run migrate before deploying. Consent enrollment stays disabled until configured.");
