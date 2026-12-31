import {onboardingAccess} from "./onboarding-policy.js";
import {automatic} from "../connect/automatic.js";
import {syncGaps,gapRoutes} from "./gps-gaps.js";
import {randomUUID} from "node:crypto";
import {z} from "zod";
import {pool,transaction} from "../config/database.js";
import {assert} from "../utils/errors.js";
import {isSuper} from "../services/access.service.js";
import {notify} from "../models/audit.model.js";
const gps=z.object({lat:z.number().min(-90).max(90),lng:z.number().min(-180).max(180)});
const day=z.string().date(),time=z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const zone=z.string().max(100).refine(v=>{try{new Intl.DateTimeFormat("en",{timeZone:v});return true;}catch{return false;}});
export const availabilityInput=z.object({day,off:z.boolean(),start:time.optional(),end:time.optional(),timezone:zone,position:gps})
 .refine(v=>v.off||v.start&&v.end&&v.end>v.start,"Choose valid availability hours.");
async function officeIds(db){return (await db.query("SELECT id FROM legalflow.users WHERE role IN ('owner','manager') AND status='Active' AND deleted_at IS NULL")).rows.map(x=>x.id);}
export async function requireOnboardingComplete(db,member){
 const paused=(await db.query("SELECT data->>'availabilityPaused' AS paused FROM legalflow.crew_profiles WHERE user_id=$1",[member])).rows[0]?.paused;
 assert(paused!=="true",409,"Your availability is restricted until the office sets you available.");
 const access=await onboardingAccess(db,member);
 assert(!access.blocked,409,"Complete onboarding and wait for office approval before setting availability.");
}
export async function workAccess(db,member){
 const paused=(await db.query("SELECT data->>'availabilityPaused' AS paused FROM legalflow.crew_profiles WHERE user_id=$1",[member])).rows[0]?.paused==="true";
 if(paused)return {blocked:true,availabilityPaused:true,onboardingRequired:false,availability:null};
 // Registration approval grants access to onboarding, while work remains locked.
 const onboarding=(await db.query("SELECT status FROM legalflow.crew_onboarding WHERE member=$1",[member])).rows[0];
 const requirement=await onboardingAccess(db,member);
 if(requirement.blocked)return {blocked:true,onboardingRequired:true,onboardingStatus:onboarding?.status,onboardingModern:requirement.modern,onboardingColor:requirement.color,availability:null};
 const r=(await db.query(`SELECT off, (off OR NOT (now() AT TIME ZONE timezone >= day+start_time AND now() AT TIME ZONE timezone < day+end_time)) AS blocked,
 to_char(day,'YYYY-MM-DD') AS day,left(start_time::text,5) AS start,left(end_time::text,5) AS end,timezone
 FROM legalflow.crew_availability WHERE member=$1 AND day=(now() AT TIME ZONE timezone)::date
 ORDER BY day DESC LIMIT 1`,[member])).rows[0];
 const needsInitialAvailability=(onboarding?.status==="Completed"||requirement.modern)&&!r&&
  !(await db.query("SELECT 1 FROM legalflow.crew_availability WHERE member=$1 LIMIT 1",[member])).rowCount;
 return {blocked:!r||!!r.blocked,onboardingRequired:false,onboardingModern:requirement.modern,onboardingColor:requirement.color,needsInitialAvailability:!!needsInitialAvailability,availability:r||null};
}
export function securityComplianceRoutes(router){
 gapRoutes(router);
 const crew=u=>assert(u.role==="crew",403,"Crew access required.");
 const owner=u=>assert(isSuper(u),403,"Owner access required.");
 router.get("/work-access",async(req,res)=>{
  crew(req.user);const access=await workAccess(pool,req.user.id);
  res.set("Cache-Control","private, no-store").json({...access,gaps:access.onboardingRequired?[]:await syncGaps(pool,req.user.id)});
 });
 router.post("/availability-requests",async(req,res)=>{
  crew(req.user);await requireOnboardingComplete(pool,req.user.id);const v=availabilityInput.and(z.object({reason:z.string().trim().min(3).max(2000)})).parse(req.body);
  await transaction(async db=>{
   const r=await db.query(`INSERT INTO legalflow.availability_requests(id,member,day,start_time,end_time,off,timezone,lat,lng,reason)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING RETURNING id`,[randomUUID(),req.user.id,v.day,v.off?null:v.start,v.off?null:v.end,v.off,v.timezone,v.position.lat,v.position.lng,v.reason]);
   assert(r.rowCount,409,"A request for this date is already pending.");
   await notify(db,await officeIds(db),"availability_request",req.user.name+" requested availability for "+v.day+": "+v.reason,"/availability-requests");
  });res.json({ok:true});
 });
 router.get("/security/availability-requests",async(req,res)=>{
  assert(["owner","manager"].includes(req.user.role),403,"Office access required.");
  const {page,search,status}=z.object({page:z.coerce.number().int().min(1).max(100000).default(1),search:z.string().trim().max(200).default(""),status:z.enum(["all","Pending","Approved","Rejected"]).default("all")}).parse(req.query);
  const rows=(await pool.query(`SELECT r.*,to_char(r.day,'YYYY-MM-DD') AS day,u.name AS member_name,d.name AS decided_name FROM legalflow.availability_requests r
   JOIN legalflow.users u ON u.id=r.member LEFT JOIN legalflow.users d ON d.id=r.decided_by
   WHERE ($1='owner' OR EXISTS(SELECT 1 FROM legalflow.crew_profiles p WHERE p.user_id=r.member AND p.manager_id=$2))
   AND ($3='all' OR r.status=$3) AND (u.name ILIKE '%'||$4||'%' OR u.id ILIKE '%'||$4||'%')
   ORDER BY r.created_at DESC,r.id LIMIT 51 OFFSET $5`,[req.user.role,req.user.id,status,search,(page-1)*50])).rows;
  res.set("Cache-Control","private, no-store").json({rows:rows.slice(0,50),hasNext:rows.length>50});
 });
 router.post("/security/availability-requests/:id/decision",async(req,res)=>{
  owner(req.user);const v=z.object({approve:z.boolean(),reason:z.string().trim().min(3).max(2000)}).parse(req.body);
  await transaction(async db=>{
   const r=(await db.query("SELECT * FROM legalflow.availability_requests WHERE id=$1 FOR UPDATE",[z.string().uuid().parse(req.params.id)])).rows[0];
   assert(r,404,"Request not found.");assert(r.status==="Pending",409,"Request already reviewed.");
   await db.query("UPDATE legalflow.availability_requests SET status=$2,decided_by=$3,decided_at=now(),decision_reason=$4 WHERE id=$1",[r.id,v.approve?"Approved":"Rejected",req.user.id,v.reason]);
   if(v.approve)await db.query(`INSERT INTO legalflow.crew_availability(member,day,start_time,end_time,off,timezone,gps_lat,gps_lng,gps_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,now()) ON CONFLICT(member,day) DO UPDATE SET start_time=excluded.start_time,end_time=excluded.end_time,
    off=excluded.off,timezone=excluded.timezone,gps_lat=excluded.gps_lat,gps_lng=excluded.gps_lng,gps_at=now()`,
    [r.member,r.day,r.start_time,r.end_time,r.off,r.timezone,r.lat,r.lng]);
   await automatic(db,v.approve?"availability_approved":"availability_rejected",r.id,r.member,{date:String(r.day instanceof Date?r.day.toISOString().slice(0,10):r.day),reason:v.reason});
  });res.json({ok:true});
 });
}
