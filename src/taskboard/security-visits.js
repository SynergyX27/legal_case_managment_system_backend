import {randomUUID} from "node:crypto";
import {pool} from "../config/database.js";
import {notify} from "../models/audit.model.js";
import {assert} from "../utils/errors.js";
import {isSuper} from "../services/access.service.js";
import {z} from "zod";
import {isWorkdayGpsEnabled,requireWorkdayGpsEnabled} from "./workday-gps-feature.js";
function distance(a,b){
 const rad=x=>x*Math.PI/180;
 const h=Math.sin(rad(b.lat-a.lat)/2)**2+Math.cos(rad(a.lat))*Math.cos(rad(b.lat))*Math.sin(rad(b.lng-a.lng)/2)**2;
 return 6371000*2*Math.asin(Math.min(1,Math.sqrt(h)));
}
export async function processSiteVisits(db,member,points){
 if(!isWorkdayGpsEnabled())return;
 // Only workday samples accepted by the caller are used. Require two minutes inside
 // the boundary and a second sample outside the larger exit boundary.
 const sites=(await db.query(`SELECT a.id,a.data->>'title' AS title,a.data->>'date' AS day,
  a.data->'servicePoint' AS point,EXISTS(SELECT 1 FROM legalflow.task_crew tc WHERE tc.assignment_id=a.id AND tc.user_id=$1) AS assigned
  FROM legalflow.task_assignments a WHERE a.data->'servicePoint' IS NOT NULL
  AND a.data->'servicePoint' <> 'null'::jsonb`,[member])).rows;
 const recipients=(await db.query("SELECT id FROM legalflow.users WHERE role='owner' AND (role_profile IS NULL OR role_profile='super_admin') AND status='Active' AND deleted_at IS NULL")).rows.map(r=>r.id);
 for(const site of sites){
  if(!Number.isFinite(site.point?.lat)||!Number.isFinite(site.point?.lng))continue;
  let open=(await db.query("SELECT * FROM legalflow.security_visits WHERE member=$1 AND assignment_id=$2 AND exited_at IS NULL",[member,site.id])).rows[0];
  const samples=points.filter(p=>p.accuracy!=null&&p.accuracy<=50).sort((a,b)=>Date.parse(a.at)-Date.parse(b.at));
  if(!samples.length)continue;
  for(const p of samples){
   const d=distance(p,site.point);
   const candidate=(await db.query("SELECT * FROM legalflow.security_visit_candidates WHERE member=$1 AND assignment_id=$2",[member,site.id])).rows[0];
   if(candidate&&Date.parse(p.at)<=+new Date(candidate.last_at))continue;
   if(open){
    if(d>150&&Date.parse(p.at)>+new Date(open.entered_at)){
     await db.query("UPDATE legalflow.security_visits SET exited_at=$2 WHERE id=$1 AND exited_at IS NULL",[open.id,p.at]);
     await notify(db,recipients,"security_visit","Crew left "+site.title+".","/security?section=visits");
     open=null;
    }
    continue;
   }
   if(d>100){await db.query("DELETE FROM legalflow.security_visit_candidates WHERE member=$1 AND assignment_id=$2",[member,site.id]);continue;}
   const since=candidate&&Date.parse(p.at)-+new Date(candidate.last_at)<=90000 ? candidate.inside_since : p.at;
   await db.query(`INSERT INTO legalflow.security_visit_candidates(member,assignment_id,inside_since,last_at) VALUES($1,$2,$3,$4)
    ON CONFLICT(member,assignment_id) DO UPDATE SET inside_since=excluded.inside_since,last_at=excluded.last_at`,[member,site.id,since,p.at]);
   if(Date.parse(p.at)-+new Date(since)>=120000){
    const previous=(await db.query("SELECT 1 FROM legalflow.security_visits WHERE member=$1 AND assignment_id=$2 LIMIT 1",[member,site.id])).rowCount;
    const unexpected=!site.assigned||!!previous;
    const inserted=await db.query("INSERT INTO legalflow.security_visits(id,member,assignment_id,entered_at,lat,lng,unexpected) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING id",[randomUUID(),member,site.id,since,p.lat,p.lng,unexpected]);
    if(inserted.rowCount){
     const name=(await db.query("SELECT name FROM legalflow.users WHERE id=$1",[member])).rows[0]?.name;
     await notify(db,recipients,"security_visit",name+" entered "+site.title+(unexpected?" · Unusual visit":""),"/security?section=visits");
    }
    await db.query("DELETE FROM legalflow.security_visit_candidates WHERE member=$1 AND assignment_id=$2",[member,site.id]);
    break;
   }
  }
 }
}
export function visitRoutes(router){
 router.get("/security/visits",async(req,res)=>{
  assert(isSuper(req.user),403,"Owner access required.");
  requireWorkdayGpsEnabled();
  const {page,search}=z.object({page:z.coerce.number().int().min(1).max(100000).default(1),search:z.string().trim().max(200).default("")}).parse(req.query);
  const rows=(await pool.query(`SELECT v.*,u.name AS member_name,a.data->>'title' AS title FROM legalflow.security_visits v
   JOIN legalflow.users u ON u.id=v.member JOIN legalflow.task_assignments a ON a.id=v.assignment_id
   WHERE concat_ws(' ',u.name,a.data->>'title') ILIKE '%'||$2||'%'
   ORDER BY v.entered_at DESC,v.id LIMIT 51 OFFSET $1`,[(page-1)*50,search])).rows;
  res.set("Cache-Control","private, no-store").json({rows:rows.slice(0,50),hasNext:rows.length>50});
 });
}
