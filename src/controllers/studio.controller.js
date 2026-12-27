import { randomUUID, randomBytes, createHash } from "node:crypto";
import { z } from "zod";
import { pool, transaction } from "../config/database.js";
import { env } from "../config/env.js";
import { can, permit, caseScope } from "../services/access.service.js";
import { audit } from "../models/audit.model.js";
import { assert } from "../utils/errors.js";
import { smtpTransport, safeMailError } from "../services/email.service.js";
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
const signerInput = z.object({userId:id.optional(),email:email.optional(),name:name.optional(),fields:z.array(name).min(1).max(20)}).strict()
  .refine(s=>!!s.userId !== !!s.email,"Choose an account or enter an email.");
const sendInput = z.object({workspaceId:id,title:name,ordered:z.boolean(),signers:z.array(signerInput).min(1).max(10)}).strict();
const completion=z.object({name:z.string().trim().min(2).max(120),consent:z.literal(true),signature:z.string().max(850000)}).strict();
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
const signerSummary=(s,e,all)=>({id:s.id,name:s.display_name,email:s.email,position:s.position,status:signerStatus(s,e,all),delivery:s.delivery,fields:s.field_names,viewedAt:s.viewed_at,signedAt:s.signed_at,consentAt:s.consent_at,signerName:s.signer_name,signedHash:s.signed_hash});
async function summary(db,e){
  const all=(await db.query("SELECT * FROM legalflow.studio_signers WHERE envelope_id=$1 ORDER BY position",[e.id])).rows;
  return {id:e.id,title:e.title,status:envelopeStatus(e),ordered:e.ordered,expiresAt:e.expires_at,createdAt:e.created_at,completedAt:e.completed_at,sourceHash:e.source_hash,completedHash:e.completed_hash,signers:all.map(s=>signerSummary(s,e,all))};
}
export async function workspaceDetail(req,res){
  const w=(await pool.query("SELECT "+workspaceCols+workspaceFrom+" WHERE w.id=$1",[req.params.id])).rows[0];
  assert(w,404,"Workspace not found.");
  const [files,envelopes]=await Promise.all([pool.query(filesQuery,[w.id]),pool.query("SELECT id,title,status,ordered,source_hash,completed_hash,expires_at,created_at,completed_at FROM legalflow.studio_envelopes WHERE workspace_id=$1 ORDER BY created_at DESC",[w.id])]);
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
const emailLink=t=>{const url=new URL("/sign-document",env.APP_ORIGIN);url.searchParams.set("multi","1");url.hash=t;return url.href;};
async function deliver(s,title,t,ordered){
  let ok=false;
  try{
    const result=await smtpTransport().sendMail({from:{name:env.MAIL_FROM_NAME,address:env.MAIL_FROM},to:s.email,
      subject:"Signature requested: "+title,
      text:"You have been invited to review and sign "+title+".\n\n"+emailLink(t)+"\n\n"+(ordered?"Signing position: "+s.position+". You may sign after earlier recipients finish.\n":"")+"This private link expires with the request. Do not forward it.",disableFileAccess:true,disableUrlAccess:true});
    if(result.rejected?.length||!result.accepted?.length)throw new Error("Recipient rejected");
    ok=true;
  }catch(error){console.error("Studio signing email failed",safeMailError(error));}
  await pool.query("UPDATE legalflow.studio_signers SET delivery=$2 WHERE id=$1 AND token_hash=$3",[s.id,ok?"sent":"failed",hash(t)]);
  return ok;
}
export function validateAssignment(fields,signers){
  const expected=new Set(fields.map(f=>f.name)), assigned=signers.flatMap(s=>s.fields);
  assert(assigned.length===expected.size&&new Set(assigned).size===assigned.length&&assigned.every(f=>expected.has(f)),422,"Assign every unsigned signature field to exactly one signer.");
}
export async function sendEnvelope(req,res){
  assert(env.SMTP_ENABLED,503,"Enable SMTP before sending signing requests.");
  let raw;try{raw=JSON.parse(req.body.request||"");}catch{assert(false,422,"Invalid signing request.");}
  const data=sendInput.parse(raw);
  assert(req.file?.buffer?.length,422,"Choose a PDF.");
  const source=req.file.buffer, info=await signingFields(source);
  validateAssignment(info.fields,data.signers);
  const eid=randomUUID();
  const signers=await transaction(async db=>{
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
    await db.query("INSERT INTO legalflow.studio_envelopes(id,workspace_id,file_id,title,created_by,ordered,source_hash,working_pdf) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",[eid,data.workspaceId,fid,data.title,req.user.id,data.ordered,digest(source),source]);
    for(const s of resolved)await db.query("INSERT INTO legalflow.studio_signers(id,envelope_id,user_id,email,display_name,position,field_names,token_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",[s.id,eid,s.userId,s.email,s.name,s.position,JSON.stringify(s.fields),hash(s.token)]);
    await audit(db,req.user,"studio.envelope.sent",eid);
    return resolved;
  });
  const results=[];for(const s of signers)results.push(await deliver(s,data.title,s.token,data.ordered));
  res.status(201).json({id:eid,sent:results.filter(Boolean).length,failed:results.filter(v=>!v).length});
}

// Lock the envelope before modifying any signer; completion requests for different
// signers serialize so concurrent signatures never overwrite each other's PDF.
async function lookup(req,db=pool,lock=false,byAccount=false){
  const value=byAccount?req.params.id:req.get("X-Signing-Token")||"";
  if(!byAccount)assert(/^[a-f0-9]{64}$/.test(value),404,"Signing link not found.");
  const query=byAccount?"id=$1 AND user_id=$2":"token_hash=$1";
  const values=byAccount?[value,req.user.id]:[hash(value)];
  let s=(await db.query("SELECT * FROM legalflow.studio_signers WHERE "+query,values)).rows[0];
  assert(s,404,"Signing request not found.");
  const e=(await db.query("SELECT * FROM legalflow.studio_envelopes WHERE id=$1"+(lock?" FOR UPDATE":""),[s.envelope_id])).rows[0];
  assert(e,404,"Signing request not found.");
  // Refresh after acquiring the row lock (another request may have finished).
  const all=(await db.query("SELECT * FROM legalflow.studio_signers WHERE envelope_id=$1 ORDER BY position",[e.id])).rows;
  s=all.find(r=>r.id===s.id);
  if(!byAccount) assert(s.token_hash===hash(value),404,"Signing link has been replaced.");
  if(!byAccount)assert(new Date(e.expires_at).getTime()>Date.now(),410,"This signing link has expired.");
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
    await pool.query("UPDATE legalflow.studio_signers SET viewed_at=COALESCE(viewed_at,now()) WHERE id=$1",[s.id]);
  }
  const canView=["pending","viewed","waiting","signed"].includes(state)&&["pending","completed"].includes(status);
  let pageCount=0,fields=[];
  if(canView){
    const bytes=status==="pending"?await pendingPdf(pool,e,all):e.working_pdf;
    const doc=await PDFDocument.load(bytes,{updateMetadata:false});pageCount=doc.getPageCount();
    if(!s.signed_at&&status==="pending")fields=(await signingFields(bytes)).fields.filter(f=>s.field_names.includes(f.name));
  }
  res.set("Cache-Control","no-store").json({id:s.id,title:e.title,status:state,requestStatus:status,recipientEmail:s.email,name:s.display_name,position:s.position,signerCount:all.length,expiresAt:e.expires_at,createdAt:e.created_at,pageCount,fields,canSign:["pending","viewed"].includes(state),canView,canDownload:status==="completed"});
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
    const result=Buffer.from(await completePdf(current,png,s.field_names));
    const checksum=digest(result), done=all.every(p=>p.id===s.id||p.signed_at);
    await db.query("UPDATE legalflow.studio_signers SET signed_at=now(),consent_at=now(),signer_name=$2,signed_hash=$3 WHERE id=$1",[s.id,data.name,checksum]);
    await db.query("UPDATE legalflow.studio_envelopes SET working_pdf=$2,status=$3,completed_hash=$4,completed_at=CASE WHEN $3='completed' THEN now() ELSE NULL END WHERE id=$1",[e.id,result,done?"completed":"pending",done?checksum:null]);
    await audit(db,req.user||null,"studio.signer.signed",s.id);
    if(done)await audit(db,req.user||null,"studio.envelope.completed",e.id);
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
    assert(result.rows.length,409,"Request is no longer pending.");await audit(db,req.user,"studio.envelope.cancelled",req.params.id);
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
    await db.query("UPDATE legalflow.studio_signers SET token_hash=$2,delivery='sending' WHERE id=$1",[s.id,hash(t)]);
    await audit(db,req.user,"studio.signer.reminder",s.id);return {s,e};
  });
  const ok=await deliver(s,e.title,t,e.ordered);
  res.json({sent:ok});
}
