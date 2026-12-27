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

export function studioAccess(req, _res, next) {
  permit(req.user, "document_studio.manage");
  assert(["owner","manager","staff"].includes(req.user.role),403,"Office access required.");
  next();
}
const id = z.string().trim().min(1).max(128);
const name = z.string().trim().min(1).max(150).refine(v=>!/[\x00-\x1f\x7f]/.test(v),"Invalid name");
const email = z.string().trim().email().max(254).transform(v=>v.toLowerCase());
const workspaceInput = z.object({name,clientId:id.nullable().optional(),caseId:id.nullable().optional()}).strict();
const signerInput = z.object({userId:id.optional(),email:email.optional(),name:name.optional(),fields:z.array(name).min(1).max(100)}).strict()
  .refine(s=>!!s.userId !== !!s.email,"Choose an account or enter an email.");
const settingsSchema=z.object({
  ordered:z.boolean(),expirationDays:z.number().int().min(1).max(90).default(7),
  reminderDays:z.number().int().min(0).max(30).default(0),
  notifyNext:z.boolean().default(true),notifyComplete:z.boolean().default(true),
  emailSubject:z.string().trim().max(150).refine(v=>!/[\x00-\x1f\x7f]/.test(v),"Invalid email subject").default(""),
  emailMessage:z.string().trim().max(2000).default("")
}).strict();
const sendInput=settingsSchema.extend({workspaceId:id,title:name,signers:z.array(signerInput).min(1).max(10)}).strict();
const completion=z.object({name:z.string().trim().min(2).max(120).refine(v=>!/[\x00-\x1f\x7f]/.test(v),"Invalid signer name"),consent:z.literal(true),signature:z.string().max(850000),initials:z.string().trim().min(1).max(12).refine(v=>!/[\x00-\x1f\x7f]/.test(v),"Invalid initials").optional()}).strict();
const templateInput=settingsSchema.extend({name,title:name,roles:z.array(z.object({name,fields:z.array(name).min(1).max(100)}).strict()).min(1).max(10)}).strict();
const workspaceCols = `w.id,w.name,w.client_id AS "clientId",w.case_id AS "caseId",cl.data->>'name' AS "clientName",c.number AS "caseNumber",w.created_at AS "createdAt",w.updated_at AS "updatedAt",
 (SELECT count(*)::int FROM legalflow.studio_files f WHERE f.workspace_id=w.id) AS "fileCount",
 (SELECT count(*)::int FROM legalflow.studio_envelopes e WHERE e.workspace_id=w.id AND e.status='pending' AND e.expires_at>now()) AS "pendingCount"`;
const workspaceFrom = " FROM legalflow.studio_workspaces w LEFT JOIN legalflow.clients cl ON cl.id=w.client_id LEFT JOIN legalflow.cases c ON c.id=w.case_id";
async function workspaceExists(db, wid) {
  assert((await db.query("SELECT id FROM legalflow.studio_workspaces WHERE id=$1",[wid])).rows.length,404,"Workspace not found.");
}
export async function listWorkspaces(req,res) {
  const rows=(await pool.query("SELECT "+workspaceCols+workspaceFrom+" ORDER BY w.updated_at DESC")).rows;
  res.json({workspaces:rows});
}
export async function options(req,res) {
  const scope=caseScope(req.user);
  const cases=(await pool.query(`SELECT c.id,c.number,c.client_id AS "clientId" FROM legalflow.cases c WHERE ${scope.sql} AND c.data->>'deleted' IS DISTINCT FROM 'true' ORDER BY c.number`,scope.values)).rows;
  const clients=(await pool.query(`SELECT id,COALESCE(data->>'name',data->>'company',id) AS name FROM legalflow.clients WHERE data->>'deleted' IS DISTINCT FROM 'true' AND ($1::boolean OR id=ANY($2::text[])) ORDER BY name`,[can(req.user,"cases.view_all"),[...new Set(cases.map(c=>c.clientId))]])).rows;
  const users=(await pool.query("SELECT id,name,email,role,role_profile AS \"roleProfile\" FROM legalflow.users WHERE status='Active' AND deleted_at IS NULL AND role<>'customer' AND email IS NOT NULL AND email<>'' ORDER BY role,name")).rows;
  res.json({clients,cases,users});
}
export async function createWorkspace(req,res) {
  const data=workspaceInput.parse(req.body);
  let clientId=data.clientId||null,caseId=data.caseId||null;
  const wid=randomUUID();
  await transaction(async db=>{
    if(caseId){
      const scope=caseScope(req.user);
      const c=(await db.query(`SELECT c.client_id FROM legalflow.cases c WHERE ${scope.sql} AND c.id=$${scope.values.length+1} AND c.data->>'deleted' IS DISTINCT FROM 'true'`,[...scope.values,caseId])).rows[0];
      assert(c,422,"Select an accessible case.");
      assert(!clientId||clientId===c.client_id,422,"Case does not belong to the selected client.");
      clientId=c.client_id;
    }
    if(clientId){
      const scope=caseScope(req.user);
      const c=(await db.query(`SELECT id FROM legalflow.clients WHERE id=$${scope.values.length+1} AND data->>'deleted' IS DISTINCT FROM 'true' AND (${can(req.user,"cases.view_all")?"TRUE":`EXISTS(SELECT 1 FROM legalflow.cases c WHERE c.client_id=clients.id AND ${scope.sql})`})`,[...scope.values,clientId])).rows[0];
      assert(c,422,"Select an accessible client.");
    }
    await db.query("INSERT INTO legalflow.studio_workspaces(id,name,client_id,case_id,created_by) VALUES($1,$2,$3,$4,$5)",[wid,data.name,clientId,caseId,req.user.id]);
    if(caseId)await ensureAgreementFolder(db,caseId);
    await audit(db,req.user,"studio.workspace.created",wid);
  });
  res.status(201).json({id:wid});
}
const filesQuery = `SELECT id,name,mime,created_at AS "createdAt",octet_length(contents) AS bytes FROM legalflow.studio_files WHERE workspace_id=$1 ORDER BY created_at DESC`;
const envelopeStatus = row=>row.status==="pending"&&new Date(row.expires_at).getTime()<=Date.now()?"expired":row.status;
const signerStatus=(s,e,all)=>{
  if(s.signed_at)return "signed";
  if(s.declined_at)return "declined";
  const st=envelopeStatus(e);
  if(st!=="pending")return st;
  if(e.ordered&&all.some(p=>p.position<s.position&&!p.signed_at))return "waiting";
  return s.viewed_at?"viewed":"pending";
};
const signerSummary=(s,e,all)=>({id:s.id,name:s.display_name,email:s.email,position:s.position,status:signerStatus(s,e,all),delivery:s.delivery,fields:s.field_names,viewedAt:s.viewed_at,signedAt:s.signed_at,consentAt:s.consent_at,signerName:s.signer_name,signedHash:s.signed_hash,initials:s.initials,authenticationMethod:s.authentication_method,nextReminderAt:s.next_reminder_at});
const eventLabels={
 request_created:"Signing request created",invitation_sent:"Invitation accepted by mail server",invitation_failed:"Invitation email failed",
 manual_sent:"Manual reminder accepted by mail server",manual_failed:"Manual reminder failed",viewed:"Signing page opened",signed:"Signature and consent recorded",
 declined:"Declined",cancelled:"Request cancelled",completed:"All signatures completed",expired:"Signing deadline elapsed",
 ready_sent:"Next signer email accepted by mail server",ready_retry:"Next signer email retry scheduled",ready_failed:"Next signer email failed",ready_skipped:"Next signer notification no longer needed",
 reminder_sent:"Automatic reminder accepted by mail server",reminder_retry:"Automatic reminder retry scheduled",reminder_failed:"Automatic reminder failed",reminder_skipped:"Automatic reminder no longer needed",
 completed_sent:"Completion email accepted by mail server",completed_retry:"Completion email retry scheduled",completed_failed:"Completion email failed",completed_skipped:"Completion email no longer available"
};
async function eventHistory(db,e,all,throughCompletion=false){
 const records=(await db.query("SELECT signer_id,kind,occurred_at,detail FROM legalflow.studio_events WHERE envelope_id=$1 ORDER BY occurred_at,id",[e.id])).rows;
 const events=records.filter(r=>!throughCompletion||new Date(r.occurred_at)<=new Date(e.completed_at)).map(r=>({kind:r.kind,label:eventLabels[r.kind]||r.kind,at:r.occurred_at,signerId:r.signer_id,signer:all.find(s=>s.id===r.signer_id)?.display_name,detail:r.detail}));
 const fallback=(kind,at,s)=>{if(at&&!events.some(r=>r.kind===kind&&r.signerId===(s?.id||null)))events.push({kind,label:eventLabels[kind]+" (from stored record)",at,signerId:s?.id||null,signer:s?.display_name});};
 fallback("request_created",e.created_at);
 for(const s of all){fallback("viewed",s.viewed_at,s);fallback("signed",s.signed_at,s);fallback("declined",s.declined_at,s);}
 fallback("completed",e.completed_at);
 if(!throughCompletion&&envelopeStatus(e)==="expired")fallback("expired",e.expires_at);
 return events.sort((a,b)=>new Date(a.at)-new Date(b.at));
}
async function summary(db,e){
  const all=(await db.query("SELECT * FROM legalflow.studio_signers WHERE envelope_id=$1 ORDER BY position",[e.id])).rows;
  return {id:e.id,title:e.title,status:envelopeStatus(e),ordered:e.ordered,expiresAt:e.expires_at,createdAt:e.created_at,completedAt:e.completed_at,sourceHash:e.source_hash,completedHash:e.completed_hash,reminderDays:e.reminder_days,notifyNext:e.notify_next,notifyComplete:e.notify_complete,signers:all.map(s=>signerSummary(s,e,all)),events:await eventHistory(db,e,all)};
}
export async function workspaceDetail(req,res){
  const w=(await pool.query("SELECT "+workspaceCols+workspaceFrom+" WHERE w.id=$1",[req.params.id])).rows[0];
  assert(w,404,"Workspace not found.");
  const [files,envelopes]=await Promise.all([pool.query(filesQuery,[w.id]),pool.query("SELECT id,title,status,ordered,source_hash,completed_hash,expires_at,created_at,completed_at,reminder_days,notify_next,notify_complete FROM legalflow.studio_envelopes WHERE workspace_id=$1 ORDER BY created_at DESC",[w.id])]);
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
  const fid=await transaction(async db=>{await workspaceExists(db,req.params.id);return storeFile(db,req.params.id,req.user,req.file);});
  res.status(201).json({id:fid});
}
function sendFile(res,buffer,mime,filename){
  const safe=filename.replace(/[^a-zA-Z0-9 _.-]/g,"_").slice(0,160)||"Document";
  res.set("Cache-Control","no-store").set("X-Content-Type-Options","nosniff").type(mime).set("Content-Disposition",'attachment; filename="'+safe+'"').send(buffer);
}
export async function downloadFile(req,res){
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
  assert(env.SMTP_ENABLED,503,"Enable SMTP before sending signing requests.");
  let raw;try{raw=JSON.parse(req.body.request||"");}catch{assert(false,422,"Invalid signing request.");}
  const data=sendInput.parse(raw);
  assert(req.file?.buffer?.length,422,"Choose a PDF.");
  const source=req.file.buffer, info=await signingFields(source,true);
  validateAssignment(info.fields,data.signers);
  const eid=randomUUID();
  const {signers,envelope}=await transaction(async db=>{
    await workspaceExists(db,data.workspaceId);
    const resolved=[];
    for(const [i,s] of data.signers.entries()){
      let u=null;
      if(s.userId){
        u=(await db.query("SELECT id,name,email FROM legalflow.users WHERE id=$1 AND status='Active' AND deleted_at IS NULL AND role<>'customer'",[s.userId])).rows[0];
        assert(u,422,"The selected company user is not active.");
      } else {
        const matches=(await db.query("SELECT id,name,email FROM legalflow.users WHERE lower(email)=$1 AND status='Active' AND deleted_at IS NULL LIMIT 2",[s.email])).rows;
        if(matches.length===1)u=matches[0];
      }
      const address=email.parse(u?.email||s.email);
      assert(!resolved.some(r=>r.email===address),422,"Each signer must have a different email address.");
      resolved.push({id:randomUUID(),userId:u?.id||null,email:address,name:u?.name||s.name||address,position:i+1,fields:s.fields,token:token()});
    }
    const fid=await storeFile(db,data.workspaceId,req.user,{...req.file,originalname:data.title.replace(/\.pdf$/i,"").slice(0,146)+".pdf"});
    const envelope=(await db.query("INSERT INTO legalflow.studio_envelopes(id,workspace_id,file_id,title,created_by,ordered,source_hash,working_pdf,expires_at,reminder_days,notify_next,notify_complete,email_subject,email_message) VALUES($1,$2,$3,$4,$5,$6,$7,$8,now()+($9::int*interval '1 day'),$10,$11,$12,$13,$14) RETURNING id,title,ordered,expires_at,email_subject,email_message",[eid,data.workspaceId,fid,data.title,req.user.id,data.ordered,digest(source),source,data.expirationDays,data.reminderDays,data.notifyNext,data.notifyComplete,data.emailSubject||null,data.emailMessage||null])).rows[0];
    for(const s of resolved)await db.query("INSERT INTO legalflow.studio_signers(id,envelope_id,user_id,email,display_name,position,field_names,token_hash,next_reminder_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,CASE WHEN $9::int>0 THEN now()+($9::int*interval '1 day') ELSE NULL END)",[s.id,eid,s.userId,s.email,s.name,s.position,JSON.stringify(s.fields),hash(s.token),(!data.ordered||s.position===1)?data.reminderDays:0]);
    await audit(db,req.user,"studio.envelope.sent",eid);
    await studioEvent(db,eid,null,"request_created");
    return {signers:resolved,envelope};
  });
  const results=[];for(const s of signers)results.push(await inviteStudioSigner(s,envelope,s.token));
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
    if(!s.signed_at&&status==="pending")fields=(await signingFields(bytes,true)).fields.filter(f=>s.field_names.includes(f.name));
  }
  res.set("Cache-Control","no-store").json({id:s.id,title:e.title,status:state,requestStatus:status,recipientEmail:s.email,name:s.display_name,position:s.position,signerCount:all.length,expiresAt:e.expires_at,createdAt:e.created_at,pageCount,fields,canSign:["pending","viewed"].includes(state),canView,canDownload:status==="completed",canDownloadCertificate:status==="completed"});
}
async function signerPdf(req,res,account){
  const {e,s,all}=await lookup(req,pool,false,account);
  assert(["pending","completed"].includes(envelopeStatus(e))&&["pending","viewed","waiting","signed"].includes(signerStatus(s,e,all)),403,"Document unavailable.");
  sendFile(res,e.status==="pending"?await pendingPdf(pool,e,all):e.working_pdf,"application/pdf",e.title+(e.status==="completed"?" - signed":"")+".pdf");
}
async function finish(req,res,account){
  const data=completion.parse(req.body),png=signaturePng(data.signature);
  await transaction(async db=>{
    const {e,s,all}=await lookup(req,db,true,account);maySign(e,s,all);
    const current=await pendingPdf(db,e,all);
    const signedAt=new Date((await db.query("SELECT now() AS signed_at")).rows[0].signed_at);
    const assigned=(await signingFields(current,true)).fields.filter(f=>s.field_names.includes(f.name));
    const initials=assigned.some(f=>f.kind==="initials")?data.initials:null;
    assert(!assigned.some(f=>f.kind==="initials")||initials,422,"Enter your initials.");
    const result=Buffer.from(await completePdf(current,png,s.field_names,{name:data.name,initials,signedAt}));
    const checksum=digest(result), done=all.every(p=>p.id===s.id||p.signed_at);
    await db.query("UPDATE legalflow.studio_signers SET signed_at=$4,consent_at=$4,signer_name=$2,signed_hash=$3,initials=$5,authentication_method=$6,next_reminder_at=NULL WHERE id=$1",[s.id,data.name,checksum,signedAt,initials,account?"Authenticated company account":"Private email signing link"]);
    await db.query("UPDATE legalflow.studio_envelopes SET working_pdf=$2,status=$3,completed_hash=$4,completed_at=CASE WHEN $3='completed' THEN now() ELSE NULL END WHERE id=$1",[e.id,result,done?"completed":"pending",done?checksum:null]);
    await audit(db,req.user||null,"studio.signer.signed",s.id);
    await studioEvent(db,e.id,s.id,"signed");
    if(done){
      await audit(db,req.user||null,"studio.envelope.completed",e.id);
      await studioEvent(db,e.id,null,"completed");
      await archiveCompletedAgreement(db,e.id);
      if(e.notify_complete)for(const signer of all)await enqueueStudioMail(db,e.id,signer.id,"completed");
    }else if(e.ordered){
      const next=all.find(p=>p.id!==s.id&&!p.signed_at);
      if(next){
        if(e.reminder_days>0)await db.query("UPDATE legalflow.studio_signers SET next_reminder_at=now()+($2::int*interval '1 day') WHERE id=$1",[next.id,e.reminder_days]);
        if(e.notify_next)await enqueueStudioMail(db,e.id,next.id,"ready");
      }
    }
  });
  res.json({ok:true});
}
async function decline(req,res,account){
  await transaction(async db=>{
    const {e,s}=await lookup(req,db,true,account);
    assert(envelopeStatus(e)==="pending"&&!s.signed_at&&!s.declined_at,409,"This request is no longer open.");
    await db.query("UPDATE legalflow.studio_signers SET declined_at=now() WHERE id=$1",[s.id]);
    await db.query("UPDATE legalflow.studio_envelopes SET status='declined' WHERE id=$1",[e.id]);
    await audit(db,req.user||null,"studio.signer.declined",s.id);
    await studioEvent(db,e.id,s.id,"declined");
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
  const rows=(await pool.query(`SELECT s.id,s.position,s.email,s.signed_at,s.declined_at,s.viewed_at,e.status,e.title,e.expires_at,e.created_at,e.ordered,e.id AS eid,
    EXISTS(SELECT 1 FROM legalflow.studio_signers p WHERE p.envelope_id=e.id AND p.position<s.position AND p.signed_at IS NULL) AS blocked
    FROM legalflow.studio_signers s JOIN legalflow.studio_envelopes e ON e.id=s.envelope_id WHERE s.user_id=$1 ORDER BY e.created_at DESC`,[req.user.id])).rows;
  res.json({requests:rows.map(r=>({id:r.id,title:r.title,status:r.signed_at?"signed":r.declined_at?"declined":envelopeStatus(r)!=="pending"?envelopeStatus(r):r.ordered&&r.blocked?"waiting":r.viewed_at?"viewed":"pending",recipientEmail:r.email,expiresAt:r.expires_at,createdAt:r.created_at,requestStatus:envelopeStatus(r)}))});
}
export async function finalPdf(req,res){
  const e=(await pool.query("SELECT * FROM legalflow.studio_envelopes WHERE id=$1 AND status='completed'",[req.params.id])).rows[0];
  assert(e,404,"Completed PDF not found.");sendFile(res,e.working_pdf,"application/pdf",e.title+" - signed.pdf");
}
export async function cancel(req,res){
  await transaction(async db=>{
    const result=await db.query("UPDATE legalflow.studio_envelopes SET status='cancelled' WHERE id=$1 AND status='pending' RETURNING id",[req.params.id]);
    assert(result.rows.length,409,"Request is no longer pending.");await audit(db,req.user,"studio.envelope.cancelled",req.params.id);await studioEvent(db,req.params.id,null,"cancelled");
  });res.json({ok:true});
}
export async function remind(req,res){
  assert(env.SMTP_ENABLED,503,"Enable SMTP before sending reminders.");
  const t=token();
  const {s,e}=await transaction(async db=>{
    let s=(await db.query("SELECT * FROM legalflow.studio_signers WHERE id=$1 AND envelope_id=$2",[req.params.signerId,req.params.id])).rows[0];
    assert(s,404,"Signer not found.");
    const e=(await db.query("SELECT * FROM legalflow.studio_envelopes WHERE id=$1 FOR UPDATE",[s.envelope_id])).rows[0];
    s=(await db.query("SELECT * FROM legalflow.studio_signers WHERE id=$1",[s.id])).rows[0];
    assert(envelopeStatus(e)==="pending"&&!s.signed_at&&!s.declined_at,409,"Request is no longer open.");
    await db.query("UPDATE legalflow.studio_signers SET token_hash=$2,notification_token_hash=NULL,delivery='sending' WHERE id=$1",[s.id,hash(t)]);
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
 validateAssignment(info.fields,data.roles);
 assert(new Set(data.roles.map(r=>r.name.toLowerCase())).size===data.roles.length,422,"Use unique template role names.");
 const {name,title,roles,...settings}=data, tid=randomUUID();
 await transaction(async db=>{
  await db.query("INSERT INTO legalflow.studio_templates(id,name,contents,title,roles,settings,created_by) VALUES($1,$2,$3,$4,$5,$6,$7)",[tid,name,req.file.buffer,title,JSON.stringify(roles),JSON.stringify(settings),req.user.id]);
  await audit(db,req.user,"studio.template.created",tid);
 });
 res.status(201).json({id:tid});
}
export async function listTemplates(req,res){
 const rows=(await pool.query("SELECT id,name,title,roles,settings,created_at AS \"createdAt\" FROM legalflow.studio_templates ORDER BY created_at DESC")).rows;
 res.json({templates:rows});
}
export async function templateDetail(req,res){
 const t=(await pool.query("SELECT id,name,title,roles,settings,contents FROM legalflow.studio_templates WHERE id=$1",[req.params.id])).rows[0];
 assert(t,404,"Template not found.");
 const info=await signingFields(t.contents,true);
 res.set("Cache-Control","no-store").json({id:t.id,name:t.name,title:t.title,roles:t.roles,settings:t.settings,fields:info.fields.map(f=>({name:f.name,page:f.page+1,kind:f.kind}))});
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
 const rows=(await pool.query(`SELECT e.id,e.title,e.completed_at AS "completedAt",w.name AS "workspaceName",c.number AS "caseNumber",
 octet_length(e.working_pdf) AS bytes FROM legalflow.studio_envelopes e
 JOIN legalflow.studio_workspaces w ON w.id=e.workspace_id LEFT JOIN legalflow.cases c ON c.id=w.case_id
 WHERE e.status='completed' AND EXISTS(SELECT 1 FROM legalflow.studio_signers s WHERE s.envelope_id=e.id AND s.user_id=$1 AND s.signed_at IS NOT NULL)
 ORDER BY e.completed_at DESC,e.id`,[member])).rows;
 res.set("Cache-Control","private, no-store").json({agreements:rows});
}
async function profileAgreement(req,res,certificate){
 const member=agreementProfileMember(req);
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
