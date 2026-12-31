import {Router} from "express";
import {randomUUID} from "node:crypto";
import {z} from "zod";
import {pool,transaction} from "../config/database.js";
import {can} from "../services/access.service.js";
import {assert} from "../utils/errors.js";
import {audit} from "../models/audit.model.js";
import {automatic} from "../connect/automatic.js";
import {withExamples} from "../taskboard/onboarding-examples.js";
import {chatUpload,inspectChatFile} from "../taskboard/chat-file.js";
import {render} from "../services/onboarding-pdf.service.js";
import {trainingRequirements,notifyReviewers} from "./onboarding.controller.js";
import {onboardingAccess} from "../taskboard/onboarding-policy.js";
import {eventScore,syncAttendanceEarnings} from "../taskboard/ppi.js";
import {standing} from "../taskboard/standing.js";

const office=(u,key)=>["owner","manager"].includes(u.role)&&can(u,key);
const permit=(u,key)=>assert(office(u,key),403,"Onboarding permission required.");
const reviewing=u=>office(u,"onboarding.review")||office(u,"onboarding.approve");
const queryRow=async(db,q,args=[]) => (await db.query(q,args)).rows[0];
const itemFields="id,member,requirement_id,code,name,kind,questions,required,position,answers,decisions,status,note,reviewer,approved_at,file_name,file_mime";
const policy=async db=>(await queryRow(db,"SELECT settings FROM legalflow.onboarding_policy WHERE id=true")).settings;
const question=z.object({id:z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),section:z.string().trim().min(1).max(100),text:z.string().trim().min(1).max(500),example:z.string().max(1000).optional()});
const requirement=z.object({code:z.string().trim().min(1).max(30),name:z.string().trim().min(1).max(200),kind:z.enum(["questions","document"]),questions:z.array(question).max(200),required:z.boolean(),active:z.boolean(),position:z.number().int().min(0).max(10000)}).refine(v=>v.kind==="document"?v.questions.length===0:v.questions.length>0&&new Set(v.questions.map(q=>q.id)).size===v.questions.length,"A questionnaire needs unique questions.");
const policyInput=z.object({days:z.tuple([z.number().int().min(1).max(365),z.number().int().min(1).max(365),z.number().int().min(1).max(365),z.number().int().min(1).max(365)]),kpi:z.array(z.number().min(0).max(100)).length(4),ppi:z.array(z.number().min(0).max(100)).length(4)}).refine(v=>v.days.every((x,i)=>!i||x>v.days[i-1])&&v.kpi[0]===0&&v.ppi[0]===0,"Reminder days must increase and the first reminder must have no deductions.");

export async function enrollNew(db,member){
 await db.query("INSERT INTO legalflow.onboarding_enrollments(member) VALUES($1) ON CONFLICT DO NOTHING",[member]);
 const rows=(await db.query("SELECT * FROM legalflow.onboarding_requirements WHERE active ORDER BY position,id")).rows;
 assert(rows.some(r=>r.required),409,"Configure at least one mandatory onboarding requirement.");
 for(const r of rows)await db.query("INSERT INTO legalflow.onboarding_items(id,member,requirement_id,code,name,kind,questions,required,position) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(member,requirement_id) DO NOTHING",[randomUUID(),member,r.id,r.code,r.name,r.kind,JSON.stringify(withExamples(r.questions)),r.required,r.position]);
}
async function state(db,member){
 const enrollment=await queryRow(db,"SELECT * FROM legalflow.onboarding_enrollments WHERE member=$1",[member]);
 if(!enrollment)return null;
 const items=(await db.query("SELECT "+itemFields+" FROM legalflow.onboarding_items WHERE member=$1 ORDER BY position,id",[member])).rows;
 const history=(await db.query("SELECT stage,kpi,ppi,created_at FROM legalflow.onboarding_reminders WHERE member=$1 ORDER BY stage",[member])).rows;
 return {...enrollment,...await onboardingAccess(db,member),items,history,trainingRequirements};
}
async function lockEnrollment(db,member){
 const e=await queryRow(db,"SELECT * FROM legalflow.onboarding_enrollments WHERE member=$1 FOR UPDATE",[member]);
 assert(e,404,"Onboarding enrollment not found.");
 return e;
}
async function ownItem(db,user,id){
 const lookup=await queryRow(db,"SELECT member FROM legalflow.onboarding_items WHERE id=$1",[id]);
 assert(lookup?.member===user.id&&user.role==="crew",404,"Requirement not found.");
 const e=await lockEnrollment(db,user.id);
 assert(!e.completed_at&&["Draft","Changes requested"].includes(e.submission_status),409,"Onboarding is locked while awaiting review or approved.");
 const item=await queryRow(db,"SELECT "+itemFields+" FROM legalflow.onboarding_items WHERE id=$1 FOR UPDATE",[id]);
 assert(["Pending","Changes requested"].includes(item.status),409,"This requirement cannot be edited.");
 return item;
}
// Every mandatory item must be complete. Optional items may be skipped only if untouched.
export function packetItemReady(i){
 return i.status==="Approved" || (i.kind==="document"?!!i.file_name: i.questions.length>0&&i.questions.every(q=>typeof i.answers[q.id]==="string"&&i.answers[q.id].trim().length>0));
}
function packetItemStarted(i){return i.required||i.status==="Approved"||!!i.file_name||Object.values(i.answers||{}).some(a=>typeof a==="string"&&a.trim());}
export const onboardingV2=Router();
onboardingV2.get("/mine",async(req,res)=>{
 assert(req.user.role==="crew",403,"Crew access required.");
 res.set("Cache-Control","private, no-store").json(await state(pool,req.user.id));
});
onboardingV2.get("/policy",async(req,res)=>{permit(req.user,"onboarding.templates");res.json(await policy(pool));});
onboardingV2.put("/policy",async(req,res)=>{
 permit(req.user,"onboarding.templates");const v=policyInput.parse(req.body);
 await transaction(async db=>{await db.query("UPDATE legalflow.onboarding_policy SET settings=$1 WHERE id=true",[JSON.stringify(v)]);await audit(db,req.user,"onboarding.policy.updated",req.user.id);});res.json({ok:true});
});
onboardingV2.get("/requirements",async(req,res)=>{
 permit(req.user,"onboarding.templates");res.json((await pool.query("SELECT * FROM legalflow.onboarding_requirements ORDER BY position,id")).rows);
});
onboardingV2.post("/requirements",async(req,res)=>{
 permit(req.user,"onboarding.templates");const v=requirement.parse(req.body);
 const id=randomUUID();
 await transaction(async db=>{await db.query("INSERT INTO legalflow.onboarding_requirements(id,code,name,kind,questions,required,active,position) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",[id,v.code,v.name,v.kind,JSON.stringify(v.questions),v.required,v.active,v.position]);await audit(db,req.user,"onboarding.requirement.created",id);});
 res.status(201).json({id});
});
onboardingV2.put("/requirements/:id",async(req,res)=>{
 permit(req.user,"onboarding.templates");const v=requirement.parse(req.body);
 await transaction(async db=>{const r=await db.query("UPDATE legalflow.onboarding_requirements SET code=$2,name=$3,kind=$4,questions=$5,required=$6,active=$7,position=$8 WHERE id=$1",[req.params.id,v.code,v.name,v.kind,JSON.stringify(v.questions),v.required,v.active,v.position]);assert(r.rowCount,404,"Requirement not found.");await audit(db,req.user,"onboarding.requirement.updated",req.params.id);});res.json({ok:true});
});
onboardingV2.get("/office",async(req,res)=>{
 assert(reviewing(req.user)||office(req.user,"onboarding.templates"),403,"Onboarding permission required.");
 const rows=(await pool.query(`SELECT e.*,u.name,u.email,
 (SELECT count(*)::int FROM legalflow.onboarding_items i WHERE i.member=e.member AND required) total,
 (SELECT count(*)::int FROM legalflow.onboarding_items i WHERE i.member=e.member AND required AND status='Approved') approved,
 CASE WHEN e.submission_status='Submitted' THEN 1 ELSE 0 END AS submitted
 FROM legalflow.onboarding_enrollments e JOIN legalflow.users u ON u.id=e.member WHERE u.deleted_at IS NULL ORDER BY e.started_at DESC`)).rows;
 res.json(rows.map(r=>({...r,color:r.completed_at||r.mode==="manual"||r.stage<2?"Green":r.stage<4?"Yellow":"Red"})));
});
onboardingV2.get("/office/:member",async(req,res)=>{
 assert(reviewing(req.user),403,"Onboarding review permission required.");const s=await state(pool,req.params.member);assert(s,404,"Enrollment not found.");res.set("Cache-Control","private, no-store").json(s);
});
onboardingV2.post("/office/:member/assign",async(req,res)=>{
 permit(req.user,"onboarding.approve");const {requirementId}=z.object({requirementId:z.string().min(1).max(100)}).parse(req.body);
 await transaction(async db=>{
  const e=await lockEnrollment(db,req.params.member);assert(!e.completed_at&&e.submission_status!=="Submitted",409,"Requirements cannot be added during review or after completion.");
  const r=await queryRow(db,"SELECT * FROM legalflow.onboarding_requirements WHERE id=$1 AND active",[requirementId]);assert(r,404,"Active requirement not found.");
  const result=await db.query("INSERT INTO legalflow.onboarding_items(id,member,requirement_id,code,name,kind,questions,required,position) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(member,requirement_id) DO NOTHING RETURNING id",[randomUUID(),e.member,r.id,r.code,r.name,r.kind,JSON.stringify(withExamples(r.questions)),r.required,r.position]);
  assert(result.rowCount,409,"Requirement already assigned.");
  await audit(db,req.user,"onboarding.requirement.assigned",e.member);
 });res.status(201).json({ok:true});
});
onboardingV2.put("/office/:member/mode",async(req,res)=>{
 permit(req.user,"onboarding.approve");const {mode}=z.object({mode:z.enum(["manual","automatic"])}).parse(req.body);
 await transaction(async db=>{
  const e=await lockEnrollment(db,req.params.member);
  if(e.mode!==mode)await db.query("UPDATE legalflow.onboarding_enrollments SET mode=$2,next_from=now() WHERE member=$1",[e.member,mode]);
  await audit(db,req.user,"onboarding.mode.updated",e.member);
 });res.json({ok:true});
});
onboardingV2.put("/items/:id/answers",async(req,res)=>{
 const v=z.object({answers:z.record(z.string().max(3000)),submit:z.boolean().default(false)}).parse(req.body);
 await transaction(async db=>{
  const i=await ownItem(db,req.user,req.params.id);assert(i.kind==="questions",422,"Not a questionnaire.");
  const answers=Object.fromEntries(i.questions.map(q=>[q.id,i.decisions[q.id]?.approved?i.answers[q.id]:(v.answers[q.id]||"").trim()]));
  assert(!v.submit,409,"Save each section, then submit all onboarding requirements together using the updated app.");
  await db.query("UPDATE legalflow.onboarding_items SET answers=$2 WHERE id=$1",[i.id,JSON.stringify(answers)]);
 });res.json({ok:true});
});
onboardingV2.post("/items/:id/upload",chatUpload.single("file"),async(req,res)=>{
 const f=await inspectChatFile(req.file);assert(["application/pdf","image/jpeg","image/png","image/webp"].includes(f.mime),422,"Upload a PDF, JPEG, PNG or WebP.");
 await transaction(async db=>{const i=await ownItem(db,req.user,req.params.id);assert(i.kind==="document",422,"Not a document requirement.");
  await db.query("UPDATE legalflow.onboarding_items SET file_name=$2,file_mime=$3,file_content=$4 WHERE id=$1",[i.id,f.name,f.mime,req.file.buffer]);
 });res.status(201).json({ok:true});
});
onboardingV2.post("/submit",async(req,res)=>{
 assert(req.user.role==="crew",403,"Crew access required.");
 await transaction(async db=>{
  const e=await lockEnrollment(db,req.user.id);
  assert(!e.completed_at&&["Draft","Changes requested"].includes(e.submission_status),409,"Onboarding has already been submitted or approved.");
  const items=(await db.query("SELECT "+itemFields+" FROM legalflow.onboarding_items WHERE member=$1 ORDER BY position,id FOR UPDATE",[e.member])).rows;
  const included=items.filter(packetItemStarted);
  assert(included.length&&included.every(packetItemReady),422,"Complete all required questionnaires and document uploads before submitting.");
  await db.query("UPDATE legalflow.onboarding_items SET status='Submitted' WHERE member=$1 AND id=ANY($2::text[]) AND status<>'Approved'",[e.member,included.map(i=>i.id)]);
  await db.query("UPDATE legalflow.onboarding_enrollments SET submission_status='Submitted',submitted_at=now(),submission_note='',submission_revision=submission_revision+1 WHERE member=$1",[e.member]);
  await audit(db,req.user,"onboarding.packet.submitted",e.member);
  await notifyReviewers(db,["onboarding.approve","onboarding.review"],"employee_onboarding",req.user.name+" submitted onboarding for review.");
 });res.json({ok:true});
});
onboardingV2.post("/office/:member/review",async(req,res)=>{
 permit(req.user,"onboarding.approve");
 const v=z.object({approve:z.boolean(),reason:z.string().trim().max(3000).default(""),training:z.array(z.string()).default([]),revision:z.number().int().min(1)}).parse(req.body);
 assert(v.approve?trainingRequirements.every(t=>v.training.includes(t)):v.reason.length>=3,422,v.approve?"Confirm all supervisor training requirements.":"Explain why the entire submission is rejected.");
 await transaction(async db=>{
  const e=await lockEnrollment(db,req.params.member);
  assert(!e.completed_at&&e.submission_status==="Submitted"&&e.submission_revision===v.revision,409,"This submission has changed. Reopen it before reviewing.");
  const items=(await db.query("SELECT "+itemFields+" FROM legalflow.onboarding_items WHERE member=$1 ORDER BY position,id FOR UPDATE",[e.member])).rows;
  if(!v.approve){
   // Retain all answers and uploads; reopen every item in this packet, including migrated approvals.
   await db.query("UPDATE legalflow.onboarding_items SET status='Changes requested',decisions='{}',note='',reviewer=$2,approved_at=NULL,file_name=CASE WHEN kind='questions' THEN NULL ELSE file_name END,file_mime=CASE WHEN kind='questions' THEN NULL ELSE file_mime END,file_content=CASE WHEN kind='questions' THEN NULL ELSE file_content END WHERE member=$1 AND status IN ('Submitted','Approved')",[e.member,req.user.id]);
   await db.query("UPDATE legalflow.onboarding_enrollments SET submission_status='Changes requested',submission_note=$2,next_from=now() WHERE member=$1",[e.member,v.reason]);
   await audit(db,req.user,"onboarding.packet.rejected",e.member);
   await automatic(db,"onboarding_changes","packet:"+e.member+":"+e.submission_revision,e.member,{reason:v.reason});
   return;
  }
  assert(items.filter(i=>i.required).every(i=>["Submitted","Approved"].includes(i.status)&&packetItemReady(i)),409,"All required items must be submitted.");
  const u=await queryRow(db,"SELECT name,email FROM legalflow.users WHERE id=$1",[e.member]);
  for(const i of items.filter(i=>i.status==="Submitted")){
   assert(packetItemReady(i),409,"The submitted item is incomplete.");
   const decisions=Object.fromEntries(i.questions.map(q=>[q.id,{approved:true,reason:""}]));
   await db.query("UPDATE legalflow.onboarding_items SET status='Approved',decisions=$2,note='',reviewer=$3,approved_at=now() WHERE id=$1",[i.id,JSON.stringify(decisions),req.user.id]);
   if(i.kind==="questions"){
    const pdf=await render({...u,questions:i.questions,answers:i.answers,reviewer_name:req.user.name,completed_at:new Date(),document_title:i.code+" | "+i.name});
    await db.query("UPDATE legalflow.onboarding_items SET file_name=$2,file_mime='application/pdf',file_content=$3 WHERE id=$1",[i.id,"onboarding-"+i.code.replace(/[^a-zA-Z0-9_-]/g,"-")+".pdf",pdf]);
   }
  }
  await db.query("UPDATE legalflow.onboarding_enrollments SET submission_status='Approved',submission_note='',completed_at=now(),training=$2 WHERE member=$1",[e.member,JSON.stringify(trainingRequirements)]);
  await db.query("UPDATE legalflow.crew_onboarding SET status='Completed',completed_at=now(),onboarding_reviewer=$2,training_completed=$3 WHERE member=$1",[e.member,req.user.id,JSON.stringify(trainingRequirements)]);
  await audit(db,req.user,"onboarding.completed",e.member);
  await automatic(db,"onboarding_approved","v2:"+e.member,e.member);
 });res.json({ok:true});
});
// Prevent outdated clients from bypassing the single-packet review.
onboardingV2.post("/items/:id/review",async(req,res)=>{
 permit(req.user,"onboarding.approve");assert(false,409,"Review the complete onboarding submission from the crew directory.");
});
onboardingV2.post("/office/:member/complete",async(req,res)=>{
 permit(req.user,"onboarding.approve");assert(false,409,"Approve the entire onboarding submission from the crew directory.");
});
onboardingV2.get("/items/:id/file",async(req,res)=>{
 const i=await queryRow(pool,"SELECT member,status,file_name,file_mime,file_content FROM legalflow.onboarding_items WHERE id=$1",[req.params.id]);
 assert(i&&(req.user.role==="crew"&&i.member===req.user.id||reviewing(req.user)||office(req.user,"crew.edit")&&i.status==="Approved"),404,"Document not found.");
 assert(i.file_content,404,"Document not found.");
 res.type(i.file_mime).set("Cache-Control","private, no-store").set("X-Content-Type-Options","nosniff").set("Content-Disposition","attachment; filename*=UTF-8''"+encodeURIComponent(i.file_name)).send(i.file_content);
});

// One transaction and unique stage per enrollment: never repeat deductions.
// Wait if the only outstanding action is management review.
export async function processOnboardingReminders(now=new Date()){
 const members=(await pool.query("SELECT e.member FROM legalflow.onboarding_enrollments e JOIN legalflow.users u ON u.id=e.member WHERE e.completed_at IS NULL AND e.mode='automatic' AND e.stage<4 AND u.status='Active' AND u.deleted_at IS NULL ORDER BY e.next_from")).rows;
 for(const {member} of members){
  try{await transaction(async db=>{
   const e=await lockEnrollment(db,member);if(e.completed_at||e.mode!=="automatic"||e.stage>=4||e.submission_status==="Submitted")return;
   const cfg=await policy(db),stage=e.stage+1,delay=cfg.days[stage-1]-(e.stage?cfg.days[e.stage-1]:0);
   if(+now<+new Date(e.next_from)+delay*86400000)return;

   const kpi=cfg.kpi[stage-1],ppi=cfg.ppi[stage-1],key="onboarding:"+member+":"+stage;
   const inserted=await db.query("INSERT INTO legalflow.onboarding_reminders(member,stage,kpi,ppi) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING stage",[member,stage,kpi,ppi]);if(!inserted.rowCount)return;
   const reason="Overdue onboarding — reminder "+stage;
   await automatic(db,"onboarding_reminder_"+stage,key,member,{kpi,ppi,next_kpi:cfg.kpi[stage],next_ppi:cfg.ppi[stage]});
   const delivered=await queryRow(db,"SELECT status FROM legalflow.connect_automatic_history WHERE event=$1 AND event_key=$2 AND recipient_id=$3 AND channel='status'",["onboarding_reminder_"+stage,key,member]);
   assert(delivered?.status==="sent",409,"Onboarding escalation paused: crew reminder not delivered to Status Notifications.");
   if(kpi||ppi){
    // Same lock order as the PPI ledger; the score event is effective now, never backdated.
    await db.query("SELECT pg_advisory_xact_lock(hashtext('ppi:'||$1))",[member]);
    // Settle existing credited intervals before changing future scores.
    await syncAttendanceEarnings(db,member,[new Date()]);
    await standing(db,{role:"owner"},member);
    if(kpi){await db.query("UPDATE legalflow.crew_standing SET adjustment=adjustment-$2 WHERE member=$1",[member,kpi]);await db.query("INSERT INTO legalflow.crew_standing_events(id,member,kind,amount,reason) VALUES($1,$2,'adjustment',$3,$4)",[randomUUID(),member,-kpi,reason]);}
    await eventScore(db,member,"onboarding",key,reason,null,null,-ppi);
   }
   await db.query("UPDATE legalflow.onboarding_enrollments SET stage=$2,next_from=$3 WHERE member=$1",[member,stage,now]);
  });}catch(e){console.error("Onboarding reminder failed",member,e.message);}
 }
}
