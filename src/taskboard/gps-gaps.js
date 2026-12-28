import {randomUUID} from "node:crypto";
import {pool} from "../config/database.js";
import {assert} from "../utils/errors.js";
import {isSuper} from "../services/access.service.js";
import {z} from "zod";
import {isWorkdayGpsEnabled,requireWorkdayGpsEnabled} from "./workday-gps-feature.js";
export async function syncGaps(db,member){
 // Disabled periods must not produce missing-GPS reports or block attendance/driving.
 if(!isWorkdayGpsEnabled())return [];
 // Evaluate closed sample intervals only. Clock breaks are excluded conservatively.
 await db.query(`WITH shifts AS (
 SELECT id,shift_id,started_at,ended_at FROM legalflow.shift_location_sessions
 WHERE member=$1 AND started_at>now()-interval '30 days'
 ), stamps AS (
 SELECT id,started_at AS at FROM shifts UNION SELECT s.id,p.at FROM shifts s JOIN legalflow.shift_positions p ON p.shift_id=s.shift_id
 AND p.at>=s.started_at AND (s.ended_at IS NULL OR p.at<=s.ended_at)
 UNION SELECT id,ended_at FROM shifts WHERE ended_at IS NOT NULL
 ), intervals AS (SELECT id,at,lead(at) OVER(PARTITION BY id ORDER BY at) AS next FROM stamps)
 INSERT INTO legalflow.gps_gap_reports(id,member,gap_start,gap_end)
 SELECT gen_random_uuid(),$1,at,next FROM intervals WHERE next-at>interval '15 minutes'
 ON CONFLICT(member,gap_start) DO NOTHING`,[member]);
 return (await db.query("SELECT id,gap_start,gap_end FROM legalflow.gps_gap_reports WHERE member=$1 AND reported_at IS NULL AND completed_at IS NULL ORDER BY gap_start",[member])).rows;
}
export function gapRoutes(router){
 router.post("/gps-gap-reports/:id/explain",async(req,res)=>{
  assert(req.user.role==="crew",403,"Crew access required.");
  requireWorkdayGpsEnabled();
  const reason=z.string().trim().min(10).max(2000).parse(req.body.reason);
  const r=await pool.query("UPDATE legalflow.gps_gap_reports SET reason=$3,reported_at=now() WHERE id=$1 AND member=$2 AND reported_at IS NULL AND completed_at IS NULL RETURNING id",[z.string().uuid().parse(req.params.id),req.user.id,reason]);
  assert(r.rowCount,404,"Report not found.");res.json({ok:true});
 });
 router.get("/security/gps-gaps",async(req,res)=>{
  assert(["owner","manager"].includes(req.user.role),403,"Office access required.");
  requireWorkdayGpsEnabled();
  const q=z.object({page:z.coerce.number().int().min(1).max(100000).default(1),
   status:z.enum(["all","pending","submitted","completed"]).default("all"),
   search:z.string().trim().max(200).default("")}).parse(req.query);
  const args=[req.user.role,req.user.id,q.status,q.search,(q.page-1)*50];
  const where=`($1='owner' OR EXISTS(SELECT 1 FROM legalflow.crew_profiles p WHERE p.user_id=g.member AND p.manager_id=$2))
   AND ($3='all' OR ($3='pending' AND g.completed_at IS NULL AND g.reported_at IS NULL)
   OR ($3='submitted' AND g.completed_at IS NULL AND g.reported_at IS NOT NULL)
   OR ($3='completed' AND g.completed_at IS NOT NULL))
   AND (u.name ILIKE '%'||$4||'%' OR u.id ILIKE '%'||$4||'%')`;
  const rows=(await pool.query(`SELECT g.*,u.name AS member_name,d.name AS reviewer_name,c.name AS completed_name
   FROM legalflow.gps_gap_reports g JOIN legalflow.users u ON u.id=g.member
   LEFT JOIN legalflow.users d ON d.id=g.reviewed_by LEFT JOIN legalflow.users c ON c.id=g.completed_by
   WHERE ${where} ORDER BY (g.completed_at IS NOT NULL),g.gap_start DESC,g.id LIMIT 51 OFFSET $5`,args)).rows;
  const counts=(await pool.query(`SELECT count(*)::int AS total,
   count(*) FILTER(WHERE g.completed_at IS NULL AND g.reported_at IS NULL)::int AS pending,
   count(*) FILTER(WHERE g.completed_at IS NULL AND g.reported_at IS NOT NULL)::int AS submitted,
   count(*) FILTER(WHERE g.completed_at IS NOT NULL)::int AS completed
   FROM legalflow.gps_gap_reports g JOIN legalflow.users u ON u.id=g.member
   WHERE ($1='owner' OR EXISTS(SELECT 1 FROM legalflow.crew_profiles p WHERE p.user_id=g.member AND p.manager_id=$2))
   AND (u.name ILIKE '%'||$3||'%' OR u.id ILIKE '%'||$3||'%')`,[req.user.role,req.user.id,q.search])).rows[0];
  res.set("Cache-Control","private, no-store").json({rows:rows.slice(0,50),hasNext:rows.length>50,counts});
 });
 router.post("/security/gps-gaps/:id/complete",async(req,res)=>{
  assert(["owner","manager"].includes(req.user.role),403,"Office access required.");
  requireWorkdayGpsEnabled();
  const reason=z.string().trim().min(10).max(2000).parse(req.body.reason);
  const id=z.string().uuid().parse(req.params.id);
  const r=await pool.query(`UPDATE legalflow.gps_gap_reports g SET completed_by=$2,completed_at=now(),
   completion_reason=$3,reviewed_by=$2,reviewed_at=now(),decision_reason=$3
   WHERE g.id=$1 AND g.completed_at IS NULL AND ($4='owner' OR EXISTS(
    SELECT 1 FROM legalflow.crew_profiles p WHERE p.user_id=g.member AND p.manager_id=$2)) RETURNING g.id`,
   [id,req.user.id,reason,req.user.role]);
  assert(r.rowCount,404,"Report unavailable or already completed.");res.json({ok:true});
 });
}
