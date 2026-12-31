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
 return {...item,question_revision:e.question_revision};
}
// Every mandatory item must be complete. Optional items may be skipped only if untouched.
export function packetItemReady(i){
 return i.status==="Approved" || (i.kind==="document"?!!i.file_name&&!i.decisions?.__document?.replacementPending: i.questions.length>0&&i.questions.every(q=>typeof i.answers[q.id]==="string"&&i.answers[q.id].trim().length>0));
}
function packetItemStarted(i){return i.required||["Approved","Submitted","Changes requested"].includes(i.status)||!!i.file_name||Object.values(i.answers||{}).some(a=>typeof a==="string"&&a.trim());}
const changesSchema=z.array(z.object({
 itemId:z.string().min(1).max(100),
 add:z.array(z.object({text:z.string().trim().min(1).max(500)})).max(200).default([]),
 remove:z.array(z.string().min(1).max(80)).max(200).default([]),
 reject:z.array(z.object({id:z.string().min(1).max(80),reason:z.string().trim().min(3).max(1000)})).max(200).default([]),
 replaceDocument:z.string().trim().min(3).max(1000).optional()
})).max(200).refine(a=>new Set(a.map(x=>x.itemId)).size===a.length,"Duplicate requirement changes.");
const checkRevision=(e,revision)=>assert(e.question_revision===(revision??0),409,"Onboarding questions have changed. Refresh onboarding before continuing.");
function hasChanges(c){return c.add.length||c.remove.length||c.reject.length||c.replaceDocument;}
async function personalize(db,user,e,items,changes,rejecting){
 const map=new Map(items.map(i=>[i.id,i]));
 for(const c of changes){
  const i=map.get(c.itemId);assert(i,404,"Requirement does not belong to this crew member.");
  assert(hasChanges(c),422,"Select at least one change.");
  if(rejecting&&(c.reject.length||c.replaceDocument))assert(["Submitted","Approved"].includes(i.status),409,"Only submitted requirements can be corrected.");
  const ids=new Set(i.questions.map(q=>q.id)),removed=new Set(c.remove),rejected=new Map(c.reject.map(r=>[r.id,r.reason]));
  assert(removed.size===c.remove.length&&rejected.size===c.reject.length&&[...removed,...rejected.keys()].every(id=>ids.has(id))&&[...rejected.keys()].every(id=>!removed.has(id)),422,"Invalid or conflicting question selections.");
  assert(rejecting||(!c.reject.length&&!c.replaceDocument),422,"Reject answers or documents during submission review.");
  assert(i.kind==="document"?!!c.replaceDocument&&!c.add.length&&!c.remove.length&&!c.reject.length:!c.replaceDocument,422,"Invalid requirement change.");
  const questions=[...i.questions.filter(q=>!removed.has(q.id)),...c.add.map(q=>({id:randomUUID(),section:"Additional questions",text:q.text}))];
  assert(i.kind==="document"||questions.length>0&&questions.length<=200,422,"Keep between 1 and 200 questions in each questionnaire.");
  const answers={},decisions={};
  if(i.kind==="document")decisions.__document={approved:false,reason:c.replaceDocument,replacementPending:true};
  else for(const q of questions){
   const old=i.decisions[q.id];
   if(rejected.has(q.id)){answers[q.id]="";decisions[q.id]={approved:false,reason:rejected.get(q.id),previousAnswer:i.answers[q.id]||""};}
   else if(!ids.has(q.id)){answers[q.id]="";decisions[q.id]={approved:false,reason:"New question added by management."};}
   else{answers[q.id]=i.answers[q.id]||"";if(rejecting&&["Submitted","Approved"].includes(i.status))decisions[q.id]={approved:true,reason:""};else if(old)decisions[q.id]=old;else if(i.status==="Submitted"||i.status==="Approved")decisions[q.id]={approved:true,reason:""};}
  }
  await db.query("INSERT INTO legalflow.onboarding_question_changes(id,member,item_id,reviewer,previous_questions,previous_answers,previous_decisions,change_set) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",[randomUUID(),e.member,i.id,user.id,JSON.stringify(i.questions),JSON.stringify(i.answers),JSON.stringify(i.decisions),JSON.stringify(c)]);
  // Closed/accepted sections remain locked. Reopen only the affected section.
  const status=rejecting||i.status==="Submitted"||i.status==="Approved"||i.status==="Changes requested"?"Changes requested":"Pending";
  await db.query("UPDATE legalflow.onboarding_items SET questions=$2,answers=$3,decisions=$4,status=$5,note=$6,reviewer=$7,approved_at=NULL,file_name=CASE WHEN kind='questions' THEN NULL ELSE file_name END,file_mime=CASE WHEN kind='questions' THEN NULL ELSE file_mime END,file_content=CASE WHEN kind='questions' THEN NULL ELSE file_content END WHERE id=$1",[i.id,JSON.stringify(questions),JSON.stringify(answers),JSON.stringify(decisions),status,c.replaceDocument||"",user.id]);
 }
 await db.query("UPDATE legalflow.onboarding_enrollments SET question_revision=question_revision+1 WHERE member=$1",[e.member]);
}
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
  await db.query("UPDATE legalflow.onboarding_enrollments SET question_revision=question_revision+1 WHERE member=$1",[e.member]);
  await audit(db,req.user,"onboarding.requirement.assigned",e.member);
 });res.status(201).json({ok:true});
});
onboardingV2.put("/office/:member/questions",async(req,res)=>{
 permit(req.user,"onboarding.approve");
 const v=z.object({questionRevision:z.number().int().min(0),changes:changesSchema}).parse(req.body);
 assert(v.changes.length,422,"Select at least one change.");
 await transaction(async db=>{
  const e=await lockEnrollment(db,req.params.member);checkRevision(e,v.questionRevision);
  assert(!e.completed_at&&["Draft","Changes requested"].includes(e.submission_status),409,"A submitted questionnaire can be changed only when requesting corrections.");
  const items=(await db.query("SELECT "+itemFields+" FROM legalflow.onboarding_items WHERE member=$1 FOR UPDATE",[e.member])).rows;
  await personalize(db,req.user,e,items,v.changes,false);
  await audit(db,req.user,"onboarding.questions.customized",e.member);
 });res.json({ok:true});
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
 const v=z.object({answers:z.record(z.string().max(3000)),submit:z.boolean().default(false),questionRevision:z.number().int().min(0).optional()}).parse(req.body);
 await transaction(async db=>{
  const i=await ownItem(db,req.user,req.params.id);assert(i.kind==="questions",422,"Not a questionnaire.");checkRevision(i,v.questionRevision);
  const answers=Object.fromEntries(i.questions.map(q=>[q.id,i.decisions[q.id]?.approved?i.answers[q.id]:(v.answers[q.id]||"").trim()]));
  assert(!v.submit,409,"Save each section, then submit all onboarding requirements together using the updated app.");
  await db.query("UPDATE legalflow.onboarding_items SET answers=$2 WHERE id=$1",[i.id,JSON.stringify(answers)]);
 });res.json({ok:true});
});
onboardingV2.post("/items/:id/upload",chatUpload.single("file"),async(req,res)=>{
 const f=await inspectChatFile(req.file);assert(["application/pdf","image/jpeg","image/png","image/webp"].includes(f.mime),422,"Upload a PDF, JPEG, PNG or WebP.");
 await transaction(async db=>{const i=await ownItem(db,req.user,req.params.id);assert(i.kind==="document",422,"Not a document requirement.");checkRevision(i,req.body?.questionRevision===undefined?undefined:z.coerce.number().int().min(0).parse(req.body.questionRevision));
  await db.query("UPDATE legalflow.onboarding_items SET file_name=$2,file_mime=$3,file_content=$4,decisions=$5 WHERE id=$1",[i.id,f.name,f.mime,req.file.buffer,JSON.stringify(i.decisions.__document?{__document:{...i.decisions.__document,replacementPending:false}}:{})]);
 });res.status(201).json({ok:true});
});
onboardingV2.post("/submit",async(req,res)=>{
 assert(req.user.role==="crew",403,"Crew access required.");
 const v=z.object({questionRevision:z.number().int().min(0).optional()}).parse(req.body||{});
 await transaction(async db=>{
  const e=await lockEnrollment(db,req.user.id);checkRevision(e,v.questionRevision);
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
 const v=z.object({approve:z.boolean(),reason:z.string().trim().max(3000).default(""),training:z.array(z.string()).default([]),revision:z.number().int().min(1),changes:changesSchema.default([])}).parse(req.body);
 assert(v.approve?trainingRequirements.every(t=>v.training.includes(t)):v.reason.length>=3,422,v.approve?"Confirm all supervisor training requirements.":"Explain why the entire submission is rejected.");
 await transaction(async db=>{
  const e=await lockEnrollment(db,req.params.member);
  assert(!e.completed_at&&e.submission_status==="Submitted"&&e.submission_revision===v.revision,409,"This submission has changed. Reopen it before reviewing.");
  const items=(await db.query("SELECT "+itemFields+" FROM legalflow.onboarding_items WHERE member=$1 ORDER BY position,id FOR UPDATE",[e.member])).rows;
  if(!v.approve){
   assert(v.changes.length,422,"Select the answers, new questions, removals or documents that require changes.");
   await personalize(db,req.user,e,items,v.changes,true);
   await db.query("UPDATE legalflow.onboarding_enrollments SET submission_status='Changes requested',submission_note=$2,next_from=now() WHERE member=$1",[e.member,v.reason]);
   await audit(db,req.user,"onboarding.packet.rejected",e.member);
   await automatic(db,"onboarding_changes","packet:"+e.member+":"+e.submission_revision,e.member,{reason:v.reason});
   return;
  }
  assert(!v.changes.length,422,"Request corrections before approving changed questions.");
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
