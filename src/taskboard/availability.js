import {randomUUID} from "node:crypto";
import {z} from "zod";
import {pool,transaction} from "../config/database.js";
import {assert} from "../utils/errors.js";
import {notify} from "../models/audit.model.js";

const time=z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const zone=z.string().max(100).refine(v=>{try{new Intl.DateTimeFormat("en",{timeZone:v});return true;}catch{return false;}},"Invalid time zone.");
const range=z.object({start:z.string().date(),end:z.string().date()}).refine(v=>v.end>=v.start&&Date.parse(v.end)-Date.parse(v.start)<=366*86400000);
const columns="to_char(day,'YYYY-MM-DD') AS day,left(start_time::text,5) AS start,left(end_time::text,5) AS end,off,timezone,confirmed_at,reminder_at,reminded_at";

// Interpret a wall-clock date in the crew member's chosen time zone in PostgreSQL.
export function availabilityRoutes(router){
 router.get("/availability",async(req,res)=>{
  assert(req.user.role==="crew",403,"Crew access required.");
  const v=range.parse(req.query);
  res.set("Cache-Control","private, no-store").json((await pool.query(`SELECT ${columns} FROM legalflow.crew_availability WHERE member=$1 AND day BETWEEN $2 AND $3 ORDER BY day`,[req.user.id,v.start,v.end])).rows);
 });
 router.put("/availability",async(req,res)=>{
  assert(req.user.role==="crew",403,"Crew access required.");
  const v=z.object({day:z.string().date(),off:z.boolean(),start:time.optional(),end:time.optional(),timezone:zone,reminder:z.string().datetime().nullable().optional()})
   .refine(x=>x.off||x.start&&x.end&&x.end>x.start,"Choose an end time after the start time.").parse(req.body);
  await transaction(async db=>{
   await db.query(`INSERT INTO legalflow.crew_availability(member,day,start_time,end_time,off,timezone,reminder_at)
   VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(member,day) DO UPDATE SET start_time=excluded.start_time,end_time=excluded.end_time,
   off=excluded.off,timezone=excluded.timezone,reminder_at=excluded.reminder_at,reminded_at=NULL,confirmed_at=NULL`,
   [req.user.id,v.day,v.off?null:v.start,v.off?null:v.end,v.off,v.timezone,v.reminder||null]);
   const recipients=(await db.query(`SELECT u.id FROM legalflow.users u
    WHERE u.status='Active' AND u.deleted_at IS NULL AND
    (u.role='owner' OR (u.role='manager' AND u.id=(SELECT manager_id FROM legalflow.crew_profiles WHERE user_id=$1)))`,[req.user.id])).rows.map(r=>r.id);
   const detail=v.off?"unavailable all day":`available ${v.start}–${v.end} (${v.timezone})`;
   await notify(db,recipients,"crew_availability",req.user.name+" saved availability for "+v.day+": "+detail+".","/task-board");
  });
  res.json({ok:true});
 });
 router.delete("/availability/:day",async(req,res)=>{
  assert(req.user.role==="crew",403,"Crew access required.");
  const day=z.string().date().parse(req.params.day);
  await pool.query("DELETE FROM legalflow.crew_availability WHERE member=$1 AND day=$2",[req.user.id,day]);
  res.json({ok:true});
 });
 router.post("/availability/:day/confirm",async(req,res)=>{
  assert(req.user.role==="crew",403,"Crew access required.");
  const day=z.string().date().parse(req.params.day);
  const result=await transaction(async db=>{
   const row=(await db.query("SELECT * FROM legalflow.crew_availability WHERE member=$1 AND day=$2 FOR UPDATE",[req.user.id,day])).rows[0];
   assert(row&&!row.off,422,"Save an available time range first.");
   if(!row.confirmed_at){
    await db.query("UPDATE legalflow.crew_availability SET confirmed_at=now() WHERE member=$1 AND day=$2",[req.user.id,day]);
   }
   return true;
  });res.json({ok:result});
 });
 router.get("/crew-availability",async(req,res)=>{
  assert(["owner","manager"].includes(req.user.role),403,"Office access required.");
  const v=z.object({day:z.string().date()}).parse(req.query);
  const rows=(await pool.query(`SELECT p.user_id AS member,to_char(a.day,'YYYY-MM-DD') AS day,
   left(a.start_time::text,5) AS start,left(a.end_time::text,5) AS end,a.off,a.timezone,a.confirmed_at
   FROM legalflow.crew_profiles p JOIN legalflow.users u ON u.id=p.user_id
   LEFT JOIN legalflow.crew_availability a ON a.member=p.user_id AND a.day=$1
   WHERE u.status='Active' AND u.deleted_at IS NULL AND ($2='owner' OR p.manager_id=$3 OR EXISTS(
    SELECT 1 FROM legalflow.task_crew tc JOIN legalflow.task_assignments j ON j.id=tc.assignment_id
    LEFT JOIN legalflow.cases c ON c.id=j.case_id WHERE tc.user_id=p.user_id
    AND coalesce(c.manager_id,j.standalone_manager_id)=$3))
   ORDER BY p.user_id`,[v.day,req.user.role,req.user.id])).rows;
  res.set("Cache-Control","private, no-store").json(rows);
 });
}
export async function sendAvailabilityReminders(){
 await transaction(async db=>{
  const rows=(await db.query(`SELECT member,to_char(day,'YYYY-MM-DD') AS day FROM legalflow.crew_availability WHERE reminder_at<=now()
   AND reminded_at IS NULL AND confirmed_at IS NULL AND NOT off
   ORDER BY reminder_at LIMIT 100 FOR UPDATE SKIP LOCKED`)).rows;
  for(const r of rows){
   await notify(db,[r.member],"crew_availability_reminder","Please confirm your availability for "+r.day+".","/task-board");
   await db.query("UPDATE legalflow.crew_availability SET reminded_at=now() WHERE member=$1 AND day=$2",[r.member,r.day]);
  }
 });
}
