import {z} from "zod";
import {pool} from "../config/database.js";
import {assert} from "../utils/errors.js";
import {isWorkdayGpsEnabled,requireWorkdayGpsEnabled} from "./workday-gps-feature.js";

const scope=`($1='owner' OR ($1='manager' AND EXISTS(
 SELECT 1 FROM legalflow.crew_profiles cp WHERE cp.user_id=s.member AND cp.manager_id=$2
)) OR ($1='manager' AND EXISTS(
 SELECT 1 FROM legalflow.field_location_access la WHERE la.member=s.member AND la.viewer=$2
)))`;
export function locationGaps(start,end,points){
 const a=+new Date(start),b=+new Date(end);
 const stamps=[a,...points.map(p=>+new Date(p.at)).filter(t=>t>=a&&t<=b),b].sort((x,y)=>x-y);
 return stamps.slice(1).flatMap((t,i)=>t-stamps[i]>15*60000?[{start:new Date(stamps[i]).toISOString(),end:new Date(t).toISOString()}]:[]);
}
export function workdayGpsRoutes(router){
 router.get("/features",(req,res)=>{
  res.set("Cache-Control","private, no-store").json({workdayGpsEnabled:isWorkdayGpsEnabled()});
 });
 function office(user){assert(["owner","manager"].includes(user.role),403,"Office location access required.");}
 router.get("/workday-gps",async(req,res)=>{
  office(req.user);
  requireWorkdayGpsEnabled();
  const q=z.object({from:z.string().date(),through:z.string().date(),zone:z.string().max(100),
   member:z.string().max(200).default(""),page:z.coerce.number().int().min(1).max(100000).default(1),
   status:z.enum(["all","live","recorded"]).default("all")}).parse(req.query);
  try{new Intl.DateTimeFormat("en",{timeZone:q.zone});}catch{assert(false,422,"Invalid timezone.");}
  const days=(Date.parse(q.through)-Date.parse(q.from))/86400000;
  assert(days>=0&&days<=30,422,"Choose a date range of up to 31 days.");
  const args=[req.user.role,req.user.id,q.from,q.through,q.zone,q.member,q.status];
  const where=`${scope} AND s.started_at < (($4::date+1)::timestamp AT TIME ZONE $5)
   AND coalesce(s.ended_at,t.ended_at,now()) >= ($3::date::timestamp AT TIME ZONE $5)
   AND ($6='' OR s.member=$6)
   AND ($7='all' OR ($7='live' AND s.ended_at IS NULL AND t.ended_at IS NULL AND t.break_started_at IS NULL)
    OR ($7='recorded' AND (s.ended_at IS NOT NULL OR t.ended_at IS NOT NULL OR t.break_started_at IS NOT NULL)))`;
  const rows=(await pool.query(`SELECT s.id,s.member,u.name,s.started_at,coalesce(s.ended_at,t.ended_at) AS ended_at,
   (s.ended_at IS NULL AND t.ended_at IS NULL AND t.break_started_at IS NULL) AS live,
   p.last_at,p.samples
   FROM legalflow.shift_location_sessions s JOIN legalflow.task_time t ON t.id=s.shift_id
   JOIN legalflow.users u ON u.id=s.member
   LEFT JOIN LATERAL (SELECT max(at) AS last_at,count(*)::int AS samples FROM legalflow.shift_positions p
    WHERE p.shift_id=s.shift_id AND p.at>=s.started_at AND p.at<=coalesce(s.ended_at,t.ended_at,now())) p ON true
   WHERE ${where} ORDER BY s.started_at DESC,s.id DESC LIMIT 51 OFFSET $8`,[...args,(q.page-1)*50])).rows;
  const members=(await pool.query(`SELECT DISTINCT u.id,u.name FROM legalflow.shift_location_sessions s
   JOIN legalflow.users u ON u.id=s.member WHERE ${scope} ORDER BY u.name`,args.slice(0,2))).rows;
  res.set("Cache-Control","private, no-store").json({rows:rows.slice(0,50),hasNext:rows.length>50,members});
 });
 router.get("/workday-gps/:id",async(req,res)=>{
  office(req.user);
  requireWorkdayGpsEnabled();
  const id=z.string().uuid().parse(req.params.id);
  const s=(await pool.query(`SELECT s.*,u.name,coalesce(s.ended_at,t.ended_at) AS finish,
   (s.ended_at IS NULL AND t.ended_at IS NULL AND t.break_started_at IS NULL) AS live
   FROM legalflow.shift_location_sessions s JOIN legalflow.task_time t ON t.id=s.shift_id
   JOIN legalflow.users u ON u.id=s.member WHERE s.id=$3 AND ${scope}`,[req.user.role,req.user.id,id])).rows[0];
  assert(s,404,"Workday location session unavailable.");
  const end=s.finish||new Date();
  const points=(await pool.query(`SELECT at,lat,lng,accuracy FROM legalflow.shift_positions
   WHERE shift_id=$1 AND at >= $2 AND at <= $3 ORDER BY at LIMIT 10001`,[s.shift_id,s.started_at,end])).rows;
  const truncated=points.length>10000;
  const samples=points.slice(0,10000);
  res.set("Cache-Control","private, no-store").json({id:s.id,name:s.name,started_at:s.started_at,ended_at:s.finish,
   live:s.live,points:samples,truncated,gaps:truncated?[]:locationGaps(s.started_at,end,samples)});
 });
}
