import {automaticAgreement} from "../connect/automatic.js";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { z } from "zod";
import { pool, transaction } from "../config/database.js";
import { env } from "../config/env.js";
import { can, permit, caseScope } from "../services/access.service.js";
import { audit } from "../models/audit.model.js";
import { assert } from "../utils/errors.js";
import { studioEvent,enqueueStudioMail,inviteStudioSigner } from "../services/studio-notifications.service.js";
import {ensureAgreementFolder,archiveCompletedAgreement,canManageAgreements,readCompletedAgreement} from "../services/studio-agreement.service.js";
import {completionCertificate} from "../services/studio-certificate.service.js";
import { digest, signingFields, signaturePng, completePdf, preparePendingPdf } from "../services/signing-pdf.service.js";
import { PDFDocument } from "pdf-lib";
import {workspaceScope,accessibleWorkspace,accessibleEnvelope} from "../services/studio-access.service.js";
import {fieldRulesSchema,fieldValuesSchema,validateRules,pickPrefill,validateValues} from "../services/studio-fields.service.js";
import {normalizeUSPhone,deliveryChannels,channelEnabled,smsEnabled} from "../services/studio-sms.service.js";
import {hasConfirmedSmsConsent} from "../services/sms-consent.service.js";

export function studioAccess(req, _res, next) {
  permit(req.user, "document_studio.manage");
  assert(["owner","manager","staff"].includes(req.user.role),403,"Office access required.");
  next();
}
const id = z.string().trim().min(1).max(128);
const name = z.string().trim().min(1).max(150).refine(v=>!/[\x00-\x1f\x7f]/.test(v),"Invalid name");
const email = z.string().trim().email().max(254).transform(v=>v.toLowerCase());
const workspaceInput = z.object({name}).strict();
const contactInput=z.object({userId:id.optional(),email:z.union([email,z.literal("")]).optional(),phone:z.string().trim().max(80).optional(),name:name.optional(),deliveryMethod:z.enum(["email","sms","both"]).default("email"),smsConsent:z.boolean().default(false)}).strict();
const signerInput=contactInput.extend({fields:z.array(name).min(1).max(100)});
function checkChannels(method){for(const channel of deliveryChannels(method))assert(channelEnabled(channel),503,channel==="sms"?"SMS delivery is not configured. Contact your administrator.":"Enable SMTP before sending email signing requests.");}
async function resolveContact(db,s){
 const method=s.deliveryMethod;
 checkChannels(method);
 let u=null;
 if(s.userId){
  u=(await db.query("SELECT id,name,email,role,role_profile,phone,title FROM legalflow.users WHERE id=$1 AND status='Active' AND deleted_at IS NULL AND role<>'customer'",[s.userId])).rows[0];
  assert(u,422,"The selected company user is not active.");
 }else if(s.email&&deliveryChannels(method).includes("email")){
  // Preserve existing email-based account matching, but never match a user by a phone number.
  const matches=(await db.query("SELECT id,name,email,role,role_profile,phone,title FROM legalflow.users WHERE lower(email)=$1 AND status='Active' AND deleted_at IS NULL LIMIT 2",[s.email])).rows;
  if(matches.length===1)u=matches[0];
 }
 const suppliedAddress=s.email!==undefined?s.email:u?.email;
 const address=suppliedAddress?email.parse(suppliedAddress):null;
 const suppliedPhone=s.phone!==undefined?s.phone:u?.phone;
 const phone=normalizeUSPhone(suppliedPhone);
 if(deliveryChannels(method).includes("email"))assert(address,422,"Enter a valid recipient email address.");
 if(deliveryChannels(method).includes("sms")){
  assert(phone,422,"Enter a valid US-format phone number (+1 and 10 digits).");
  assert(s.smsConsent,422,"Confirm the recipient agreed to receive signing texts.");
  assert(await hasConfirmedSmsConsent(db,phone),422,"Recipient SMS consent is not confirmed. Ask them to complete https://relmm.com/sms-consent and follow the displayed instructions, or use email delivery.");
 }
 return {u,address,phone,method,display:u?.name||s.name||address||phone};
}
const settingsSchema=z.object({
  ordered:z.boolean(),expirationDays:z.number().int().min(1).max(90).default(7),
  reminderDays:z.number().int().min(0).max(30).default(0),
  notifyNext:z.boolean().default(true),notifyComplete:z.boolean().default(true),
  emailSubject:z.string().trim().max(150).refine(v=>!/[\x00-\x1f\x7f]/.test(v),"Invalid email subject").default(""),
  emailMessage:z.string().trim().max(2000).default(""), expirationWarningDays:z.number().int().min(0).max(30).default(0), attachCompletedPdf:z.boolean().default(false)
}).strict();
const sendInput=settingsSchema.extend({workspaceId:id,title:name,caseId:id.nullable().optional(),scheduledAt:z.string().datetime({offset:true}).nullable().optional(),fieldRules:fieldRulesSchema,signers:z.array(signerInput).min(1).max(10)}).strict();
const draftSchema=z.object({name:z.string().trim().max(120).default(""),signature:z.string().max(850000).optional(),typedSignature:z.string().trim().max(120).optional(),signatureStyle:z.enum(["classic","modern","bold"]).optional(),initials:z.string().trim().max(12).optional(),values:fieldValuesSchema}).strict();
const completion=z.object({name:z.string().trim().min(2).max(120).refine(v=>!/[\x00-\x1f\x7f]/.test(v),"Invalid signer name"),consent:z.literal(true),signature:z.string().max(850000).optional(),typedSignature:z.string().trim().min(2).max(120).optional(),signatureStyle:z.enum(["classic","modern","bold"]).optional(),values:fieldValuesSchema,initials:z.string().trim().min(1).max(12).refine(v=>!/[\x00-\x1f\x7f]/.test(v),"Invalid initials").optional()}).strict();
const templateInput=settingsSchema.extend({name,title:name,fieldRules:fieldRulesSchema,roles:z.array(z.object({name,fields:z.array(name).min(1).max(100)}).strict()).min(1).max(10)}).strict();
const workspaceCols = `w.id,w.name,w.restricted,w.retention_days AS "retentionDays",w.created_at AS "createdAt",w.updated_at AS "updatedAt",
 (SELECT count(*)::int FROM legalflow.studio_files f WHERE f.workspace_id=w.id) AS "fileCount",
 (SELECT count(*)::int FROM legalflow.studio_envelopes e WHERE e.workspace_id=w.id AND e.status='pending' AND e.expires_at>now()) AS "pendingCount"`;
const workspaceFrom = " FROM legalflow.studio_workspaces w";
async function workspaceExists(db, wid) {
  assert((await db.query("SELECT id FROM legalflow.studio_workspaces WHERE id=$1",[wid])).rows.length,404,"Workspace not found.");
}
export async function listWorkspaces(req,res) {
  const scope=workspaceScope(req.user);
  const rows=(await pool.query("SELECT "+workspaceCols+workspaceFrom+" WHERE "+scope.sql+" ORDER BY w.updated_at DESC",scope.values)).rows;
  res.json({workspaces:rows});
}
export async function options(req,res) {
  const scope=caseScope(req.user);
  const cases=(await pool.query(`SELECT c.id,c.number,c.client_id AS "clientId" FROM legalflow.cases c WHERE ${scope.sql} AND c.data->>'deleted' IS DISTINCT FROM 'true' ORDER BY c.number`,scope.values)).rows;
  const clients=(await pool.query(`SELECT id,COALESCE(data->>'name',data->>'company',id) AS name,data->>'email' AS email,data->>'phone' AS phone FROM legalflow.clients WHERE data->>'deleted' IS DISTINCT FROM 'true' AND ($1::boolean OR id=ANY($2::text[])) ORDER BY name`,[can(req.user,"cases.view_all"),[...new Set(cases.map(c=>c.clientId))]])).rows;
  const users=(await pool.query("SELECT id,name,email,phone,role,role_profile AS \"roleProfile\" FROM legalflow.users WHERE status='Active' AND deleted_at IS NULL AND role<>'customer' ORDER BY role,name")).rows;
  res.json({clients,cases,users,delivery:{email:env.SMTP_ENABLED,sms:smsEnabled()}});
}
export async function createWorkspace(req,res) {
  const data=workspaceInput.parse(req.body);
  const wid=randomUUID();
  await transaction(async db=>{
    await db.query("INSERT INTO legalflow.studio_workspaces(id,name,created_by) VALUES($1,$2,$3)",[wid,data.name,req.user.id]);
    await audit(db,req.user,"studio.workspace.created",wid);
  });
  res.status(201).json({id:wid});
}
const filesQuery = `SELECT id,name,mime,created_at AS "createdAt",octet_length(contents) AS bytes FROM legalflow.studio_files WHERE workspace_id=$1 ORDER BY created_at DESC`;
export const envelopeStatus = row=>row.status==="pending"?(new Date(row.expires_at).getTime()<=Date.now()?"expired":row.scheduled_at&&!row.dispatched_at?"scheduled":"pending"):row.status;
const signerStatus=(s,e,all)=>{
  if(s.signed_at)return "signed";
  if(s.declined_at)return "declined";
  const st=envelopeStatus(e);
  if(st!=="pending")return st;
  if(e.ordered&&all.some(p=>p.position<s.position&&!p.signed_at))return "waiting";
  return s.viewed_at?"viewed":"pending";
};
const signerSummary=(s,e,all)=>({id:s.id,name:s.display_name,email:s.email||"",phone:s.phone,userId:s.user_id,deliveryMethod:s.delivery_method,emailDelivery:s.email_delivery,smsDelivery:s.sms_delivery,position:s.position,status:signerStatus(s,e,all),delivery:s.delivery,fields:s.field_names,viewedAt:s.viewed_at,signedAt:s.signed_at,consentAt:s.consent_at,signerName:s.signer_name,signedHash:s.signed_hash,initials:s.initials,authenticationMethod:s.authentication_method,nextReminderAt:s.next_reminder_at,signedIp:s.signed_ip,signedAgent:s.signed_agent});
const eventLabels={
 request_created:"Signing request created", corrected:"Recipient corrected",scheduled:"Scheduled for delivery",expiration_sent:"Expiration warning sent",comment:"Comment added",archived:"Archived under retention policy",invitation_sent:"Invitation accepted by mail server",invitation_failed:"Invitation email failed",
 manual_sent:"Manual reminder accepted by mail server",manual_failed:"Manual reminder failed",viewed:"Signing page opened",signed:"Signature and consent recorded",
 declined:"Declined",cancelled:"Request cancelled",completed:"All signatures completed",expired:"Signing deadline elapsed",
 ready_sent:"Next signer email accepted by mail server",ready_retry:"Next signer email retry scheduled",ready_failed:"Next signer email failed",ready_skipped:"Next signer notification no longer needed",
 reminder_sent:"Automatic reminder accepted by mail server",reminder_retry:"Automatic reminder retry scheduled",reminder_failed:"Automatic reminder failed",reminder_skipped:"Automatic reminder no longer needed",
 completed_sent:"Completion email accepted by mail server",completed_retry:"Completion email retry scheduled",completed_failed:"Completion email failed",completed_skipped:"Completion email no longer available"
};
async function eventHistory(db,e,all,throughCompletion=false){
 const records=(await db.query("SELECT signer_id,kind,occurred_at,detail FROM legalflow.studio_events WHERE envelope_id=$1 ORDER BY occurred_at,id",[e.id])).rows;
 const events=records.filter(r=>!throughCompletion||new Date(r.occurred_at)<=new Date(e.completed_at)).map(r=>({kind:r.kind,label:eventLabels[r.kind]||(r.kind.includes("_sms_")?r.kind.replace("_sms_"," SMS ").replace("_sent"," accepted by Twilio").replace(/ SMS sent$/," SMS accepted by Twilio").replace(/_/g," "):r.kind),at:r.occurred_at,signerId:r.signer_id,signer:all.find(s=>s.id===r.signer_id)?.display_name,detail:r.detail}));
 const fallback=(kind,at,s)=>{if(at&&!events.some(r=>r.kind===kind&&r.signerId===(s?.id||null)))events.push({kind,label:eventLabels[kind]+" (from stored record)",at,signerId:s?.id||null,signer:s?.display_name});};
 fallback("request_created",e.created_at);
 for(const s of all){fallback("viewed",s.viewed_at,s);fallback("signed",s.signed_at,s);fallback("declined",s.declined_at,s);}
 fallback("completed",e.completed_at);
 if(!throughCompletion&&envelopeStatus(e)==="expired")fallback("expired",e.expires_at);
 return events.sort((a,b)=>new Date(a.at)-new Date(b.at));
}
async function summary(db,e){
  const all=(await db.query("SELECT * FROM legalflow.studio_signers WHERE envelope_id=$1 ORDER BY position",[e.id])).rows;
  return {id:e.id,title:e.title,caseId:e.visible_case_id||null,caseNumber:e.case_number||null,caseLinked:!!e.case_linked,status:envelopeStatus(e),ordered:e.ordered,expiresAt:e.expires_at,createdAt:e.created_at,completedAt:e.completed_at,sourceHash:e.source_hash,completedHash:e.completed_hash,reminderDays:e.reminder_days,notifyNext:e.notify_next,notifyComplete:e.notify_complete,signers:all.map(s=>signerSummary(s,e,all)),scheduledAt:e.scheduled_at,archivedAt:e.archived_at,terminalReason:e.terminal_reason,events:await eventHistory(db,e,all)};
}
export async function workspaceDetail(req,res){
  await accessibleWorkspace(pool,req.user,req.params.id);
  const w=(await pool.query("SELECT "+workspaceCols+workspaceFrom+" WHERE w.id=$1",[req.params.id])).rows[0];
  assert(w,404,"Workspace not found.");
  const scope=caseScope(req.user);
  const [files,envelopes]=await Promise.all([pool.query(filesQuery,[w.id]),pool.query(
    `SELECT e.id,e.title,e.status,e.ordered,e.source_hash,e.completed_hash,e.expires_at,e.created_at,e.completed_at,
      e.reminder_days,e.notify_next,e.notify_complete,e.scheduled_at,e.dispatched_at,e.archived_at,e.terminal_reason,e.case_id IS NOT NULL AS case_linked,c.id AS visible_case_id,c.number AS case_number
      FROM legalflow.studio_envelopes e LEFT JOIN legalflow.cases c ON c.id=e.case_id AND (${scope.sql}) AND c.data->>'deleted' IS DISTINCT FROM 'true'
      WHERE e.workspace_id=$${scope.values.length+1} ORDER BY e.created_at DESC`,[...scope.values,w.id])]);
  res.json({workspace:w,files:files.rows,envelopes:await Promise.all(envelopes.rows.map(e=>summary(pool,e)))});
}
const mimes={"relmm.json":"application/json",pdf:"application/pdf",docx:"application/vnd.openxmlformats-officedocument.wordprocessingml.document",xlsx:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",pptx:"application/vnd.openxmlformats-officedocument.presentationml.presentation"};
async function storeFile(db,wid,user,file){
  assert(file?.buffer?.length,422,"Choose a document.");
  const filename=name.parse(file.originalname); const ext=filename.toLowerCase().endsWith(".relmm.json")?"relmm.json":filename.split(".").pop().toLowerCase();
  assert(Object.hasOwn(mimes,ext),422,"Use PDF, DOCX, XLSX, PPTX or Relmm canvas design.");
  if(ext==="pdf"){
    try{await PDFDocument.load(file.buffer,{updateMetadata:false});}catch{assert(false,422,"Choose a valid PDF.");}
  } else if(ext==="relmm.json"){
    let project;try{project=JSON.parse(file.buffer.toString("utf8"));}catch{assert(false,422,"Invalid Relmm canvas design.");}
    assert(project?.version===1&&["letter","a4"].includes(project.design?.size)&&typeof project.design?.name==="string"&&Array.isArray(project.design?.pages)&&project.design.pages.length>0&&project.design.pages.length<=20,422,"Invalid Relmm canvas design.");
  } else assert(file.buffer.subarray(0,4).equals(Buffer.from([80,75,3,4])),422,"Invalid Office file.");
  const fid=randomUUID();
  await db.query("INSERT INTO legalflow.studio_files(id,workspace_id,name,mime,contents,created_by) VALUES($1,$2,$3,$4,$5,$6)",[fid,wid,filename,mimes[ext],file.buffer,user.id]);
  await db.query("UPDATE legalflow.studio_workspaces SET updated_at=now() WHERE id=$1",[wid]);
  await audit(db,user,"studio.file.saved",fid);
  return fid;
}
export async function saveFile(req,res){
  const fid=await transaction(async db=>{await accessibleWorkspace(db,req.user,req.params.id);return storeFile(db,req.params.id,req.user,req.file);});
  res.status(201).json({id:fid});
}
function sendFile(res,buffer,mime,filename){
  const safe=filename.replace(/[^a-zA-Z0-9 _.-]/g,"_").slice(0,160)||"Document";
  res.set("Cache-Control","no-store").set("X-Content-Type-Options","nosniff").type(mime).set("Content-Disposition",'attachment; filename="'+safe+'"').send(buffer);
}
export async function downloadFile(req,res){
  await accessibleWorkspace(pool,req.user,req.params.id);
  const f=(await pool.query("SELECT name,mime,contents FROM legalflow.studio_files WHERE id=$1 AND workspace_id=$2",[req.params.fileId,req.params.id])).rows[0];
  assert(f,404,"Document not found.");sendFile(res,f.contents,f.mime,f.name);
}

const token = ()=>randomBytes(32).toString("hex");
const hash = v=>createHash("sha256").update(v).digest("hex");
export function validateAssignment(fields,signers){
  const expected=new Set(fields.map(f=>f.name)), assigned=signers.flatMap(s=>s.fields);
  assert(assigned.length===expected.size&&new Set(assigned).size===assigned.length&&assigned.every(f=>expected.has(f)),422,"Assign every unsigned signing field to exactly one signer.");
  assert(signers.every(s=>fields.some(f=>(f.kind??"signature")==="signature"&&s.fields.includes(f.name))),422,"Each signer must have at least one signature field.");
}
export async function sendEnvelope(req,res){
  let raw;try{raw=JSON.parse(req.body.request||"");}catch{assert(false,422,"Invalid signing request.");}
  const data=sendInput.parse(raw);
  assert(req.file?.buffer?.length,422,"Choose a PDF.");
  const source=req.file.buffer, info=await signingFields(source,true);
  validateAssignment(info.fields,data.signers);validateRules(info.fields,data.fieldRules);
  const scheduled=data.scheduledAt?new Date(data.scheduledAt):null;
  assert(!scheduled||(scheduled.getTime()>Date.now()&&scheduled.getTime()<Date.now()+365*86400000),422,"Select a future send time within one year.");
  assert(!data.expirationWarningDays||data.expirationWarningDays<data.expirationDays,422,"Expiration warning must be before the deadline.");
  const eid=randomUUID();
  const {signers,envelope}=await transaction(async db=>{
    await accessibleWorkspace(db,req.user,data.workspaceId);
    if(req.automationItemId){
      const linked=(await db.query("SELECT i.id,i.signing_envelope_id FROM legalflow.automation_items i JOIN legalflow.automation_jobs j ON j.id=i.job_id WHERE i.id=$1 AND j.owner_id=$2 AND i.status='approved' FOR UPDATE OF i",[req.automationItemId,req.user.id])).rows[0];
      assert(linked&&!linked.signing_envelope_id,409,"A signing request already exists for this document.");
    }
    let linkedCase=null;
    if(data.caseId){
      const scope=caseScope(req.user);
      linkedCase=(await db.query(`SELECT c.id,c.client_id,c.number FROM legalflow.cases c WHERE (${scope.sql}) AND c.id=$${scope.values.length+1} AND c.data->>'deleted' IS DISTINCT FROM 'true'`,[...scope.values,data.caseId])).rows[0];
      assert(linkedCase,422,"Select an accessible case for this agreement.");
    }
    const client=linkedCase?.client_id?(await db.query("SELECT data FROM legalflow.clients WHERE id=$1",[linkedCase.client_id])).rows[0]?.data:{};
    const resolved=[];
    for(const [i,s] of data.signers.entries()){
      const {u,address,phone,method,display:signerName}=await resolveContact(db,s);
      assert(!resolved.some(r=>address&&r.email===address),422,"Each signer must have a different email address.");
      assert(!resolved.some(r=>u&&r.userId===u.id),422,"Each company user may sign only once per request.");
      assert(!deliveryChannels(method).includes("sms")||!resolved.some(r=>deliveryChannels(r.deliveryMethod).includes("sms")&&r.phone===phone),422,"Use a different SMS number for each signer.");
      const prefill=pickPrefill(info.fields,data.fieldRules,s.fields,{"client.name":client?.name||client?.company,"client.email":client?.email,"client.phone":client?.phone,"client.address":client?.address,"client.company":client?.company,"case.number":linkedCase?.number,"signer.name":signerName,"signer.email":address,"signer.role":u?.role,"signer.phone":phone||u?.phone,"signer.title":u?.title});
      resolved.push({id:randomUUID(),userId:u?.id||null,email:address,phone,deliveryMethod:method,name:signerName,position:i+1,fields:s.fields,token:token(),prefill});
    }
    const fid=await storeFile(db,data.workspaceId,req.user,{...req.file,originalname:data.title.replace(/\.pdf$/i,"").slice(0,146)+".pdf"});
    let envelope=(await db.query("INSERT INTO legalflow.studio_envelopes(id,workspace_id,file_id,title,created_by,ordered,source_hash,working_pdf,expires_at,reminder_days,notify_next,notify_complete,email_subject,email_message,case_id,client_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,now()+($9::int*interval '1 day'),$10,$11,$12,$13,$14,$15,$16) RETURNING id,title,ordered,expires_at,email_subject,email_message",[eid,data.workspaceId,fid,data.title,req.user.id,data.ordered,digest(source),source,data.expirationDays,data.reminderDays,data.notifyNext,data.notifyComplete,data.emailSubject||null,data.emailMessage||null,linkedCase?.id||null,linkedCase?.client_id||null])).rows[0];
    for(const s of resolved)await db.query("INSERT INTO legalflow.studio_signers(id,envelope_id,user_id,email,display_name,position,field_names,token_hash,next_reminder_at,phone,delivery_method,sms_consent_at,email_delivery,sms_delivery) VALUES($1,$2,$3,$4,$5,$6,$7,$8,CASE WHEN $9::int>0 THEN now()+($9::int*interval '1 day') ELSE NULL END,$10,$11,CASE WHEN $11 IN ('sms','both') THEN now() ELSE NULL END,CASE WHEN $11 IN ('email','both') THEN 'sending' ELSE NULL END,CASE WHEN $11 IN ('sms','both') THEN 'sending' ELSE NULL END)",[s.id,eid,s.userId,s.email,s.name,s.position,JSON.stringify(s.fields),hash(s.token),(!data.ordered||s.position===1)?data.reminderDays:0,s.phone,s.deliveryMethod]);
    const updated=await db.query(`UPDATE legalflow.studio_envelopes SET field_rules=$2,scheduled_at=$3,dispatched_at=CASE WHEN $3::timestamptz IS NULL THEN now() ELSE NULL END,
      expires_at=COALESCE($3::timestamptz,now())+($4::int*interval '1 day'),expiration_warning_days=$5,attach_completed_pdf=$6 WHERE id=$1 RETURNING expires_at`,
      [eid,JSON.stringify(data.fieldRules),scheduled,data.expirationDays,data.expirationWarningDays,data.attachCompletedPdf]);
    envelope={...envelope,...updated.rows[0]};
    for(const r of resolved)await db.query("UPDATE legalflow.studio_signers SET prefill=$2,next_reminder_at=CASE WHEN $3::timestamptz IS NOT NULL AND next_reminder_at IS NOT NULL THEN $3::timestamptz+($4::int*interval '1 day') ELSE next_reminder_at END WHERE id=$1",[r.id,JSON.stringify(r.prefill),scheduled,data.reminderDays]);
    if(linkedCase)await ensureAgreementFolder(db,linkedCase.id);
    if(req.automationItemId)await db.query("UPDATE legalflow.automation_items SET signing_envelope_id=$2 WHERE id=$1",[req.automationItemId,eid]);
    await audit(db,req.user,"studio.envelope.sent",eid);
    await studioEvent(db,eid,null,"request_created");
    if(scheduled)await studioEvent(db,eid,null,"scheduled",scheduled.toISOString());
    else await automaticAgreement(db,"agreement_requested","studio-invite:"+eid,resolved.map(s=>s.userId),{title:"New signing request",body:"An agreement is available to review.",data:{type:"agreement"},channelId:"agreements"});
    return {signers:resolved,envelope};
  });
  if(scheduled)return res.status(201).json({id:eid,sent:0,failed:0,scheduled:true});
  const results=await Promise.all(signers.map(s=>inviteStudioSigner(s,envelope,s.token)));
  res.status(201).json({id:eid,sent:results.filter(Boolean).length,failed:results.filter(v=>!v).length});
}

// Lock the envelope before modifying any signer; completion requests for different
// signers serialize so concurrent signatures never overwrite each other's PDF.
async function lookup(req,db=pool,lock=false,byAccount=false){
  const value=byAccount?req.params.id:req.get("X-Signing-Token")||"";
  if(!byAccount)assert(/^[a-f0-9]{64}$/.test(value),404,"Signing link not found.");
  const query=byAccount?"id=$1 AND user_id=$2":"(token_hash=$1 OR notification_token_hash=$1)";
  const values=byAccount?[value,req.user.id]:[hash(value)];
  let s=(await db.query("SELECT * FROM legalflow.studio_signers WHERE "+query,values)).rows[0];
  assert(s,404,"Signing request not found.");
  const e=(await db.query("SELECT * FROM legalflow.studio_envelopes WHERE id=$1"+(lock?" FOR UPDATE":""),[s.envelope_id])).rows[0];
  assert(e,404,"Signing request not found.");
  // Refresh after acquiring the row lock (another request may have finished).
  const all=(await db.query("SELECT * FROM legalflow.studio_signers WHERE envelope_id=$1 ORDER BY position",[e.id])).rows;
  s=all.find(r=>r.id===s.id);
  if(byAccount) assert(s.user_id===req.user.id,404,"Signing request has been reassigned.");
  if(!byAccount) assert(s.token_hash===hash(value)||s.notification_token_hash===hash(value),404,"Signing link has been replaced.");
  if(!byAccount){
    const expires=e.status==="completed"?new Date(e.completed_at).getTime()+30*86400000:new Date(e.expires_at).getTime();
    assert(expires>Date.now(),410,"This signing link has expired.");
  }
  return {e,s,all};
}
function maySign(e,s,all){
  const state=signerStatus(s,e,all);
  assert(["pending","viewed"].includes(state),409,state==="waiting"?"An earlier signer must finish first.":"This request is no longer open for signing.");
}
async function pendingPdf(db,e,all){
  if(!all.some(s=>s.signed_at)) return e.working_pdf;
  const source=(await db.query("SELECT contents FROM legalflow.studio_files WHERE id=$1 AND workspace_id=$2",[e.file_id,e.workspace_id])).rows[0]?.contents;
  assert(source&&digest(source)===e.source_hash,409,"The original document could not be verified. Ask the office to review this request.");
  return Buffer.from(await preparePendingPdf(source,e.working_pdf));
}
async function signerView(req,res,account){
  const {e,s,all}=await lookup(req,pool,false,account);
  const state=signerStatus(s,e,all);
  const status=envelopeStatus(e);
  if(["pending","viewed","waiting"].includes(state)){
    await transaction(async db=>{
      const locked=(await db.query("SELECT status,expires_at FROM legalflow.studio_envelopes WHERE id=$1 FOR UPDATE",[e.id])).rows[0];
      if(!locked||envelopeStatus(locked)!=="pending")return;
      const changed=await db.query("UPDATE legalflow.studio_signers SET viewed_at=now() WHERE id=$1 AND viewed_at IS NULL AND signed_at IS NULL RETURNING id",[s.id]);
      if(changed.rowCount)await studioEvent(db,e.id,s.id,"viewed");
    });
  }
  const canView=["pending","viewed","waiting","signed"].includes(state)&&["pending","completed"].includes(status);
  let pageCount=0,fields=[];
  if(canView){
    const bytes=status==="pending"?await pendingPdf(pool,e,all):e.working_pdf;
    const doc=await PDFDocument.load(bytes,{updateMetadata:false});pageCount=doc.getPageCount();
    if(!s.signed_at&&status==="pending")fields=(await signingFields(bytes,true)).fields.filter(f=>s.field_names.includes(f.name)).map(f=>({...f,rule:e.field_rules?.[f.name]||{required:true},prefill:s.prefill?.[f.name]}));
  }
  res.set("Cache-Control","no-store").json({id:s.id,title:e.title,status:state,requestStatus:status,recipientEmail:s.email||"",recipientPhone:s.phone,name:s.display_name,position:s.position,signerCount:all.length,expiresAt:e.expires_at,createdAt:e.created_at,pageCount,fields,canSign:["pending","viewed"].includes(state),canView,canDownload:status==="completed",canDownloadCertificate:status==="completed",pdfVersion:all.filter(p=>p.signed_at).length,draft:["pending","viewed"].includes(state)?s.draft:null,terminalReason:e.terminal_reason});
}
async function signerPdf(req,res,account){
  const {e,s,all}=await lookup(req,pool,false,account);
  assert(["pending","completed"].includes(envelopeStatus(e))&&["pending","viewed","waiting","signed"].includes(signerStatus(s,e,all)),403,"Document unavailable.");
  sendFile(res,e.status==="pending"?await pendingPdf(pool,e,all):e.working_pdf,"application/pdf",e.title+(e.status==="completed"?" - signed":"")+".pdf");
}
async function finish(req,res,account){
  const data=completion.parse(req.body);
  assert(!!data.signature!==!!data.typedSignature,422,"Choose a signature image or typed signature.");
  const png=data.signature?signaturePng(data.signature):null;
  await transaction(async db=>{
    const {e,s,all}=await lookup(req,db,true,account);maySign(e,s,all);
    const current=await pendingPdf(db,e,all);
    const signedAt=new Date((await db.query("SELECT now() AS signed_at")).rows[0].signed_at);
    const assigned=(await signingFields(current,true)).fields.filter(f=>s.field_names.includes(f.name));
    const initials=assigned.some(f=>f.kind==="initials")?data.initials:null;
    assert(!assigned.some(f=>f.kind==="initials")||initials,422,"Enter your initials.");
    const values=validateValues(assigned,e.field_rules||{},data.values,s.prefill||{});
    const result=Buffer.from(await completePdf(current,png,s.field_names,{name:data.name,initials,signedAt,values,typedSignature:data.typedSignature,signatureStyle:data.signatureStyle}));
    const checksum=digest(result), done=all.every(p=>p.id===s.id||p.signed_at);
    await db.query("UPDATE legalflow.studio_signers SET signed_at=$4,consent_at=$4,signer_name=$2,signed_hash=$3,initials=$5,authentication_method=$6,next_reminder_at=NULL WHERE id=$1",[s.id,data.name,checksum,signedAt,initials,account?"Authenticated company account":s.delivery_method==="email"?"Private email signing link":s.delivery_method==="sms"?"Private signing link (SMS delivery selected)":"Private signing link (email and SMS delivery selected)"]);
    await db.query("UPDATE legalflow.studio_signers SET draft=NULL,signed_ip=$2,signed_agent=$3 WHERE id=$1",[s.id,String(req.ip||"").slice(0,100),String(req.get("User-Agent")||"").slice(0,600)]);
    await db.query("UPDATE legalflow.studio_envelopes SET working_pdf=$2,status=$3,completed_hash=$4,completed_at=CASE WHEN $3='completed' THEN now() ELSE NULL END WHERE id=$1",[e.id,result,done?"completed":"pending",done?checksum:null]);
    await audit(db,req.user||null,"studio.signer.signed",s.id);
    await studioEvent(db,e.id,s.id,"signed");
    if(done){
      await audit(db,req.user||null,"studio.envelope.completed",e.id);
      await studioEvent(db,e.id,null,"completed");
      await archiveCompletedAgreement(db,e.id);
      await automaticAgreement(db,"agreement_completed","studio-completed:"+e.id,all.map(s=>s.user_id),{title:"Agreement completed",body:"Your signed agreement is available.",data:{type:"agreement"},channelId:"agreements"});
      if(e.notify_complete)for(const signer of all)await enqueueStudioMail(db,e.id,signer.id,"completed");
    }else if(e.ordered){
      const next=all.find(p=>p.id!==s.id&&!p.signed_at);
      if(next){
        if(e.reminder_days>0)await db.query("UPDATE legalflow.studio_signers SET next_reminder_at=now()+($2::int*interval '1 day') WHERE id=$1",[next.id,e.reminder_days]);
        if(e.notify_next)await enqueueStudioMail(db,e.id,next.id,"ready");
        await automaticAgreement(db,"agreement_ready","studio-ready:"+next.id,[next.user_id],{title:"Your turn to sign",body:"An agreement is ready for your signature.",data:{type:"agreement"},channelId:"agreements"});
      }
    }
  });
  res.json({ok:true});
}
async function decline(req,res,account){
  await transaction(async db=>{
    const {e,s}=await lookup(req,db,true,account);
    const reason=z.string().trim().max(1000).default("No reason provided (legacy client)").parse(req.body?.reason);
    assert(reason,422,"Enter a decline reason.");
    assert(envelopeStatus(e)==="pending"&&!s.signed_at&&!s.declined_at,409,"This request is no longer open.");
    await db.query("UPDATE legalflow.studio_signers SET declined_at=now(),draft=NULL WHERE id=$1",[s.id]);
    await db.query("UPDATE legalflow.studio_envelopes SET status='declined',terminal_reason=$2,terminal_at=now() WHERE id=$1",[e.id,reason]);
    await audit(db,req.user||null,"studio.signer.declined",s.id);
    await studioEvent(db,e.id,s.id,"declined",reason);
    await db.query("UPDATE legalflow.studio_signers SET draft=NULL WHERE envelope_id=$1",[e.id]);
    await enqueueStudioMail(db,e.id,s.id,"declined");
  });res.json({ok:true});
}
export const publicView=(req,res)=>signerView(req,res,false);
export const publicPdf=(req,res)=>signerPdf(req,res,false);
export const publicComplete=(req,res)=>finish(req,res,false);
export const publicDecline=(req,res)=>decline(req,res,false);
export const accountView=(req,res)=>signerView(req,res,true);
export const accountPdf=(req,res)=>signerPdf(req,res,true);
export const accountComplete=(req,res)=>finish(req,res,true);
export const accountDecline=(req,res)=>decline(req,res,true);
export async function inbox(req,res){
  const rows=(await pool.query(`SELECT s.id,s.position,s.email,s.phone,s.signed_at,s.declined_at,s.viewed_at,e.status,e.title,e.expires_at,e.created_at,e.ordered,e.scheduled_at,e.dispatched_at,e.id AS eid,
    EXISTS(SELECT 1 FROM legalflow.studio_signers p WHERE p.envelope_id=e.id AND p.position<s.position AND p.signed_at IS NULL) AS blocked
    FROM legalflow.studio_signers s JOIN legalflow.studio_envelopes e ON e.id=s.envelope_id WHERE s.user_id=$1 ORDER BY e.created_at DESC`,[req.user.id])).rows;
  res.json({requests:rows.map(r=>({id:r.id,title:r.title,status:r.signed_at?"signed":r.declined_at?"declined":envelopeStatus(r)!=="pending"?envelopeStatus(r):r.ordered&&r.blocked?"waiting":r.viewed_at?"viewed":"pending",recipientEmail:r.email||"",recipientPhone:r.phone,expiresAt:r.expires_at,createdAt:r.created_at,requestStatus:envelopeStatus(r)}))});
}
export async function finalPdf(req,res){
  await accessibleEnvelope(pool,req.user,req.params.id);
  const e=(await pool.query("SELECT * FROM legalflow.studio_envelopes WHERE id=$1 AND status='completed'",[req.params.id])).rows[0];
  assert(e,404,"Completed PDF not found.");sendFile(res,e.working_pdf,"application/pdf",e.title+" - signed.pdf");
}
export async function cancel(req,res){
  const reason=z.string().trim().max(1000).default("No reason provided (legacy client)").parse(req.body?.reason);
  assert(reason,422,"Enter a cancellation reason.");
  await transaction(async db=>{
    await accessibleEnvelope(db,req.user,req.params.id);
    const result=await db.query("UPDATE legalflow.studio_envelopes SET status='cancelled',terminal_at=now(),terminal_reason=$2 WHERE id=$1 AND status='pending' RETURNING id",[req.params.id,reason]);
    assert(result.rows.length,409,"Request is no longer pending.");await audit(db,req.user,"studio.envelope.cancelled",req.params.id);await studioEvent(db,req.params.id,null,"cancelled",reason);
    const rows=(await db.query("UPDATE legalflow.studio_signers SET draft=NULL WHERE envelope_id=$1 RETURNING id",[req.params.id])).rows;
    for(const r of rows)await enqueueStudioMail(db,req.params.id,r.id,"cancelled");
  });res.json({ok:true});
}
export async function remind(req,res){
  await accessibleEnvelope(pool,req.user,req.params.id);
  const t=token();
  const {s,e}=await transaction(async db=>{
    let s=(await db.query("SELECT * FROM legalflow.studio_signers WHERE id=$1 AND envelope_id=$2",[req.params.signerId,req.params.id])).rows[0];
    assert(s,404,"Signer not found.");
    const e=(await db.query("SELECT * FROM legalflow.studio_envelopes WHERE id=$1 FOR UPDATE",[s.envelope_id])).rows[0];
    s=(await db.query("SELECT * FROM legalflow.studio_signers WHERE id=$1",[s.id])).rows[0];
    assert(envelopeStatus(e)==="pending"&&!s.signed_at&&!s.declined_at,409,"Request is no longer open.");
    checkChannels(s.delivery_method);
    await db.query("UPDATE legalflow.studio_signers SET token_hash=$2,notification_token_hash=NULL,delivery='sending',email_delivery=CASE WHEN delivery_method IN ('email','both') THEN 'sending' ELSE NULL END,sms_delivery=CASE WHEN delivery_method IN ('sms','both') THEN 'sending' ELSE NULL END WHERE id=$1",[s.id,hash(t)]);
    await audit(db,req.user,"studio.signer.reminder",s.id);return {s,e};
  });
  const ok=await inviteStudioSigner(s,e,t,"manual");
  res.json({sent:ok});
}

async function certificate(req,res,account){
 const {e,all}=await lookup(req,pool,false,account);
 assert(e.status==="completed",403,"Certificate is not available until all signers finish.");
 sendFile(res,await completionCertificate(e,all,await eventHistory(pool,e,all,true)),"application/pdf",e.title+" - certificate.pdf");
}
export const publicCertificate=(req,res)=>certificate(req,res,false);
export const accountCertificate=(req,res)=>certificate(req,res,true);
export async function officeCertificate(req,res){
 await accessibleEnvelope(pool,req.user,req.params.id);
 const e=(await pool.query("SELECT * FROM legalflow.studio_envelopes WHERE id=$1 AND status='completed'",[req.params.id])).rows[0];
 assert(e,404,"Completed request not found.");
 const all=(await pool.query("SELECT * FROM legalflow.studio_signers WHERE envelope_id=$1 ORDER BY position",[e.id])).rows;
 sendFile(res,await completionCertificate(e,all,await eventHistory(pool,e,all,true)),"application/pdf",e.title+" - certificate.pdf");
}
export async function createTemplate(req,res){
 let raw;try{raw=JSON.parse(req.body.request||"");}catch{assert(false,422,"Invalid template.");}
 const data=templateInput.parse(raw);
 assert(req.file?.buffer?.length,422,"Choose a PDF.");
 const info=await signingFields(req.file.buffer,true);
 validateAssignment(info.fields,data.roles);validateRules(info.fields,data.fieldRules);
 assert(new Set(data.roles.map(r=>r.name.toLowerCase())).size===data.roles.length,422,"Use unique template role names.");
 const {name,title,roles,...settings}=data, tid=randomUUID();
 await transaction(async db=>{
  if(req.params.id){
   const updated=await db.query("UPDATE legalflow.studio_templates SET name=$2,title=$3,contents=$4,roles=$5,settings=$6 WHERE id=$1 RETURNING id",[req.params.id,name,title,req.file.buffer,JSON.stringify(roles),JSON.stringify(settings)]);
   assert(updated.rowCount,404,"Template not found.");await audit(db,req.user,"studio.template.updated",req.params.id);return;
  }
  await db.query("INSERT INTO legalflow.studio_templates(id,name,contents,title,roles,settings,created_by) VALUES($1,$2,$3,$4,$5,$6,$7)",[tid,name,req.file.buffer,title,JSON.stringify(roles),JSON.stringify(settings),req.user.id]);
  await audit(db,req.user,"studio.template.created",tid);
 });
 res.status(req.params.id?200:201).json({id:req.params.id||tid});
}
export async function listTemplates(req,res){
 const rows=(await pool.query("SELECT id,name,title,roles,settings,created_at AS \"createdAt\" FROM legalflow.studio_templates ORDER BY created_at DESC")).rows;
 res.json({templates:rows});
}
export async function templateDetail(req,res){
 const t=(await pool.query("SELECT id,name,title,roles,settings,contents FROM legalflow.studio_templates WHERE id=$1",[req.params.id])).rows[0];
 assert(t,404,"Template not found.");
 const info=await signingFields(t.contents,true);
 res.set("Cache-Control","no-store").json({id:t.id,name:t.name,title:t.title,roles:t.roles,settings:t.settings,fields:info.fields.map(f=>({name:f.name,page:f.page+1,kind:f.kind})),fieldRules:t.settings.fieldRules||{}});
}
export async function templatePdf(req,res){
 const t=(await pool.query("SELECT name,contents FROM legalflow.studio_templates WHERE id=$1",[req.params.id])).rows[0];
 assert(t,404,"Template not found.");
 sendFile(res,t.contents,"application/pdf",t.name+".pdf");
}
export async function deleteTemplate(req,res){
 await transaction(async db=>{
  const t=await db.query("DELETE FROM legalflow.studio_templates WHERE id=$1 RETURNING id",[req.params.id]);
  assert(t.rowCount,404,"Template not found.");await audit(db,req.user,"studio.template.deleted",req.params.id);
 });
 res.json({ok:true});
}

function agreementProfileMember(req){
 const member=req.params.member==="me"?req.user.id:id.parse(req.params.member);
 assert(member===req.user.id||canManageAgreements(req.user),403,"Private agreement access required.");
 return member;
}
export async function profileAgreements(req,res){
 const member=agreementProfileMember(req);
 const ws=workspaceScope(req.user,"w",2);
 const rows=(await pool.query(`SELECT e.id,e.title,e.completed_at AS "completedAt",w.name AS "workspaceName",c.number AS "caseNumber",
 octet_length(e.working_pdf) AS bytes FROM legalflow.studio_envelopes e
 JOIN legalflow.studio_workspaces w ON w.id=e.workspace_id LEFT JOIN legalflow.cases c ON c.id=e.case_id
 WHERE e.status='completed' AND (${member===req.user.id?'TRUE':ws.sql}) AND EXISTS(SELECT 1 FROM legalflow.studio_signers s WHERE s.envelope_id=e.id AND s.user_id=$1 AND s.signed_at IS NOT NULL)
 ORDER BY e.completed_at DESC,e.id`,[member,...(member===req.user.id?[]:ws.values)])).rows;
 res.set("Cache-Control","private, no-store").json({agreements:rows});
}
async function profileAgreement(req,res,certificate){
 const member=agreementProfileMember(req);
 if(member!==req.user.id)await accessibleEnvelope(pool,req.user,req.params.id);
 assert((await pool.query(`SELECT 1 FROM legalflow.studio_signers s JOIN legalflow.studio_envelopes e ON e.id=s.envelope_id
 WHERE s.user_id=$1 AND s.envelope_id=$2 AND s.signed_at IS NOT NULL AND e.status='completed'`,[member,req.params.id])).rowCount,404,"Agreement not found for this profile.");
 const e=await readCompletedAgreement(pool,req.params.id);
 if(certificate){
  const all=(await pool.query("SELECT * FROM legalflow.studio_signers WHERE envelope_id=$1 ORDER BY position",[e.id])).rows;
  sendFile(res,await completionCertificate(e,all,await eventHistory(pool,e,all,true)),"application/pdf",e.title+" - certificate.pdf");
 }else sendFile(res,e.working_pdf,"application/pdf",e.title.replace(/\.pdf$/i,"")+" - signed.pdf");
}
export const profileAgreementPdf=(req,res)=>profileAgreement(req,res,false);
export const profileAgreementCertificate=(req,res)=>profileAgreement(req,res,true);

export async function workspacePolicy(req,res){
 const w=await accessibleWorkspace(pool,req.user,req.params.id);assert(req.user.role==="owner",403,"Only the owner can change workspace policies.");
 const v=z.object({restricted:z.boolean(),members:z.array(id).max(500),retentionDays:z.number().int().min(0).max(3650)}).strict().parse(req.body);
 await transaction(async db=>{const members=[...new Set(v.members)];const count=(await db.query("SELECT id FROM legalflow.users WHERE id=ANY($1::text[]) AND role IN ('owner','staff','manager') AND status='Active' AND deleted_at IS NULL",[members])).rowCount;assert(count===members.length,422,"Select active office users only.");await db.query("UPDATE legalflow.studio_workspaces SET restricted=$2,retention_days=$3 WHERE id=$1",[w.id,v.restricted,v.retentionDays]);await db.query("DELETE FROM legalflow.studio_workspace_members WHERE workspace_id=$1",[w.id]);for(const member of members)await db.query("INSERT INTO legalflow.studio_workspace_members(workspace_id,user_id) VALUES($1,$2)",[w.id,member]);await audit(db,req.user,"studio.workspace.policy",w.id);});res.json({ok:true});
}
export async function getWorkspacePolicy(req,res){
 const w=await accessibleWorkspace(pool,req.user,req.params.id);assert(req.user.role==="owner",403,"Only the owner can change workspace policies.");
 const members=(await pool.query("SELECT user_id FROM legalflow.studio_workspace_members WHERE workspace_id=$1",[w.id])).rows.map(r=>r.user_id);res.json({restricted:w.restricted,retentionDays:w.retention_days,members,creator:w.created_by});
}
export async function correctSigner(req,res){
 const v=contactInput.parse(req.body);
 await transaction(async db=>{
  await accessibleEnvelope(db,req.user,req.params.id);
  const e=(await db.query("SELECT * FROM legalflow.studio_envelopes WHERE id=$1 FOR UPDATE",[req.params.id])).rows[0];assert(e,404,"Agreement not found.");assert(["pending","scheduled"].includes(envelopeStatus(e)),409,"Only active requests can be corrected.");
  const s=(await db.query("SELECT * FROM legalflow.studio_signers WHERE envelope_id=$1 AND id=$2",[e.id,req.params.signerId])).rows[0];assert(s&&!s.signed_at&&!s.declined_at,409,"A completed signer cannot be corrected.");
  const {u,address:addr,phone,method,display}=await resolveContact(db,v);
  assert(!(await db.query("SELECT 1 FROM legalflow.studio_signers WHERE envelope_id=$1 AND id<>$2 AND (($3::text IS NOT NULL AND email=$3) OR ($4::text IS NOT NULL AND user_id=$4) OR ($5::text IS NOT NULL AND $6 IN ('sms','both') AND phone=$5 AND delivery_method IN ('sms','both')))",[e.id,s.id,addr,u?.id||null,phone,method])).rowCount,422,"Recipient account, email or SMS number already exists.");
  const pref={...s.prefill};for(const field of s.field_names){const source=e.field_rules?.[field]?.source;if(source?.startsWith("signer.")){const value=({"signer.name":display,"signer.email":addr,"signer.role":u?.role,"signer.phone":phone||u?.phone,"signer.title":u?.title})[source];assert(value,422,"The corrected signer does not have the required account information.");pref[field]=value;}}
  await db.query("UPDATE legalflow.studio_signers SET user_id=$2,email=$3,display_name=$4,token_hash=$5,notification_token_hash=NULL,viewed_at=NULL,draft=NULL,delivery='sending',prefill=$6,identity_version=identity_version+1,phone=$7,delivery_method=$8,sms_consent_at=CASE WHEN $8 IN ('sms','both') THEN now() ELSE NULL END,email_delivery=CASE WHEN $8 IN ('email','both') THEN 'sending' ELSE NULL END,sms_delivery=CASE WHEN $8 IN ('sms','both') THEN 'sending' ELSE NULL END WHERE id=$1",[s.id,u?.id||null,addr,display,hash(token()),JSON.stringify(pref),phone,method]);
  await db.query("UPDATE legalflow.studio_mail_jobs SET state='skipped' WHERE signer_id=$1 AND state='pending'",[s.id]);
  await audit(db,req.user,"studio.signer.corrected",s.id);await studioEvent(db,e.id,s.id,"corrected","Recipient contact updated ("+s.delivery_method+" to "+method+"); previous link revoked");
  if(envelopeStatus(e)==="pending"){await enqueueStudioMail(db,e.id,s.id,"invitation","correction:"+randomUUID());await automaticAgreement(db,"agreement_requested","studio-corrected:"+s.id+":"+(Number(s.identity_version)+1),[u?.id],{title:"New signing request",body:"An agreement is available to review.",data:{type:"agreement"},channelId:"agreements"});}
 });res.json({ok:true});
}
export async function duplicateAgreement(req,res){
 await accessibleEnvelope(pool,req.user,req.params.id);const e=(await pool.query("SELECT e.*,f.contents FROM legalflow.studio_envelopes e JOIN legalflow.studio_files f ON f.id=e.file_id WHERE e.id=$1",[req.params.id])).rows[0];assert(e&&digest(e.contents)===e.source_hash,409,"The original agreement cannot be verified.");
 const fields=await signingFields(e.contents,true),recipients=(await pool.query("SELECT field_names FROM legalflow.studio_signers WHERE envelope_id=$1 ORDER BY position",[e.id])).rows;
 res.json({id:e.id,name:"Copy of "+e.title,title:("Copy of "+e.title).slice(0,150),roles:recipients.map((r,i)=>({name:"Signer "+(i+1),fields:r.field_names})),fieldRules:e.field_rules,settings:{ordered:e.ordered,expirationDays:7,reminderDays:e.reminder_days,notifyNext:e.notify_next,notifyComplete:e.notify_complete,expirationWarningDays:0,attachCompletedPdf:e.attach_completed_pdf,emailSubject:"",emailMessage:""},fields:fields.fields.map(f=>({name:f.name,page:f.page+1,kind:f.kind}))});
}
export async function originalAgreement(req,res){
 await accessibleEnvelope(pool,req.user,req.params.id);const e=(await pool.query("SELECT e.title,e.source_hash,f.contents FROM legalflow.studio_envelopes e JOIN legalflow.studio_files f ON f.id=e.file_id WHERE e.id=$1",[req.params.id])).rows[0];assert(e&&digest(e.contents)===e.source_hash,409,"The original agreement cannot be verified.");sendFile(res,e.contents,"application/pdf",e.title+".pdf");
}
async function saveDraft(req,res,account){
 const d=draftSchema.parse(req.body);if(d.signature)signaturePng(d.signature);
 await transaction(async db=>{const {e,s,all}=await lookup(req,db,true,account);maySign(e,s,all);const allowed=new Set(s.field_names);assert(Object.keys(d.values).every(k=>allowed.has(k)),422,"Field is not assigned to you.");await db.query("UPDATE legalflow.studio_signers SET draft=$2 WHERE id=$1",[s.id,JSON.stringify(d)]);});res.json({ok:true});
}
export const publicDraft=(req,res)=>saveDraft(req,res,false);
export const accountDraft=(req,res)=>saveDraft(req,res,true);
async function thread(req,res,account,office=false){
 const post=req.method==="POST",message=post?z.string().trim().min(1).max(2000).parse(req.body?.message):null;
 const rows=await transaction(async db=>{
  let e,s;
  if(office){await accessibleEnvelope(db,req.user,req.params.id);e=(await db.query("SELECT * FROM legalflow.studio_envelopes WHERE id=$1 FOR UPDATE",[req.params.id])).rows[0];s=(await db.query("SELECT * FROM legalflow.studio_signers WHERE id=$1 AND envelope_id=$2",[req.params.signerId,e.id])).rows[0];assert(s,404,"Signer not found.");}
  else{({e,s}=await lookup(req,db,true,account));assert(["pending","completed"].includes(envelopeStatus(e)),403,"Comments are unavailable.");}
  if(post){assert(envelopeStatus(e)==="pending",409,"Comments are read-only after signing closes.");await db.query("INSERT INTO legalflow.studio_comments(id,envelope_id,signer_id,author_kind,author_name,message,identity_version) VALUES($1,$2,$3,$4,$5,$6,$7)",[randomUUID(),e.id,s.id,office?"office":"signer",office?req.user.name:s.display_name,message,s.identity_version]);await studioEvent(db,e.id,s.id,"comment");}
  return (await db.query('SELECT id,author_kind AS "authorKind",author_name AS "authorName",message,created_at AS "createdAt" FROM legalflow.studio_comments WHERE envelope_id=$1 AND signer_id=$2 AND ($3::boolean OR identity_version=$4) ORDER BY created_at,id LIMIT 500',[e.id,s.id,office,s.identity_version])).rows;
 });res.set("Cache-Control","no-store").json({comments:rows});
}
export const publicComments=(req,res)=>thread(req,res,false);
export const accountComments=(req,res)=>thread(req,res,true);
export const officeComments=(req,res)=>thread(req,res,true,true);
