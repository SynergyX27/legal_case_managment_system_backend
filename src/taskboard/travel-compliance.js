import {automatic,formatEta} from "../connect/automatic.js";
import {workdayGpsRoutes} from "./workday-gps.js";
import {isWorkdayGpsEnabled,requireWorkdayGpsEnabled} from "./workday-gps-feature.js";
import {requireAssignmentAcceptance} from "./assignment-acceptance.js";
import {can} from "../services/access.service.js";
import {processSiteVisits} from "./security-visits.js";
import {randomUUID} from "node:crypto";
import {z} from "zod";
import {pool,transaction} from "../config/database.js";
import {assert} from "../utils/errors.js";
import {notify} from "../models/audit.model.js";

import {latePoints} from "./travel-rules.js";
export {latePoints};
export async function policy(db,member){
 return (await db.query("SELECT * FROM legalflow.travel_policies WHERE member=$1",[member])).rows[0]||
 {member,mode:"warning",grace_minutes:5,missing_points:3,late_max:5,require_incident:false,restriction_hours:72};
}
async function office(db,member){
 return (await db.query(`SELECT DISTINCT u.id FROM legalflow.users u LEFT JOIN legalflow.crew_profiles p ON p.user_id=$1
 WHERE u.deleted_at IS NULL AND u.status='Active' AND (u.role='owner' OR (u.role='manager' AND u.id=p.manager_id))`,[member])).rows.map(r=>r.id);
}
async function message(db,member,text,assignmentId,etaId){
 for(const recipient of await office(db,member)){
  await notify(db,[recipient],"travel",text,assignmentId ? "/task-board?"+new URLSearchParams({assignment:assignmentId,tab:"Travel",...(etaId?{eta:etaId}:{})}) : "/task-board");
 }
}
// Called once on arrival. Preserve the calculated result for manager review.
export async function recordArrival(db,member,assignment){
 const p=await policy(db,member);
 const eta=(await db.query("SELECT * FROM legalflow.travel_etas WHERE member=$1 AND assignment_id=$2 AND arrived_at IS NULL ORDER BY sent_at DESC LIMIT 1 FOR UPDATE",[member,assignment])).rows[0];
 if(!eta){
  if(p.mode==="off")return;
  const key=(await db.query("SELECT id FROM legalflow.task_time WHERE user_id=$1 AND assignment_id IS NULL AND ended_at IS NULL",[member])).rows[0];
  const added=await db.query("INSERT INTO legalflow.travel_alerts(id,member,assignment_id,shift_id,kind) VALUES($1,$2,$3,$4,'missing-eta') ON CONFLICT DO NOTHING RETURNING id",[randomUUID(),member,assignment,key?.id||null]);
  if(added.rowCount){
   const info=(await db.query(`SELECT u.name,a.data->>'title' AS title,a.data->>'date' AS date FROM legalflow.users u CROSS JOIN legalflow.task_assignments a WHERE u.id=$1 AND a.id=$2`,[member,assignment])).rows[0];
   let enforced=false;
   if(p.mode==="enforce"&&key){
    enforced=true;
    await db.query("UPDATE legalflow.task_time SET ended_at=now(),status='Pending' WHERE id=$1",[key.id]);
    await db.query("INSERT INTO legalflow.crew_standing(member) VALUES($1) ON CONFLICT DO NOTHING",[member]);
    await db.query("UPDATE legalflow.crew_standing SET adjustment=adjustment-$2 WHERE member=$1",[member,p.missing_points]);
    await db.query("INSERT INTO legalflow.crew_standing_events(id,member,kind,amount,reason,category) VALUES($1,$2,'adjustment',$3,$4,'Missing ETA')",[randomUUID(),member,-p.missing_points,"Missing ETA: "+(info.title||assignment)]);
    await db.query("UPDATE legalflow.travel_alerts SET reviewed_at=now(),review_reason='Automatic enforcement',deducted_points=$2 WHERE id=$1",[added.rows[0].id,p.missing_points]);
   }
   await message(db,member,`${info.name} recorded arrival without an ETA for ${info.title||"service"} · ${info.date||"date unavailable"}. ${enforced?"Workday clock closed and "+p.missing_points+" points deducted.":"Review travel flag and decide whether to apply KPI points."}`,assignment);
   await automatic(db,"missing_eta",added.rows[0].id,member,{assignment:info.title||"your service",reason:enforced?"Your workday clock was closed and "+p.missing_points+" KPI points were deducted.":"Management may review the missing ETA."},{assignmentId:assignment,officeAlreadyNotified:true});
  }
  return;
 }
 const now=new Date(),seconds=(+now-+new Date(eta.expected_at))/1000,points=p.mode==="off"?0:latePoints(seconds,p.grace_minutes,p.late_max);
 await db.query("UPDATE legalflow.travel_etas SET arrived_at=$2,result=$3 WHERE id=$1",[eta.id,now,JSON.stringify({lateSeconds:Math.max(0,seconds),suggestedPoints:points,mode:p.mode})]);
 const minutes=Math.max(0,Math.ceil(seconds/60));
 const label=points ? `Arrival is ${minutes} minutes after the ETA (grace period: ${p.grace_minutes} min). ${p.mode==="enforce"?`Suggested KPI deduction: ${points} points. Review GPS and incident reports before applying.`:"Warning only; no deduction applied."}` : `Travel completed within the ETA grace period. No KPI deduction is needed.`;
 await message(db,member,label,assignment,eta.id);
 {
  const title=(await db.query("SELECT data->>'title' AS title FROM legalflow.task_assignments WHERE id=$1",[assignment])).rows[0]?.title||"your service";
  await automatic(db,seconds<0?"arrival_early":seconds>p.grace_minutes*60?"arrival_late":"arrival_on_time",eta.id,member,{assignment:title,minutes,reason:points&&p.mode==="enforce"?"Management may review a suggested deduction of "+points+" points.":"No automatic deduction was applied."},{assignmentId:assignment,officeAlreadyNotified:true});
 }
}
export async function escalateTravel(db,member){
 const p=await policy(db,member);
 if(p.mode!=="enforce")return;
 const overdue=(await db.query(`SELECT * FROM legalflow.travel_etas WHERE member=$1 AND arrived_at IS NOT NULL
 AND (result->>'suggestedPoints')::int>0 AND incident IS NULL AND reviewed_at IS NULL AND restriction_event IS NULL
 AND arrived_at < now()-$2*interval '1 hour' FOR UPDATE`,[member,p.restriction_hours||72])).rows;
 for(const e of overdue){
  const id=randomUUID();
  await db.query("INSERT INTO legalflow.crew_standing_events(id,member,kind,reason,category,requirements) VALUES($1,$2,'violation','Overdue travel incident report','Travel report overdue',$3::jsonb)",[id,member,JSON.stringify(["Submit incident report"])]);
  await db.query("UPDATE legalflow.travel_etas SET restriction_event=$2 WHERE id=$1",[e.id,id]);
  await automatic(db,"travel_overdue",id,member,{}, {assignmentId:e.assignment_id});
 }
}
export function travelComplianceRoutes(router,assignment){
 workdayGpsRoutes(router);
 router.post("/shift-gps/start",async(req,res)=>{
  assert(req.user.role==="crew",403,"Crew access required.");
  requireWorkdayGpsEnabled();
  const session=await transaction(async db=>{
   const shift=(await db.query("SELECT id FROM legalflow.task_time WHERE user_id=$1 AND assignment_id IS NULL AND ended_at IS NULL AND break_started_at IS NULL FOR UPDATE",[req.user.id])).rows[0];
   assert(shift,409,"Clock in and resume work before starting location sharing.");
   const existing=(await db.query("SELECT id,shift_id FROM legalflow.shift_location_sessions WHERE member=$1 AND ended_at IS NULL",[req.user.id])).rows[0];
   if(existing?.shift_id===shift.id)return existing;
   if(existing)await db.query("UPDATE legalflow.shift_location_sessions SET ended_at=now() WHERE id=$1",[existing.id]);
   return (await db.query("INSERT INTO legalflow.shift_location_sessions(id,shift_id,member) VALUES($1,$2,$3) RETURNING id,shift_id",[randomUUID(),shift.id,req.user.id])).rows[0];
  });
  res.json(session);
 });
 router.post("/shift-gps/sessions/:id/stop",async(req,res)=>{
  assert(req.user.role==="crew",403,"Crew access required.");
  await pool.query("UPDATE legalflow.shift_location_sessions SET ended_at=coalesce(ended_at,now()) WHERE id=$1 AND member=$2",[z.string().uuid().parse(req.params.id),req.user.id]);
  res.json({ok:true});
 });
 router.get("/shift-gps",async(req,res)=>{
  assert(req.user.role==="crew",403,"Crew access required.");
  res.set("Cache-Control","private, no-store");
  if(!isWorkdayGpsEnabled())return res.json({workdayGpsEnabled:false,shiftId:null,sessionId:null});
  const row=(await pool.query(`SELECT t.id,s.id AS session_id FROM legalflow.task_time t
   LEFT JOIN legalflow.shift_location_sessions s ON s.shift_id=t.id AND s.member=t.user_id AND s.ended_at IS NULL
   WHERE t.user_id=$1 AND t.assignment_id IS NULL AND t.ended_at IS NULL AND t.break_started_at IS NULL
   ORDER BY t.started_at DESC LIMIT 1`,[req.user.id])).rows[0];
  res.json({workdayGpsEnabled:true,shiftId:row?.id||null,sessionId:row?.session_id||null});
 });
 router.post("/shift-gps/:id/points",async(req,res)=>{
  assert(req.user.role==="crew",403,"Crew access required.");
  requireWorkdayGpsEnabled();
  const points=z.array(z.object({at:z.string().datetime(),lat:z.number().min(-90).max(90),lng:z.number().min(-180).max(180),accuracy:z.number().nonnegative().nullable()})).min(1).max(200).parse(req.body);
  await transaction(async db=>{
   const shift=(await db.query("SELECT * FROM legalflow.task_time WHERE id=$1 AND user_id=$2 AND assignment_id IS NULL AND ended_at IS NULL FOR UPDATE",[req.params.id,req.user.id])).rows[0];
   assert(shift,409,"Workday clock has ended.");
   const sessionId=z.string().uuid().parse(req.get("X-Location-Session"));
   const session=(await db.query("SELECT * FROM legalflow.shift_location_sessions WHERE id=$1 AND member=$2 AND shift_id=$3 AND ended_at IS NULL FOR UPDATE",[sessionId,req.user.id,req.params.id])).rows[0];
   assert(session,409,"Location sharing has stopped.");
   if(shift.break_started_at)return;
   await db.query(`INSERT INTO legalflow.shift_positions(shift_id,at,lat,lng,accuracy)
    SELECT $1,p.at,p.lat,p.lng,p.accuracy FROM jsonb_to_recordset($2::jsonb) AS p(at timestamptz,lat float8,lng float8,accuracy float8)
    WHERE p.at >= $3 AND p.at <= now()+interval '10 seconds' ON CONFLICT DO NOTHING`,[shift.id,JSON.stringify(points),session.started_at]);
   const accepted=(await db.query("SELECT at,lat,lng,accuracy FROM legalflow.shift_positions WHERE shift_id=$1 AND at=ANY($2::timestamptz[]) ORDER BY at",[shift.id,points.map(p=>p.at)])).rows;
   await processSiteVisits(db,req.user.id,accepted.map(p=>({...p,at:new Date(p.at).toISOString()})));
   const returns=(await db.query(`SELECT DISTINCT s.assignment_id,a.data->>'title' AS title
    FROM legalflow.field_site_points s JOIN legalflow.task_assignments a ON a.id=s.assignment_id
    JOIN legalflow.shift_positions p ON p.shift_id=$1 AND p.at>s.at+interval '15 minutes'
    WHERE s.user_id=$2 AND s.action='departure' AND s.at >= (SELECT started_at FROM legalflow.task_time WHERE id=$1) AND coalesce(s.accuracy,100)<=100 AND coalesce(p.accuracy,100)<=100
    AND abs(p.lat-s.lat)<0.0007 AND abs(p.lng-s.lng)*cos(radians(p.lat))<0.0007`,[shift.id,req.user.id])).rows;
   for(const r of returns){
    const alert=await db.query("INSERT INTO legalflow.travel_alerts(id,member,assignment_id,shift_id,kind) VALUES($1,$2,$3,$4,'return') ON CONFLICT DO NOTHING RETURNING id",[randomUUID(),req.user.id,r.assignment_id,shift.id]);
    if(alert.rowCount){await message(db,req.user.id,`Possible return to ${r.title||"a previous site"} detected. Check the GPS history before taking action.`,r.assignment_id);await automatic(db,"travel_return",alert.rows[0].id,req.user.id,{assignment:r.title||"a previous site"},{assignmentId:r.assignment_id,officeAlreadyNotified:true});}
   }
  });res.json({ok:true});
 });
 router.post("/travel-eta/:id/review",async(req,res)=>{
  const v=z.object({reason:z.string().trim().min(3).max(2000),deduction:z.number().int().min(0).max(5)}).parse(req.body);
  await transaction(async db=>{
   const e=(await db.query("SELECT * FROM legalflow.travel_etas WHERE id=$1 FOR UPDATE",[z.string().uuid().parse(req.params.id)])).rows[0];
   assert(e,404,"ETA not found.");await authorize(req.user,e.member,e.assignment_id);
   assert(!e.reviewed_at,409,"This ETA has already been reviewed.");
   const p=await policy(db,e.member);
   assert(p.mode!=="off"&&e.result?.suggestedPoints>0,409,"A late arrival with an enabled travel policy is required.");
   assert(v.deduction<=e.result.suggestedPoints,422,"Deduction exceeds the suggested points.");
   await db.query("UPDATE legalflow.travel_etas SET reviewed_by=$2,review_reason=$3,reviewed_at=now() WHERE id=$1",[e.id,req.user.id,v.reason]);
   if(v.deduction){
    await db.query("INSERT INTO legalflow.crew_standing(member) VALUES($1) ON CONFLICT DO NOTHING",[e.member]);
    await db.query("UPDATE legalflow.crew_standing SET adjustment=adjustment-$2 WHERE member=$1",[e.member,v.deduction]);
    await db.query("INSERT INTO legalflow.crew_standing_events(id,member,kind,amount,reason,actor,category) VALUES($1,$2,'adjustment',$3,$4,$5,'Late arrival')",[randomUUID(),e.member,-v.deduction,v.reason,req.user.id]);
   }
   await automatic(db,"travel_review",e.id,e.member,{reason:v.reason,points:v.deduction},{assignmentId:e.assignment_id});
  });res.json({ok:true});
 });
 router.get("/travel-policy/:member",async(req,res)=>{
  await authorize(req.user,req.params.member);res.json(await policy(pool,req.params.member));
 });
 async function authorize(user,member,assignmentId){
  const p=(await pool.query(`SELECT p.manager_id, EXISTS(
   SELECT 1 FROM legalflow.task_crew tc JOIN legalflow.task_assignments a ON a.id=tc.assignment_id
   LEFT JOIN legalflow.cases c ON c.id=a.case_id WHERE tc.user_id=p.user_id
   AND ($2::text IS NULL OR a.id=$2)
   AND coalesce(a.data->>'attendanceManagerId',c.manager_id,a.standalone_manager_id)=$3
  ) AS responsible FROM legalflow.crew_profiles p WHERE p.user_id=$1`,[member,assignmentId||null,user.id])).rows[0];
  assert(p&&(user.role==="owner"||user.role==="manager"&&(p.responsible||(!assignmentId&&p.manager_id===user.id))),403,"Crew management access required.");
 }
 router.put("/travel-policy/:member",async(req,res)=>{
  assert(can(req.user,"kpi.manage"),403,"KPI management permission required.");
  await authorize(req.user,req.params.member);
  const v=z.object({mode:z.enum(["off","warning","enforce"]),graceMinutes:z.number().int().min(0).max(60),missingPoints:z.number().int().min(1).max(5),lateMax:z.number().int().min(2).max(5),restrictionHours:z.number().int().min(1).max(720).default(72)}).parse(req.body);
  await pool.query(`INSERT INTO legalflow.travel_policies(member,mode,grace_minutes,missing_points,late_max,updated_by,restriction_hours) VALUES($1,$2,$3,$4,$5,$6,$7)
   ON CONFLICT(member) DO UPDATE SET mode=excluded.mode,grace_minutes=excluded.grace_minutes,missing_points=excluded.missing_points,late_max=excluded.late_max,restriction_hours=excluded.restriction_hours,updated_by=excluded.updated_by,updated_at=now()`,[req.params.member,v.mode,v.graceMinutes,v.missingPoints,v.lateMax,req.user.id,v.restrictionHours]);
  res.json(await policy(pool,req.params.member));
 });
 router.post("/travel-eta",async(req,res)=>{
  assert(req.user.role==="crew",403,"Crew access required.");
  const v=z.object({destination:z.string().min(1).max(200),quote:z.object({member:z.string(),destination:z.string(),lat:z.number().min(-90).max(90),lng:z.number().min(-180).max(180),seconds:z.number().int().nonnegative(),meters:z.number().int().nonnegative(),until:z.number(),signature:z.string()})}).parse(req.body);
  // Verify the same signed quote used by the drive endpoint.
  const {verifyQuote}=await import("./drives.js");verifyQuote(req.user.id,v.destination,v.quote);
  const job=await transaction(db=>assignment(db,req.user,v.destination));
  assert(!["Completed","Cancelled"].includes(job.data.status),409,"Service is closed.");
  const result=await transaction(async db=>{
   await requireAssignmentAcceptance(db,req.user.id,v.destination);
   const recent=(await db.query("SELECT id FROM legalflow.travel_etas WHERE member=$1 AND assignment_id=$2 AND arrived_at IS NULL AND sent_at>now()-interval '1 minute' ORDER BY sent_at DESC LIMIT 1",[req.user.id,v.destination])).rows[0];
   if(recent){
    const updated=(await db.query("UPDATE legalflow.travel_etas SET expected_at=now()+$2*interval '1 second',planned_seconds=$2,origin_lat=$3,origin_lng=$4 WHERE id=$1 RETURNING *",[recent.id,v.quote.seconds,v.quote.lat,v.quote.lng])).rows[0];
    await message(db,req.user.id,`${req.user.name} updated the ETA for ${job.data.title||"the next service"} to ${updated.expected_at.toISOString()}.`,v.destination,updated.id);
    await automatic(db,"eta_updated",updated.id+":"+new Date(updated.expected_at).toISOString(),req.user.id,{assignment:job.data.title||"your service",eta:formatEta(updated.expected_at)},{assignmentId:v.destination,officeAlreadyNotified:true});
    return updated;
   }
   const id=randomUUID();
   const row=(await db.query("INSERT INTO legalflow.travel_etas(id,member,assignment_id,expected_at,planned_seconds,origin_lat,origin_lng) VALUES($1,$2,$3,now()+$4*interval '1 second',$4,$5,$6) RETURNING *",[id,req.user.id,v.destination,v.quote.seconds,v.quote.lat,v.quote.lng])).rows[0];
   await message(db,req.user.id,`${req.user.name} expects to arrive at ${job.data.title||"the next service"} at ${row.expected_at.toISOString()}.`,v.destination,row.id);
   await automatic(db,"eta_submitted",row.id,req.user.id,{assignment:job.data.title||"your service",eta:formatEta(row.expected_at)},{assignmentId:v.destination,officeAlreadyNotified:true});
   return row;
  });res.json(result);
 });
 router.post("/travel-eta/:id/incident",async(req,res)=>{
  const v=z.object({reason:z.string().trim().min(3).max(2000)}).parse(req.body);
  const etaId=z.string().uuid().parse(req.params.id);
  await transaction(async db=>{
   const r=await db.query("UPDATE legalflow.travel_etas SET incident=$3,incident_at=now() WHERE id=$1 AND member=$2 RETURNING id,assignment_id",[etaId,req.user.id,v.reason]);
   assert(r.rowCount,404,"ETA not found.");
   const report=(await db.query("INSERT INTO legalflow.travel_incident_reports(id,eta_id,member,reason) VALUES($1,$2,$3,$4) RETURNING *",[randomUUID(),etaId,req.user.id,v.reason])).rows[0];
   await notify(db,await office(db,req.user.id),"travel_incident",req.user.name+" submitted a travel incident report.","/task-board?"+new URLSearchParams({assignment:r.rows[0].assignment_id,tab:"Travel",eta:etaId}));
   await automatic(db,"travel_incident",report.id,req.user.id,{}, {assignmentId:r.rows[0].assignment_id,officeAlreadyNotified:true});
   res.json({ok:true,report});
  });
 });
 router.get("/travel-eta/:id/gps",async(req,res)=>{
  const id=z.string().uuid().parse(req.params.id);
  const e=(await pool.query("SELECT * FROM legalflow.travel_etas WHERE id=$1",[id])).rows[0];
  assert(e,404,"ETA not found.");await authorize(req.user,e.member,e.assignment_id);
  requireWorkdayGpsEnabled(); // This legacy ETA view reads workday points, not Drive GPS points.
  const points=(await pool.query(`SELECT p.at,p.lat,p.lng,p.accuracy FROM legalflow.shift_positions p
   JOIN legalflow.task_time t ON t.id=p.shift_id WHERE t.user_id=$1 AND p.at BETWEEN $2 AND coalesce($3::timestamptz,now())
   ORDER BY p.at LIMIT 5000`,[e.member,e.sent_at,e.arrived_at])).rows;
  res.set("Cache-Control","private, no-store").json({points,plannedSeconds:e.planned_seconds,actualSeconds:e.arrived_at?Math.max(0,(+new Date(e.arrived_at)-+new Date(e.sent_at))/1000):null});
 });
 router.get("/assignment-travel-alerts/:assignment",async(req,res)=>{
  assert(["owner","manager"].includes(req.user.role),403,"Office access required.");
  const job=await transaction(db=>assignment(db,req.user,req.params.assignment));
  const rows=(await pool.query(`SELECT t.*,u.name AS member_name,a.data->>'title' AS title,a.data->>'date' AS service_date
   FROM legalflow.travel_alerts t JOIN legalflow.users u ON u.id=t.member
   JOIN legalflow.task_assignments a ON a.id=t.assignment_id LEFT JOIN legalflow.cases c ON c.id=a.case_id
   WHERE t.assignment_id=$1 AND t.kind='missing-eta' AND ($2='owner' OR coalesce(a.data->>'attendanceManagerId',c.manager_id,a.standalone_manager_id)=$3)
   ORDER BY t.created_at DESC`,[job.id,req.user.role,req.user.id])).rows;
  res.set("Cache-Control","private, no-store").json(rows);
 });
 router.post("/travel-alerts/:id/review",async(req,res)=>{
  assert(["owner","manager"].includes(req.user.role),403,"Office access required.");
  const v=z.object({deduction:z.number().int().min(0).max(5),reason:z.string().trim().min(3).max(2000)}).parse(req.body);
  await transaction(async db=>{
   const t=(await db.query(`SELECT t.*,coalesce(a.data->>'attendanceManagerId',c.manager_id,a.standalone_manager_id) AS manager
    FROM legalflow.travel_alerts t JOIN legalflow.task_assignments a ON a.id=t.assignment_id LEFT JOIN legalflow.cases c ON c.id=a.case_id
    WHERE t.id=$1 AND t.kind='missing-eta' FOR UPDATE OF t`,[z.string().uuid().parse(req.params.id)])).rows[0];
   assert(t,404,"Travel flag not found.");assert(req.user.role==="owner"||t.manager===req.user.id,403,"Manager access required.");
   assert(!t.reviewed_at,409,"This flag has already been reviewed.");
   await db.query("UPDATE legalflow.travel_alerts SET reviewed_at=now(),reviewed_by=$2,review_reason=$3,deducted_points=$4 WHERE id=$1",[t.id,req.user.id,v.reason,v.deduction]);
   if(v.deduction){
    await db.query("INSERT INTO legalflow.crew_standing(member) VALUES($1) ON CONFLICT DO NOTHING",[t.member]);
    await db.query("UPDATE legalflow.crew_standing SET adjustment=adjustment-$2 WHERE member=$1",[t.member,v.deduction]);
    await db.query("INSERT INTO legalflow.crew_standing_events(id,member,kind,amount,reason,actor,category) VALUES($1,$2,'adjustment',$3,$4,$5,'Missing ETA')",[randomUUID(),t.member,-v.deduction,v.reason,req.user.id]);
   }
   await automatic(db,"missing_eta_review",t.id,t.member,{reason:v.reason,points:v.deduction},{assignmentId:t.assignment_id});
  });res.json({ok:true});
 });
 router.get("/assignment-travel/:assignment",async(req,res)=>{
  assert(["owner","manager"].includes(req.user.role),403,"Office access required.");
  const job=await transaction(db=>assignment(db,req.user,req.params.assignment));
  const rows=(await pool.query(`SELECT e.*,u.name AS member_name,coalesce((SELECT json_agg(r ORDER BY r.submitted_at DESC)
    FROM legalflow.travel_incident_reports r WHERE r.eta_id=e.id),'[]'::json) AS reports FROM legalflow.travel_etas e
   JOIN legalflow.users u ON u.id=e.member JOIN legalflow.task_assignments a ON a.id=e.assignment_id LEFT JOIN legalflow.cases c ON c.id=a.case_id WHERE e.assignment_id=$1 AND ($2='owner' OR coalesce(a.data->>'attendanceManagerId',c.manager_id,a.standalone_manager_id)=$3) ORDER BY e.sent_at DESC LIMIT 100`,[job.id,req.user.role,req.user.id])).rows;
  res.json(rows);
 });
 router.get("/travel-eta/:member",async(req,res)=>{
  await authorize(req.user,req.params.member);
  const page=z.coerce.number().int().min(0).max(100000).parse(req.query.page||0);
  const search=String(req.query.search||"").slice(0,200);
  const rows=(await pool.query(`SELECT e.*,a.data->>'title' AS title,coalesce((SELECT json_agg(r ORDER BY r.submitted_at DESC)
   FROM legalflow.travel_incident_reports r WHERE r.eta_id=e.id),'[]'::json) AS reports FROM legalflow.travel_etas e
   JOIN legalflow.task_assignments a ON a.id=e.assignment_id LEFT JOIN legalflow.cases c ON c.id=a.case_id
   WHERE e.member=$1 AND ($5='owner' OR coalesce(a.data->>'attendanceManagerId',c.manager_id,a.standalone_manager_id)=$6)
   AND coalesce(a.data->>'title','') ILIKE '%'||$2||'%'
   ORDER BY e.sent_at DESC,e.id DESC LIMIT $4 OFFSET $3`,[req.params.member,search,page*10,req.query.page===undefined?100:11,req.user.role,req.user.id])).rows;
  // Preserve the original array response for existing clients.
  if(req.query.page===undefined){res.json(rows);return;}
  res.json({rows:rows.slice(0,10),hasNext:rows.length>10});
 });
}
