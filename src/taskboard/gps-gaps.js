import {randomUUID} from "node:crypto";
import {pool} from "../config/database.js";
import {assert} from "../utils/errors.js";
import {isSuper} from "../services/access.service.js";
import {z} from "zod";
export async function syncGaps(db,member){
 // Evaluate closed sample intervals only. Clock breaks are excluded conservatively.
 await db.query(`WITH shifts AS (
 SELECT id,started_at,ended_at FROM legalflow.task_time WHERE user_id=$1 AND assignment_id IS NULL
 AND started_at>now()-interval '30 days' AND break_started_at IS NULL AND breaks='[]'::jsonb
 ), stamps AS (
 SELECT id,started_at AS at FROM shifts UNION SELECT s.id,p.at FROM shifts s JOIN legalflow.shift_positions p ON p.shift_id=s.id
 UNION SELECT id,ended_at FROM shifts WHERE ended_at IS NOT NULL
 ), intervals AS (SELECT id,at,lead(at) OVER(PARTITION BY id ORDER BY at) AS next FROM stamps)
 INSERT INTO legalflow.gps_gap_reports(id,member,gap_start,gap_end)
 SELECT gen_random_uuid(),$1,at,next FROM intervals WHERE next-at>interval '15 minutes'
 ON CONFLICT(member,gap_start) DO NOTHING`,[member]);
 return (await db.query("SELECT id,gap_start,gap_end FROM legalflow.gps_gap_reports WHERE member=$1 AND reported_at IS NULL ORDER BY gap_start",[member])).rows;
}
export function gapRoutes(router){
 router.post("/gps-gap-reports/:id/explain",async(req,res)=>{
  assert(req.user.role==="crew",403,"Crew access required.");
  const reason=z.string().trim().min(10).max(2000).parse(req.body.reason);
  const r=await pool.query("UPDATE legalflow.gps_gap_reports SET reason=$3,reported_at=now() WHERE id=$1 AND member=$2 AND reported_at IS NULL RETURNING id",[z.string().uuid().parse(req.params.id),req.user.id,reason]);
  assert(r.rowCount,404,"Report not found.");res.json({ok:true});
 });
 router.get("/security/gps-gaps",async(req,res)=>{
  assert(isSuper(req.user),403,"Owner access required.");
  const page=z.coerce.number().int().min(1).max(100000).parse(req.query.page||1);
  const rows=(await pool.query(`SELECT g.*,u.name AS member_name,d.name AS reviewer_name FROM legalflow.gps_gap_reports g
   JOIN legalflow.users u ON u.id=g.member LEFT JOIN legalflow.users d ON d.id=g.reviewed_by
   ORDER BY gap_start DESC LIMIT 51 OFFSET $1`,[(page-1)*50])).rows;
  res.set("Cache-Control","private, no-store").json({rows:rows.slice(0,50),hasNext:rows.length>50});
 });
}
