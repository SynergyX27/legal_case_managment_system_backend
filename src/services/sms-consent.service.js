import { createHmac, randomUUID } from "node:crypto";

export const SMS_CONSENT_VERSION = "relmm-signing-v1";
export const SINGLE_STEP_CONSENT_VERSION = "relmm-signing-v2";
const numberPattern = /^\+1[2-9]\d{2}[2-9]\d{6}$/;
export function normalizeConsentPhone(value) {
 const raw=String(value??"").trim();
 if(raw.length>32 || !/^\+?[\d().\s-]+$/.test(raw))return null;
 const digits=raw.replace(/\D/g,"");
 if(raw.startsWith("+")&&!(digits.length===11&&digits.startsWith("1")))return null;
 const phone=digits.length===10?"+1"+digits:"+"+digits;
 return numberPattern.test(phone)?phone:null;
}
export function smsConsentConfig(settings=process.env) {
 const number=String(settings.TWILIO_FROM_NUMBER||"").trim();
 const service=String(settings.TWILIO_MESSAGING_SERVICE_SID||"").trim();
 const key=String(settings.APP_ENCRYPTION_KEY||"");
 const origins=(settings.SMS_CONSENT_ALLOWED_ORIGINS||"https://relmm.com,https://www.relmm.com").split(",").map(x=>x.trim()).filter(Boolean);
 const configured=numberPattern.test(number)&&!/^\+1\d{3}55501\d{2}$/.test(number)&&/^MG[0-9a-f]{32}$/i.test(service)&&/^[0-9a-f]{64}$/i.test(key)&&
   /^AC[0-9a-f]{32}$/i.test(settings.TWILIO_ACCOUNT_SID||"")&&!!settings.TWILIO_AUTH_TOKEN&&!!settings.TWILIO_INCOMING_WEBHOOK_URL;
 return {configured,singleStep:settings.SMS_CONSENT_MODE==="single",enabled:(settings.SMS_CONSENT_ENABLED??"true")==="true"&&configured,number,service,key,origins};
}
// Store a keyed identifier, not the raw phone number; consent is bound to the
// brand program, messaging service and sender. Never log this key or a phone.
function phoneKey(phone,config) {
 return createHmac("sha256",Buffer.from(config.key,"hex")).update("relmm-signing-v1:"+config.service+":"+config.number+":"+phone).digest("hex");
}
export async function hasConfirmedSmsConsent(db,phone,config=smsConsentConfig()){
 const normalized=normalizeConsentPhone(phone);
 if(!config.enabled||!normalized)return false;
 return !!(await db.query("SELECT 1 FROM legalflow.sms_recipient_consent WHERE phone_key=$1 AND state='active' AND consent_version=ANY($2::text[]) AND confirmed_at IS NOT NULL",[phoneKey(normalized,config),config.singleStep?[SMS_CONSENT_VERSION,SINGLE_STEP_CONSENT_VERSION]:[SMS_CONSENT_VERSION]])).rowCount;
}
// Run in a transaction. Repeated form submissions do not revoke active consent,
// extend an existing pending window, or send paid SMS. A new request after a
// STOP is pending until the recipient personally texts START again.
export async function recordWebConsent(db,phone,config=smsConsentConfig(),version=SMS_CONSENT_VERSION){
 if(!config.enabled||!normalizeConsentPhone(phone)||!(version===SMS_CONSENT_VERSION||version===SINGLE_STEP_CONSENT_VERSION&&config.singleStep))throw new Error("Consent enrollment not configured");
 const key=phoneKey(normalizeConsentPhone(phone),config);
 await db.query("SELECT pg_advisory_xact_lock(hashtext($1))",[key]);
 // Single-step activation only applies to a fresh explicit v2 request and
 // never overrides a prior STOP. Preserve the existing hashed phone identity.
 if(version===SINGLE_STEP_CONSENT_VERSION){
  const changed=await db.query(`INSERT INTO legalflow.sms_recipient_consent(phone_key,state,consent_version,requested_at,confirmed_at)
   VALUES($1,'active',$2,now(),now())
   ON CONFLICT(phone_key) DO UPDATE SET
     state=CASE WHEN sms_recipient_consent.stopped_at IS NOT NULL AND sms_recipient_consent.state<>'active' THEN 'pending' ELSE 'active' END,
     consent_version=excluded.consent_version,requested_at=now(),
     confirmed_at=CASE WHEN sms_recipient_consent.stopped_at IS NOT NULL AND sms_recipient_consent.state<>'active' THEN NULL ELSE now() END,
     pending_until=CASE WHEN sms_recipient_consent.stopped_at IS NOT NULL AND sms_recipient_consent.state<>'active' THEN now()+interval '24 hours' ELSE NULL END,
     updated_at=now()
   WHERE sms_recipient_consent.state<>'active' AND
     (sms_recipient_consent.state='stopped' OR sms_recipient_consent.stopped_at IS NULL OR sms_recipient_consent.pending_until<=now())
   RETURNING state`,[key,version]);
  if(changed.rowCount){
   await db.query("INSERT INTO legalflow.sms_recipient_consent_events(id,phone_key,kind,consent_version) VALUES($1,$2,'web_requested',$3)",["web:"+randomUUID(),key,version]);
   if(changed.rows[0].state==="active")await db.query("INSERT INTO legalflow.sms_recipient_consent_events(id,phone_key,kind,consent_version) VALUES($1,$2,'confirmed',$3)",["web:"+randomUUID(),key,version]);
  }
  return;
 }
 const changed=await db.query(`INSERT INTO legalflow.sms_recipient_consent(phone_key,state,consent_version,requested_at,pending_until)
 VALUES($1,'pending',$2,now(),now()+interval '24 hours')
 ON CONFLICT(phone_key) DO UPDATE SET state='pending',consent_version=excluded.consent_version,
 requested_at=now(),pending_until=now()+interval '24 hours',confirmed_at=NULL,updated_at=now()
 WHERE sms_recipient_consent.state='stopped' OR
 (sms_recipient_consent.state='pending' AND sms_recipient_consent.pending_until<=now()) OR
 (sms_recipient_consent.state='active' AND sms_recipient_consent.consent_version<>excluded.consent_version AND $3::boolean)
 RETURNING phone_key`,[key,version,!config.singleStep]);
 if(changed.rowCount)await db.query("INSERT INTO legalflow.sms_recipient_consent_events(id,phone_key,kind,consent_version) VALUES($1,$2,'web_requested',$3)",["web:"+randomUUID(),key,version]);
}
const stopKeywords=new Set(["STOP","STOPALL","UNSUBSCRIBE","CANCEL","END","QUIT","REVOKE","OPTOUT","OPT OUT"]);
export function consentInboundEvent(form,config=smsConsentConfig()){
 // The caller MUST validate Twilio's signature and account before invoking this.
 if(!config.configured||form.get("To")!==config.number)return null;
 const service=form.get("MessagingServiceSid");
 if(service&&service!==config.service)return null;
 const phone=normalizeConsentPhone(form.get("From"));
 const sid=form.get("MessageSid")||"";
 if(!phone||!/^SM[0-9a-f]{32}$/i.test(sid))return null;
 const opt=String(form.get("OptOutType")||"").trim().toUpperCase();
 const body=String(form.get("Body")||"").trim().toUpperCase();
 // Conservative opt-out fallback even if the provider doesn't include an
 // OptOutType. Opt-IN requires a genuine Advanced Opt-Out START event and a fresh form.
 const kind=opt==="STOP"||stopKeywords.has(body)?"stop":config.enabled&&opt==="START"&&body==="START"?"start":null;
 return kind?{kind,key:phoneKey(phone,config),id:"twilio:"+sid}:null;
}
// Called in a DB transaction after signed webhook verification. Provider SID
// deduplication prevents retries from replaying historical STOP/START changes.
export async function recordIncomingConsent(db,event){
 if(!event)return;
 await db.query("SELECT pg_advisory_xact_lock(hashtext($1))",[event.key]);
 const existing=(await db.query("SELECT consent_version FROM legalflow.sms_recipient_consent WHERE phone_key=$1",[event.key])).rows[0];
 const version=existing?.consent_version||SMS_CONSENT_VERSION;
 const inserted=await db.query("INSERT INTO legalflow.sms_recipient_consent_events(id,phone_key,kind,consent_version) VALUES($1,$2,$3,$4) ON CONFLICT(id) DO NOTHING RETURNING id",[event.id,event.key,event.kind==="stop"?"stopped":"start_ignored",version]);
 if(!inserted.rowCount)return;
 if(event.kind==="stop"){
  await db.query(`INSERT INTO legalflow.sms_recipient_consent(phone_key,state,consent_version,stopped_at)
   VALUES($1,'stopped',$2,now()) ON CONFLICT(phone_key) DO UPDATE SET state='stopped',stopped_at=now(),pending_until=NULL,updated_at=now()`,[event.key,SMS_CONSENT_VERSION]);
 } else {
  const changed=await db.query(`UPDATE legalflow.sms_recipient_consent SET state='active',confirmed_at=now(),pending_until=NULL,updated_at=now()
    WHERE phone_key=$1 AND state='pending' AND pending_until>now() AND consent_version=$2 RETURNING phone_key`,[event.key,version]);
  if(changed.rowCount)await db.query("UPDATE legalflow.sms_recipient_consent_events SET kind='confirmed' WHERE id=$1",[event.id]);
 }
}
