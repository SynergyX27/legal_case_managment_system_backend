import {createHash,createHmac,randomUUID} from "node:crypto";
import {pool,transaction} from "../config/database.js";
import {env} from "../config/env.js";
import {smtpTransport,safeMailError} from "./email.service.js";

const hash=t=>createHash("sha256").update(t).digest("hex");
export function signingLink(t){
 const url=new URL("/sign-document",env.APP_ORIGIN);url.searchParams.set("multi","1");url.hash=t;return url.href;
}
export async function studioEvent(db,eid,sid,kind,detail=null){
 await db.query("INSERT INTO legalflow.studio_events(envelope_id,signer_id,kind,detail) VALUES($1,$2,$3,$4)",[eid,sid,kind,detail]);
}
export async function enqueueStudioMail(db,eid,sid,kind,key=kind+":"+sid){
 await db.query("INSERT INTO legalflow.studio_mail_jobs(id,envelope_id,signer_id,kind) VALUES($1,$2,$3,$4) ON CONFLICT(id) DO NOTHING",[key,eid,sid,kind]);
}
// Reminders and completion emails use a second, server-derived token, not a
// rotation of the original invitation. Manual resend explicitly revokes both.
function notificationToken(s){
 return createHmac("sha256",Buffer.from(env.APP_ENCRYPTION_KEY,"hex")).update("studio-notification:"+s.id+":"+s.token_hash).digest("hex");
}
export async function inviteStudioSigner(s,e,t,kind="invitation"){
 let ok=false;
 try{
  const subject=kind==="manual"?"Reminder: "+e.title:(e.email_subject||"Signature requested: "+e.title);
  const text=[e.email_message||"You have been invited to review and sign "+e.title+".",signingLink(t),e.ordered?"Signing position: "+s.position+". You may sign after earlier recipients finish.":"", "Expires: "+new Date(e.expires_at).toISOString()+". This private link is for you; do not forward it."].filter(Boolean).join("\n\n");
  const result=await smtpTransport().sendMail({from:{name:env.MAIL_FROM_NAME,address:env.MAIL_FROM},to:s.email,subject,text,disableFileAccess:true,disableUrlAccess:true});
  if(result.rejected?.length||!result.accepted?.length)throw new Error("Recipient rejected");
  ok=true;
 }catch(error){console.error("Studio signing email failed",safeMailError(error));}
 await transaction(async db=>{
  await db.query("SELECT id FROM legalflow.studio_envelopes WHERE id=$1 FOR UPDATE",[e.id]);
  const changed=await db.query("UPDATE legalflow.studio_signers SET delivery=$2 WHERE id=$1 AND token_hash=$3 RETURNING id",[s.id,ok?"sent":"failed",hash(t)]);
  if(changed.rowCount)await studioEvent(db,e.id,s.id,kind+(ok?"_sent":"_failed"));
 });
 return ok;
}
async function scheduleReminders(){
 await transaction(async db=>{
  const due=(await db.query(`SELECT s.id,s.envelope_id,s.next_reminder_at,e.reminder_days FROM legalflow.studio_signers s
    JOIN legalflow.studio_envelopes e ON e.id=s.envelope_id WHERE s.next_reminder_at<=now()
    AND s.signed_at IS NULL AND s.declined_at IS NULL AND e.status='pending' AND e.expires_at>now()
    AND e.reminder_days>0 AND (NOT e.ordered OR NOT EXISTS(SELECT 1 FROM legalflow.studio_signers p WHERE p.envelope_id=e.id AND p.position<s.position AND p.signed_at IS NULL))
    ORDER BY s.next_reminder_at LIMIT 50 FOR UPDATE OF e SKIP LOCKED`)).rows;
  for(const s of due){
   await enqueueStudioMail(db,s.envelope_id,s.id,"reminder","reminder:"+s.id+":"+new Date(s.next_reminder_at).getTime());
   await db.query("UPDATE legalflow.studio_signers SET next_reminder_at=now()+($2::int*interval '1 day') WHERE id=$1",[s.id,s.reminder_days]);
  }
 });
}
export async function processStudioMail(){
 if(!env.SMTP_ENABLED)return 0;
 await scheduleReminders();
 let processed=0;
 for(let i=0;i<25;i++){
  const lease=randomUUID();
  const job=(await pool.query(`UPDATE legalflow.studio_mail_jobs SET lease_id=$1,lease_until=now()+interval '5 minutes'
    WHERE id=(SELECT id FROM legalflow.studio_mail_jobs WHERE state='pending' AND next_at<=now()
      AND (lease_until IS NULL OR lease_until<now()) ORDER BY next_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`,[lease])).rows[0];
  if(!job)break;
  processed++;
  let state="skipped",deliveredToken=null;
  try{
   const target=await transaction(async db=>{
    const e=(await db.query("SELECT id,title,status,ordered,expires_at,completed_at,email_message FROM legalflow.studio_envelopes WHERE id=$1 FOR UPDATE",[job.envelope_id])).rows[0];
    const s=(await db.query("SELECT * FROM legalflow.studio_signers WHERE id=$1",[job.signer_id])).rows[0];
    if(!e||!s)return null;
    if(job.kind==="completed"){
     if(e.status!=="completed"||!s.signed_at||Date.now()>=new Date(e.completed_at).getTime()+30*86400000)return null;
    }else{
     if(e.status!=="pending"||s.signed_at||s.declined_at||Date.now()>=new Date(e.expires_at).getTime())return null;
     if(e.ordered&&(await db.query("SELECT 1 FROM legalflow.studio_signers WHERE envelope_id=$1 AND position<$2 AND signed_at IS NULL",[e.id,s.position])).rowCount)return null;
    }
    const t=notificationToken(s);
    await db.query("UPDATE legalflow.studio_signers SET notification_token_hash=$2 WHERE id=$1",[s.id,hash(t)]);
    return {e,s,t};
   });
   if(target){
    const {e,s,t}=target;
    const completed=job.kind==="completed";
    const subject=completed?"Completed: "+e.title:job.kind==="ready"?"Your turn to sign: "+e.title:"Reminder: "+e.title;
    const text=[completed?"All signatures are complete. Open your private link to download the signed PDF and completion certificate. Available for 30 days after completion.":job.kind==="ready"?"The earlier signer has finished. It is now your turn to review and sign "+e.title+".":"Please review and sign "+e.title+" before "+new Date(e.expires_at).toISOString()+".",signingLink(t),"This is your private link. Do not forward it."].join("\n\n");
    const result=await smtpTransport().sendMail({from:{name:env.MAIL_FROM_NAME,address:env.MAIL_FROM},to:s.email,subject,text,messageId:"<studio-"+hash(job.id)+"@"+new URL(env.APP_ORIGIN).hostname+">",disableFileAccess:true,disableUrlAccess:true});
    if(result.rejected?.length||!result.accepted?.length)throw new Error("Recipient rejected");
    state="sent";deliveredToken=hash(t);
   }
  }catch(error){console.error("Studio notification failed",safeMailError(error));state=job.attempts>=4?"failed":"pending";}
  await transaction(async db=>{
   await db.query("SELECT id FROM legalflow.studio_envelopes WHERE id=$1 FOR UPDATE",[job.envelope_id]);
   const result=await db.query(`UPDATE legalflow.studio_mail_jobs SET state=$2,attempts=attempts+1,lease_id=NULL,lease_until=NULL,
    next_at=now()+($3::int*interval '1 minute') WHERE id=$1 AND lease_id=$4 RETURNING id`,[job.id,state,Math.min(60,2**(job.attempts+1)),lease]);
   if(result.rowCount&&state==="sent"&&job.kind!=="completed")await db.query("UPDATE legalflow.studio_signers SET delivery='sent' WHERE id=$1 AND notification_token_hash=$2",[job.signer_id,deliveredToken]);
   if(result.rowCount)await studioEvent(db,job.envelope_id,job.signer_id,job.kind+"_"+(state==="pending"?"retry":state));
  });
 }
 return processed;
}
export function startStudioMailWorker(){
 let stopped=false,running=false,current=Promise.resolve();
 function tick(){
  if(stopped||running)return;running=true;
  current=processStudioMail().catch(e=>console.error("Studio notification worker unavailable",e.message)).finally(()=>{running=false;});
 }
 const timer=setInterval(tick,15000);timer.unref();tick();
 return {async stop(){stopped=true;clearInterval(timer);await current;}};
}
