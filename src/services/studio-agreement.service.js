import {createHash} from "node:crypto";
import {can} from "./access.service.js";
import {assert} from "../utils/errors.js";
import {digest} from "./signing-pdf.service.js";

export function canManageAgreements(u){
 return ["owner","manager","staff"].includes(u?.role)&&can(u,"document_studio.manage");
}
// Office readers must also pass normal case/file access; other viewers must be
// recorded as a signer. SQL uses the same predicate as individual downloads.
export function canReadCaseAgreements(u){
 return ["owner","manager","staff"].includes(u?.role)&&can(u,"files.view")&&can(u,"files.legal");
}
export function agreementVisibility(alias,officeParam,userParam){
 return `(${alias}.studio_envelope_id IS NULL OR (${officeParam}::boolean AND EXISTS (
 SELECT 1 FROM legalflow.studio_envelopes e JOIN legalflow.studio_workspaces w ON w.id=e.workspace_id
 WHERE e.id=${alias}.studio_envelope_id AND (NOT w.restricted OR w.created_by=${userParam} OR EXISTS(SELECT 1 FROM legalflow.users uu WHERE uu.id=${userParam} AND uu.role='owner') OR EXISTS(SELECT 1 FROM legalflow.studio_workspace_members m WHERE m.workspace_id=w.id AND m.user_id=${userParam})))) OR EXISTS (
 SELECT 1 FROM legalflow.studio_signers ss WHERE ss.envelope_id=${alias}.studio_envelope_id AND ss.user_id=${userParam} AND ss.signed_at IS NOT NULL))`;
}
export async function requireCaseAgreementAccess(db,u,d){
 if(!d.studio_envelope_id)return;
 assert((await db.query("SELECT 1 FROM legalflow.studio_envelopes e JOIN legalflow.studio_workspaces w ON w.id=e.workspace_id WHERE e.id=$1 AND (($3::boolean AND (NOT w.restricted OR w.created_by=$2 OR $4::boolean OR EXISTS(SELECT 1 FROM legalflow.studio_workspace_members m WHERE m.workspace_id=w.id AND m.user_id=$2))) OR EXISTS(SELECT 1 FROM legalflow.studio_signers s WHERE s.envelope_id=e.id AND s.user_id=$2 AND s.signed_at IS NOT NULL))",[d.studio_envelope_id,u.id,canReadCaseAgreements(u),u.role==="owner"])).rowCount,404,"Document not found");
}
export async function ensureAgreementFolder(db,caseId){
 if(!caseId)return null;
 const existing=(await db.query("SELECT id FROM legalflow.file_collections WHERE case_id=$1 AND studio_agreements",[caseId])).rows[0];
 if(existing)return existing.id;
 // Serialize creation and adoption per case, including concurrent new workspaces.
 await db.query("SELECT id FROM legalflow.cases WHERE id=$1 FOR NO KEY UPDATE",[caseId]);
 const again=(await db.query("SELECT id FROM legalflow.file_collections WHERE case_id=$1 AND studio_agreements",[caseId])).rows[0];
 if(again)return again.id;
 const manual=(await db.query("SELECT id FROM legalflow.file_collections WHERE case_id=$1 AND section='docs' AND lower(trim(name))='agreements' ORDER BY position,id LIMIT 1",[caseId])).rows[0];
 if(manual){await db.query("UPDATE legalflow.file_collections SET studio_agreements=true WHERE id=$1",[manual.id]);return manual.id;}
 const id="studio-agreements-"+createHash("md5").update(caseId).digest("hex");
 await db.query("INSERT INTO legalflow.file_collections(id,name,section,case_id,position,studio_agreements) VALUES($1,'Agreements','docs',$2,6,true) ON CONFLICT DO NOTHING",[id,caseId]);
 const folder=(await db.query("SELECT id FROM legalflow.file_collections WHERE case_id=$1 AND studio_agreements",[caseId])).rows[0];
 assert(folder,409,"Agreement folder could not be created.");
 return folder.id;
}
export async function archiveCompletedAgreement(db,envelopeId){
 const e=(await db.query(`SELECT e.id,e.title,e.created_by,e.completed_hash,e.completed_at,octet_length(e.working_pdf) AS bytes,e.case_id
 FROM legalflow.studio_envelopes e WHERE e.id=$1 AND e.status='completed'`,[envelopeId])).rows[0];
 if(!e?.case_id)return null;
 assert(e.completed_hash&&e.completed_at,409,"Completed agreement metadata is missing.");
 const folder=await ensureAgreementFolder(db,e.case_id);
 const name=e.title.replace(/[\x00-\x1f\x7f/\\]/g,"_").replace(/\.pdf$/i,"").slice(0,210)+" - signed.pdf";
 const id="studio-agreement-"+e.id;
 await db.query(`INSERT INTO legalflow.documents(id,case_id,name,mime,bytes,kind,dropbox_path,uploaded_by,state,collection_id,approval,upload_hash,created_at,updated_at,studio_envelope_id)
 VALUES($1,$2,$3,'application/pdf',$4,'pdf',$5,$6,'ready',$7,'approved',$8,$9,$9,$10) ON CONFLICT(studio_envelope_id) DO NOTHING`,[id,e.case_id,name,e.bytes,"studio://"+e.id,e.created_by,folder,e.completed_hash,e.completed_at,e.id]);
 return id;
}
export async function readCompletedAgreement(db,envelopeId){
 const e=(await db.query("SELECT * FROM legalflow.studio_envelopes WHERE id=$1 AND status='completed'",[envelopeId])).rows[0];
 assert(e&&e.completed_hash&&digest(e.working_pdf)===e.completed_hash,409,"Completed agreement could not be verified.");
 return e;
}
