import {env} from "../config/env.js";
import {pool} from "../config/database.js";
import {hasConfirmedSmsConsent,smsConsentConfig} from "./sms-consent.service.js";

// US-style NANP numbers. Formatting alone does not prove a number is assigned,
// mobile-capable, US-based, or that its owner has opted in.
export function normalizeUSPhone(value) {
 const raw=String(value??"").trim();
 if(!raw||!/^\+?[\d().\s-]+$/.test(raw))return null;
 const digits=raw.replace(/\D/g,"");
 if(raw.startsWith("+") && !(digits.length===11&&digits.startsWith("1")))return null;
 const national=digits.length===11&&digits.startsWith("1")?digits.slice(1):digits;
 return /^[2-9]\d{2}[2-9]\d{6}$/.test(national)?"+1"+national:null;
}
export const deliveryChannels=method=>method==="both"?["email","sms"]:method==="sms"?["sms"]:["email"];
export const smsEnabled=()=>!!env.TWILIO_SMS_ENABLED&&smsConsentConfig().enabled;
export const channelEnabled=channel=>channel==="sms"?smsEnabled():env.SMTP_ENABLED;
class SmsError extends Error {
 constructor(message,{code=null,retryable=false}={}){super(message);this.name="SmsError";this.code=code;this.retryable=retryable;}
}
// No recipient phone, link, credentials, or Twilio response bodies in logs.
export async function sendStudioSms(to,body,{fetcher=globalThis.fetch,config=env,consentConfig=smsConsentConfig(),db=pool}={}){
 if(!config.TWILIO_SMS_ENABLED)throw new SmsError("SMS delivery is not configured");
 const phone=normalizeUSPhone(to);
 if(!phone)throw new SmsError("Invalid SMS number");
 if(!consentConfig.enabled||consentConfig.number!==config.TWILIO_FROM_NUMBER||!(await hasConfirmedSmsConsent(db,phone,consentConfig)))
  throw new SmsError("Recipient SMS consent is not confirmed. Ask them to complete https://relmm.com/sms-consent and follow the displayed instructions.");
 // Deliberately match the direct sender REST request. The approved Messaging
 // Service remains configured for inbound opt-out events, not sender selection.
 const form=new URLSearchParams({To:phone,From:config.TWILIO_FROM_NUMBER,Body:body});
 const user=config.TWILIO_ACCOUNT_SID;
 const secret=config.TWILIO_AUTH_TOKEN;
 let response;
 try{
  response=await fetcher("https://api.twilio.com/2010-04-01/Accounts/"+config.TWILIO_ACCOUNT_SID+"/Messages.json",{
   method:"POST",headers:{Authorization:"Basic "+Buffer.from(user+":"+secret).toString("base64"),"Content-Type":"application/x-www-form-urlencoded"},
   body:form,signal:AbortSignal.timeout(15000),redirect:"error",
  });
 }catch{throw new SmsError("SMS request outcome unknown; check Twilio Messaging Logs before retrying");}
 const result=await response.json().catch(()=>null);
 if(!response.ok||!result?.sid||["failed","undelivered","canceled"].includes(result.status)){
  const code=Number.isInteger(result?.code)?result.code:Number.isInteger(result?.error_code)?result.error_code:null;
  // A 429 is explicitly rejected; retry it. Other ambiguous transport
  // outcomes are not automatically retried to avoid duplicate texts.
  throw new SmsError("SMS provider did not accept the message",{code,retryable:response.status===429});
 }
 if(!/^SM[0-9a-f]{32}$/i.test(result.sid))throw new SmsError("SMS provider response could not be verified");
 return {sid:result.sid,status:result.status||"accepted"};
}
export function studioSmsBody(kind,link){
 const message=kind==="completed"?"Your signed agreement is ready.":kind==="ready"?"It is your turn to sign.":kind==="expiration"?"Your signing deadline is approaching.":kind==="cancelled"?"Your signing request was cancelled.":kind==="reminder"||kind==="manual"?"Reminder: please review and sign your agreement.":"You have an agreement to review and sign.";
 return ["RELMM: "+message,link||"","Reply STOP to opt out or HELP for assistance."].filter(Boolean).join(" ");
}
