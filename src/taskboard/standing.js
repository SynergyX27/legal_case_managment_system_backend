import {onboardingReady} from "../controllers/onboarding.controller.js";
import {escalateTravel} from "./travel-compliance.js";
import {can} from "../services/access.service.js";
import {standingState,getStartingKpi} from "./standing-policy.js";
import {randomUUID} from "node:crypto";
import {z} from "zod";
import {pool,transaction} from "../config/database.js";
import {assert} from "../utils/errors.js";
import {summary} from "./field-reports.js";
import {ppiAction,ppiCheckpoint} from "./ppi.js";

export {standingState} from "./standing-policy.js";
async function access(db,user,member,write=false){
 const p=(await db.query("SELECT p.manager_id,u.status FROM legalflow.crew_profiles p JOIN legalflow.users u ON u.id=p.user_id WHERE p.user_id=$1 AND u.deleted_at IS NULL",[member])).rows[0];
 assert(p && (user.role==="owner" || user.role==="manager"&&(p.manager_id===user.id || !!(await db.query("SELECT 1 FROM legalflow.task_crew tc JOIN legalflow.task_assignments a ON a.id=tc.assignment_id LEFT JOIN legalflow.cases c ON c.id=a.case_id WHERE tc.user_id=$1 AND COALESCE(a.data->>'attendanceManagerId',c.manager_id,a.standalone_manager_id)=$2 LIMIT 1",[member,user.id])).rowCount) || !write&&user.role==="crew"&&user.id===member),403,"Crew standing access unavailable.");
 if(write)assert(can(user,"kpi.manage"),403,"KPI management permission required.");
 return p;
}
async function event(db,member,kind,amount,reason,actor=null,category=null,requirements=[]){
 const id=randomUUID();
 await db.query("INSERT INTO legalflow.crew_standing_events(id,member,kind,amount,reason,actor,category,requirements) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",[id,member,kind,amount,reason,actor,category,JSON.stringify(requirements)]);
 return id;
}
// Send a clearly labeled system message in the crew member's office conversation.
async function notify(db,member,message){
 await db.query("INSERT INTO legalflow.notifications(id,user_id,kind,text,link) VALUES($1,$2,'crew-standing',$3,'/task-board')",[randomUUID(),member,message]);
 await db.query("INSERT INTO legalflow.crew_standing_events(id,member,kind,reason) VALUES($1,$2,'notice',$3)",[randomUUID(),member,message]);
 const manager=(await db.query("SELECT COALESCE((SELECT COALESCE(a.data->>'attendanceManagerId',c.manager_id,a.standalone_manager_id) FROM legalflow.task_crew tc JOIN legalflow.task_assignments a ON a.id=tc.assignment_id LEFT JOIN legalflow.cases c ON c.id=a.case_id WHERE tc.user_id=$1 ORDER BY a.updated_at DESC LIMIT 1),p.manager_id) AS manager_id FROM legalflow.crew_profiles p WHERE p.user_id=$1",[member])).rows[0]?.manager_id;
 if(!manager||manager===member)return;
 const pair=[member,manager].sort().join(":");
 const conversation=(await db.query("INSERT INTO legalflow.conversations(id,pair) VALUES($1,$2) ON CONFLICT(pair) DO UPDATE SET pair=excluded.pair RETURNING id",[randomUUID(),pair])).rows[0].id;
 for(const id of [member,manager])await db.query("INSERT INTO legalflow.conversation_members(conversation_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING",[conversation,id]);
 await db.query("INSERT INTO legalflow.messages(id,conversation_id,user_id,text) VALUES($1,$2,$3,$4)",[randomUUID(),conversation,manager,"[Relmm automatic notice] "+message]);
}
export async function standing(db,user,member){
 await access(db,user,member);
 await db.query("INSERT INTO legalflow.crew_standing(member) VALUES($1) ON CONFLICT DO NOTHING",[member]);
 let s=(await db.query("SELECT *, (now() AT TIME ZONE 'UTC')::date - recovery_day AS elapsed FROM legalflow.crew_standing WHERE member=$1 FOR UPDATE",[member])).rows[0];
 const elapsed=Math.max(0,Number(s.elapsed));
 const now=new Date(), start=new Date(+now-30*86400000);
 const report=await summary(member,start,now,db);
 const initial=(await db.query("SELECT initial_kpi FROM legalflow.crew_onboarding WHERE member=$1",[member])).rows[0];
 const startingKpi=initial?Number(initial.initial_kpi):await getStartingKpi(db);
 const legacy=(await db.query("SELECT data->>'performance' AS adjustment FROM legalflow.crew_profiles WHERE user_id=$1",[member])).rows[0];
 if(elapsed){
  const current=(report.kpi.score??startingKpi)+Number(s.adjustment)+(Number(legacy?.adjustment)||0);
  const amount=current==null?0:Math.round(Math.min(elapsed*Number(s.recovery),Math.max(0,100-current))*10)/10;
  await db.query("UPDATE legalflow.crew_standing SET adjustment=adjustment+$2,recovery_day=(now() AT TIME ZONE 'UTC')::date WHERE member=$1",[member,amount]);
  await event(db,member,"recovery",amount,"Daily KPI recovery");
  s.adjustment=Number(s.adjustment)+amount;
  if(amount>0)await notify(db,member,`Daily KPI recovery applied: +${amount.toFixed(1)} points.`);
 }
 const open=(await db.query("SELECT id,category,reason,requirements,created_at FROM legalflow.crew_standing_events WHERE member=$1 AND kind='violation' AND resolved_at IS NULL ORDER BY created_at DESC",[member])).rows;
 const result=standingState(report.kpi.score,Number(s.adjustment)+(Number(legacy?.adjustment)||0),open.length,s.last_activity,s.inactivity_days,Date.now(),startingKpi);
 return {...result,metrics:report.kpi,baseScore:report.kpi.score,timeScore:report.efficiency,rank:s.rank,recovery:Number(s.recovery),inactivityDays:s.inactivity_days,violations:open,hours:report.hours,assignmentTotal:report.assignmentTotal,adjustment:Number(s.adjustment)};
}
export async function requireAssignable(db,member){
 const paused=(await db.query("SELECT data->>'availabilityPaused' AS paused FROM legalflow.crew_profiles WHERE user_id=$1",[member])).rows[0]?.paused;
 assert(paused!=="true",409,"This crew member is marked unavailable by the office.");
 const active=(await db.query("SELECT 1 FROM legalflow.users WHERE id=$1 AND status='Active' AND deleted_at IS NULL",[member])).rowCount;
 assert(active,409,"Only active crew members can receive assignments.");
 await escalateTravel(db,member);
 const r=await standing(db,{role:"owner"},member);
 assert(r.status!=="Deactivated" && r.status!=="Restricted",409,"Resolve this crew member’s KPI or restrictions before assigning new work.");
}
export function standingRoutes(router){
 router.get("/standing/:member",async(req,res)=>{
  const result=await transaction(async db=>{
   await access(db,req.user,req.params.member);
   
   const value=await standing(db,req.user,req.params.member);
   const history=(await db.query("SELECT id,kind,amount,category,reason,requirements,resolved_at,resolution,created_at FROM legalflow.crew_standing_events WHERE member=$1 ORDER BY created_at DESC LIMIT 200",[req.params.member])).rows;
   const counts=(await db.query("SELECT category,count(*)::int AS total,count(*) FILTER(WHERE created_at>=now()-interval '24 hours')::int AS day,count(*) FILTER(WHERE created_at>=now()-interval '7 days')::int AS week,count(*) FILTER(WHERE created_at>=now()-interval '30 days')::int AS month,count(*) FILTER(WHERE created_at>=now()-interval '365 days')::int AS year FROM legalflow.crew_standing_events WHERE member=$1 AND kind='violation' GROUP BY category",[req.params.member])).rows;
   return {...value,history,counts};
  });res.set("Cache-Control","private, no-store").json(result);
 });
 router.get("/performance/:member/profile",async(req,res)=>{
  await access(pool,req.user,req.params.member);
  const row=(await pool.query("SELECT id,name FROM legalflow.users WHERE id=$1 AND deleted_at IS NULL",[req.params.member])).rows[0];
  res.set("Cache-Control","private, no-store").json(row);
 });
 // Independently paginated records for the full management workspace.
 router.get("/standing/:member/records/:kind",async(req,res)=>{
  const kind=z.enum(["assignments","history","violations","attendance"]).parse(req.params.kind);
  const q=z.object({page:z.coerce.number().int().min(1).max(100000).default(1),limit:z.coerce.number().int().min(1).max(100).default(25),search:z.string().trim().max(200).default(""),status:z.string().max(60).default(""),start:z.string().date().optional(),end:z.string().date().optional()}).parse(req.query);
  await access(pool,req.user,req.params.member,true);
  const args=[req.params.member,q.search,q.status,q.start||null,q.end||null];
  let source,where,columns,order;
  if(kind==="assignments"){
   args.push(req.user.role==="owner",req.user.id);
   source="legalflow.task_assignments a JOIN legalflow.task_crew tc ON tc.assignment_id=a.id LEFT JOIN legalflow.cases c ON c.id=a.case_id";
   columns="a.id,a.data->>'title' AS title,a.data->>'date' AS date,a.data->>'status' AS status,a.data->>'address' AS address,c.number";
   where="tc.user_id=$1 AND ($6::boolean OR coalesce(c.manager_id,a.standalone_manager_id)=$7) AND ($2='' OR concat_ws(' ',a.data->>'title',a.data->>'address',c.number,a.id) ILIKE '%'||$2||'%') AND ($3='' OR a.data->>'status'=$3) AND ($4::date IS NULL OR nullif(a.data->>'date','')::date >= $4) AND ($5::date IS NULL OR nullif(a.data->>'date','')::date <= $5)";
   order="a.data->>'date' DESC NULLS LAST,a.id DESC";
  }else if(kind==="attendance"){
   args.push(req.user.role==="owner",req.user.id);
   source="legalflow.task_time t LEFT JOIN legalflow.task_assignments a ON a.id=t.assignment_id LEFT JOIN legalflow.cases c ON c.id=a.case_id";
   columns="t.id,t.assignment_id,t.started_at,t.ended_at,t.status,a.data->>'title' AS title";
   where="t.user_id=$1 AND ($6::boolean OR (t.assignment_id IS NULL AND EXISTS(SELECT 1 FROM legalflow.crew_profiles p WHERE p.user_id=$1 AND p.manager_id=$7)) OR coalesce(c.manager_id,a.standalone_manager_id)=$7) AND ($2='' OR concat_ws(' ',a.data->>'title',t.id) ILIKE '%'||$2||'%') AND ($3='' OR t.status=$3) AND ($4::date IS NULL OR t.started_at >= $4::date) AND ($5::date IS NULL OR t.started_at < $5::date+interval '1 day')";
   order="t.started_at DESC,t.id DESC";
  }else{
   source="legalflow.crew_standing_events e LEFT JOIN legalflow.users u ON u.id=e.actor";
   columns="e.id,e.kind,e.amount,e.category,e.reason,e.created_at,e.resolved_at,e.resolution,u.name AS actor";
   where="e.member=$1 AND ($2='' OR concat_ws(' ',e.category,e.reason,u.name) ILIKE '%'||$2||'%') AND ($3='' OR e.kind=$3) AND ($4::date IS NULL OR e.created_at >= $4::date) AND ($5::date IS NULL OR e.created_at < $5::date+interval '1 day')";
   if(kind==="violations")where+=" AND e.kind='violation'";
   order="e.created_at DESC,e.id DESC";
  }
  const count=await pool.query(`SELECT count(*)::int AS total FROM ${source} WHERE ${where}`,args);
  const n=args.length;
  const result=await pool.query(`SELECT ${columns} FROM ${source} WHERE ${where} ORDER BY ${order} LIMIT $${n+1} OFFSET $${n+2}`,[...args,q.limit,(q.page-1)*q.limit]);
  res.set("Cache-Control","private, no-store").json({rows:result.rows,total:count.rows[0].total,page:q.page,limit:q.limit});
 });
 router.put("/standing/:member",async(req,res)=>{
  const v=z.object({rank:z.enum(["C1","C2","C3","L1","L2","L3"]).nullable().optional(),recovery:z.number().min(.1).max(1).multipleOf(.1).optional(),inactivityDays:z.number().int().min(1).max(365).optional()}).strict().parse(req.body);
  await transaction(async db=>{await access(db,req.user,req.params.member,true);await standing(db,req.user,req.params.member);
   await db.query("UPDATE legalflow.crew_standing SET rank=CASE WHEN $2 THEN $3 ELSE rank END,recovery=coalesce($4,recovery),inactivity_days=coalesce($5,inactivity_days) WHERE member=$1",[req.params.member,'rank' in v,v.rank??null,v.recovery??null,v.inactivityDays??null]);
   await event(db,req.params.member,"settings",0,"Management updated standing settings",req.user.id);
  });res.json({ok:true});
 });
 router.post("/standing/:member/adjust",async(req,res)=>{
  const v=z.object({amount:z.number().min(-20).max(20).refine(n=>n!==0),reason:z.string().trim().min(3).max(1000)}).parse(req.body);
  await transaction(async db=>{await access(db,req.user,req.params.member,true);await standing(db,req.user,req.params.member);
   await db.query("UPDATE legalflow.crew_standing SET adjustment=adjustment+$2 WHERE member=$1",[req.params.member,v.amount]);
   const id=await event(db,req.params.member,"adjustment",v.amount,v.reason,req.user.id);
   await ppiCheckpoint(db,req.params.member,"kpi-adjust:"+id,"KPI adjustment: "+v.reason,req.user.id);
   await notify(db,req.params.member,`KPI adjustment ${v.amount>0?"+":""}${v.amount}: ${v.reason}`);
  });res.json({ok:true});
 });
 router.post("/standing/:member/violation",async(req,res)=>{
  const v=z.object({category:z.string().trim().min(2).max(100),reason:z.string().trim().min(3).max(1000),deduction:z.number().min(0).max(20),requirements:z.array(z.string().trim().min(2).max(200)).max(20).default([])}).parse(req.body);
  await transaction(async db=>{await access(db,req.user,req.params.member,true);await standing(db,req.user,req.params.member);
   const id=await event(db,req.params.member,"violation",-v.deduction,v.reason,req.user.id,v.category,v.requirements);
   await db.query("UPDATE legalflow.crew_standing SET adjustment=adjustment-$2 WHERE member=$1",[req.params.member,v.deduction]);
   await ppiAction(db,req.params.member,"violation","violation:"+id,"Restriction: "+v.category,req.user.id);
   await ppiCheckpoint(db,req.params.member,"violation-kpi:"+id,"Restriction KPI updated",req.user.id);
   await notify(db,req.params.member,`Restriction: ${v.category}. ${v.reason}. KPI deduction: ${v.deduction}. Review required items in your dashboard.`);
  });res.json({ok:true});
 });
 router.post("/standing/:member/resolve/:id",async(req,res)=>{
  const v=z.object({reason:z.string().trim().min(3).max(1000),completed:z.array(z.string()).default([]),waive:z.boolean().default(false)}).parse(req.body);
  await transaction(async db=>{await access(db,req.user,req.params.member,v.waive);
   if(v.waive)assert(["owner","manager"].includes(req.user.role),403,"Management access required.");
   const row=(await db.query("SELECT * FROM legalflow.crew_standing_events WHERE id=$1 AND member=$2 AND kind='violation' AND resolved_at IS NULL FOR UPDATE",[req.params.id,req.params.member])).rows[0];
   assert(row,404,"Restriction not found.");
   assert(v.waive||row.requirements.every(r=>v.completed.includes(r)),422,"Complete the required items first.");
   await db.query("UPDATE legalflow.crew_standing_events SET resolved_at=now(),resolution=$2 WHERE id=$1",[row.id,v.reason]);
   await event(db,req.params.member,"resolved",0,v.reason,req.user.id,row.category);
  });res.json({ok:true});
 });
}

// Apply recovery to inactive members too. Row locks and recovery_day make
// concurrent instances and restarts safe.
export async function recoverCrewStanding(){
 const {rows}=await pool.query("SELECT p.user_id FROM legalflow.crew_profiles p JOIN legalflow.users u ON u.id=p.user_id WHERE u.deleted_at IS NULL");
 for(const row of rows){
  try{await transaction(async db=>{await escalateTravel(db,row.user_id);await standing(db,{role:"owner"},row.user_id);});}
  catch(error){console.error("Crew standing recovery failed",row.user_id,error.message);}
 }
}
