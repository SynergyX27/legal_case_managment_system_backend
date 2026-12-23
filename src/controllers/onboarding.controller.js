import {withExamples} from "../taskboard/onboarding-examples.js";
import {randomUUID} from "node:crypto";
import {z} from "zod";
import {Router} from "express";
import {fileTypeFromBuffer} from "file-type";
import {pool,transaction} from "../config/database.js";
import {hashPassword} from "../services/password.service.js";
import {can} from "../services/access.service.js";
import {assert} from "../utils/errors.js";
import {audit} from "../models/audit.model.js";
import {initializePpiMember} from "../taskboard/ppi.js";
import {getStartingKpi} from "../taskboard/standing-policy.js";

const trainingRequirements=[
 "Company policies and expectations reviewed","Attendance and call-out procedures explained","Uniform standards reviewed",
 "Work order and authorized removal procedures explained","Safe lifting and team lifting demonstrated","PPE requirements reviewed",
 "Sharp-object and hazardous waste procedures reviewed","Vehicle and trailer inspections reviewed","Load securing demonstrated",
 "Approved disposal locations explained","Property damage reporting reviewed","Before-and-after photography reviewed",
 "Job completion reporting demonstrated","Emergency procedures reviewed"
];
const identity=z.object({
 firstName:z.string().trim().min(1).max(80),lastName:z.string().trim().min(1).max(80),
 email:z.string().trim().email().max(254).transform(s=>s.toLowerCase()),
 username:z.string().trim().min(3).max(60).regex(/^[a-zA-Z0-9._-]+$/).transform(s=>s.toLowerCase()),
 area:z.string().trim().min(2).max(500),password:z.string().min(10).max(128)
});
async function photoData(file){
 assert(file?.buffer && file.buffer.length<=5*1024*1024,422,"Choose a profile photo up to 5 MB.");
 const type=await fileTypeFromBuffer(file.buffer);
 assert(type&&["image/jpeg","image/png","image/webp"].includes(type.mime),422,"Choose a JPEG, PNG or WebP photo.");
 return type.mime;
}
export async function registerEmployee(req,res){
 const v=identity.parse(req.body),mime=await photoData(req.file),hash=await hashPassword(v.password);
 await transaction(async db=>{
  await db.query("SELECT pg_advisory_xact_lock(hashtext('legalflow-user-access'))");
  assert(!(await db.query("SELECT 1 FROM legalflow.users WHERE lower(email)=$1 OR lower(username)=$2",[v.email,v.username])).rowCount,409,"Email or username already registered.");
  const id=randomUUID(),version=randomUUID();
  await db.query("INSERT INTO legalflow.users(id,name,email,username,password_hash,role,status,avatar_version) VALUES($1,$2,$3,$4,$5,'crew','Inactive',$6)",[id,v.firstName+" "+v.lastName,v.email,v.username,hash,version]);
  await db.query("INSERT INTO legalflow.user_avatars(user_id,content,mime,version) VALUES($1,$2,$3,$4)",[id,req.file.buffer,mime,version]);
  await db.query("INSERT INTO legalflow.crew_profiles(user_id,data) VALUES($1,$2)",[id,JSON.stringify({firstName:v.firstName,lastName:v.lastName,area:v.area,arrangement:"Individual",onboarding:{}})]);
  await initializePpiMember(db,id);
  await db.query("INSERT INTO legalflow.crew_standing(member,rank) VALUES($1,'C1')",[id]);
  await db.query("INSERT INTO legalflow.crew_onboarding(member,registration,initial_kpi) VALUES($1,'Pending',$2)",[id,await getStartingKpi(db)]);
  await audit(db,null,"employee.registration.submitted",id);
 });
 res.status(201).json({ok:true,status:"Pending"});
}

// Existing accounts remain usable. Newly created office accounts start onboarding immediately.
export async function assignOnboarding(db,member,reviewer=null){
 const t=(await db.query("SELECT id,questions FROM legalflow.onboarding_templates WHERE active=true")).rows[0];
 assert(t,503,"No active onboarding questionnaire is configured.");
 await db.query(`INSERT INTO legalflow.crew_onboarding(member,registration,status,template_id,questions,registration_reviewer,reviewed_at,initial_kpi)
 VALUES($1,'Approved','In progress',$2,$3,$4,now(),$5)
 ON CONFLICT(member) DO UPDATE SET registration='Approved',status='In progress',template_id=excluded.template_id,questions=excluded.questions,
 registration_reviewer=excluded.registration_reviewer,reviewed_at=now()`,[member,t.id,JSON.stringify(t.questions),reviewer,await getStartingKpi(db)]);
}
export async function onboardingReady(db,member){
 const r=(await db.query("SELECT status FROM legalflow.crew_onboarding WHERE member=$1",[member])).rows[0];
 return !r||r.status==="Completed";
}
const authorized=(u,key)=>["owner","manager"].includes(u.role)&&can(u,key);
const permit=(u,key)=>assert(authorized(u,key),403,"Onboarding permission required.");
export const onboardingRouter=Router();
onboardingRouter.get("/mine",async(req,res)=>{
 assert(req.user.role==="crew",403,"Employee access required.");
 const row=(await pool.query("SELECT status,questions,answers,review_note FROM legalflow.crew_onboarding WHERE member=$1",[req.user.id])).rows[0];
 res.json(row?{...row,questions:withExamples(row.questions)}:null);
});
const answersSchema=z.record(z.string().max(3000));
onboardingRouter.put("/mine",async(req,res)=>{
 assert(req.user.role==="crew",403,"Employee access required.");
 const v=z.object({answers:answersSchema,submit:z.boolean().default(false)}).parse(req.body);
 await transaction(async db=>{
  const row=(await db.query("SELECT * FROM legalflow.crew_onboarding WHERE member=$1 FOR UPDATE",[req.user.id])).rows[0];
  assert(row&&row.registration==="Approved"&&["In progress","Changes requested"].includes(row.status),409,"This questionnaire cannot be edited.");
  const answers=Object.fromEntries(row.questions.map(q=>[q.id,(v.answers[q.id]||"").trim()]));
  if(v.submit)assert(row.questions.every(q=>answers[q.id].length>0),422,"Answer every question before submitting.");
  await db.query("UPDATE legalflow.crew_onboarding SET answers=$2,status=$3 WHERE member=$1",[req.user.id,JSON.stringify(answers),v.submit?"Submitted":"In progress"]);
  await audit(db,req.user,v.submit?"onboarding.submitted":"onboarding.saved",req.user.id);
 });
 res.json({ok:true});
});
onboardingRouter.get("/office",async(req,res)=>{
 assert(authorized(req.user,"employee.approve")||authorized(req.user,"onboarding.review")||authorized(req.user,"onboarding.approve"),403,"Onboarding permission required.");
 const rows=(await pool.query(`SELECT o.*,u.name,u.email,u.username,u.avatar_version,p.data->>'firstName' AS first_name,p.data->>'lastName' AS last_name FROM legalflow.crew_onboarding o
 JOIN legalflow.users u ON u.id=o.member LEFT JOIN legalflow.crew_profiles p ON p.user_id=o.member WHERE u.deleted_at IS NULL ORDER BY o.registered_at DESC`)).rows;
 const canRead=authorized(req.user,"onboarding.review")||authorized(req.user,"onboarding.approve");
 res.json(rows.map(r=>({... (canRead?r:{...r,questions:[],answers:{},review_note:""}),trainingRequirements:canRead?trainingRequirements:[]})));
});
onboardingRouter.post("/:member/registration",async(req,res)=>{
 permit(req.user,"employee.approve");
 const {approve}=z.object({approve:z.boolean()}).parse(req.body);
 await transaction(async db=>{
  const row=(await db.query("SELECT * FROM legalflow.crew_onboarding WHERE member=$1 FOR UPDATE",[req.params.member])).rows[0];
  assert(row?.registration==="Pending",409,"Registration is no longer pending.");
  await db.query("UPDATE legalflow.users SET status=$2,updated_at=now() WHERE id=$1",[req.params.member,approve?"Active":"Inactive"]);
  if(approve){
   if(req.user.role==="manager")await db.query("UPDATE legalflow.crew_profiles SET manager_id=COALESCE(manager_id,$2) WHERE user_id=$1",[req.params.member,req.user.id]);
   await assignOnboarding(db,req.params.member,req.user.id);
  }
  else await db.query("UPDATE legalflow.crew_onboarding SET registration='Rejected',registration_reviewer=$2,reviewed_at=now() WHERE member=$1",[req.params.member,req.user.id]);
  await audit(db,req.user,approve?"employee.approved":"employee.rejected",req.params.member);
 });
 res.json({ok:true});
});
onboardingRouter.post("/:member/review",async(req,res)=>{
 permit(req.user,"onboarding.approve");
 const v=z.object({approve:z.boolean(),note:z.string().trim().max(3000).default(""),training:z.array(z.string()).default([])}).parse(req.body);
 assert(v.approve||v.note.length>=3,422,"A rejection reason is required.");
 if(v.approve)assert(trainingRequirements.every(t=>v.training.includes(t)),422,"Confirm all supervisor training requirements before approval.");
 await transaction(async db=>{
  const row=(await db.query("SELECT status FROM legalflow.crew_onboarding WHERE member=$1 FOR UPDATE",[req.params.member])).rows[0];
  assert(row?.status==="Submitted",409,"Only submitted forms can be reviewed.");
  await db.query("UPDATE legalflow.crew_onboarding SET status=$2,review_note=$3,onboarding_reviewer=$4,completed_at=CASE WHEN $5 THEN now() ELSE NULL END,training_completed=$6 WHERE member=$1",
   [req.params.member,v.approve?"Completed":"Changes requested",v.note,req.user.id,v.approve,JSON.stringify(trainingRequirements.filter(t=>v.training.includes(t)))]);
  await audit(db,req.user,v.approve?"onboarding.approved":"onboarding.changes_requested",req.params.member);
 });
 res.json({ok:true});
});
onboardingRouter.get("/templates",async(req,res)=>{
 permit(req.user,"onboarding.templates");
 res.json((await pool.query("SELECT * FROM legalflow.onboarding_templates ORDER BY active DESC,name")).rows.map(t=>({...t,questions:withExamples(t.questions)})));
});
onboardingRouter.post("/templates",async(req,res)=>{
 permit(req.user,"onboarding.templates");
 const v=z.object({name:z.string().trim().min(2).max(200),questions:z.array(z.object({
  id:z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),section:z.string().min(1).max(100),text:z.string().min(1).max(500),example:z.string().trim().max(1000).optional()
 })).min(1).max(200)}).parse(req.body);
 assert(new Set(v.questions.map(q=>q.id)).size===v.questions.length,422,"Question IDs must be unique.");
 await transaction(async db=>{
  await db.query("SELECT pg_advisory_xact_lock(hashtext('onboarding-template'))");
  await db.query("UPDATE legalflow.onboarding_templates SET active=false WHERE active");
  await db.query("INSERT INTO legalflow.onboarding_templates(id,name,questions,active) VALUES($1,$2,$3,true)",[randomUUID(),v.name,JSON.stringify(v.questions)]);
  await audit(db,req.user,"onboarding.template.published",v.name);
 });
 res.status(201).json({ok:true});
});
