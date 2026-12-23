import {randomUUID} from "node:crypto";
import {z} from "zod";
import {pool,transaction} from "../config/database.js";
import {assert} from "../utils/errors.js";
import {defaults,threshold,incentive,overlapSeconds,eligibleSeconds,bonusRate} from "./ppi-math.js";
import {standing} from "./standing.js";
import {can} from "../services/access.service.js";

const n=(a,b)=>z.number().min(a).max(b);
const settingsSchema=z.object({
 timezone:z.string().refine(v=>{try{new Intl.DateTimeFormat("en",{timeZone:v});return true;}catch{return false;}}),
 multiplier:z.array(n(0,10)).length(4),rob:z.array(n(0,.5)).length(3),
 increment:z.union([z.literal(.5),z.literal(.75),z.literal(1),z.literal(1.5)]),
 thresholdOverride:n(0,100).nullable(),
 rounding:z.enum(["proportional","whole"]),dailyHours:n(1,12),weeklyHours:n(0,84),
 fraction:z.union([z.literal(0),z.literal(.25),z.literal(.5),z.literal(.75),z.literal(1)]),
 points:z.object({accept30:n(-100,100),accept60:n(-100,100),accept120:n(-100,100),arrivalOnTime:n(-100,100),dutySubmitted:n(-100,100),reviewAccepted:n(-100,100),reviewChanges:n(-100,100)}),
 dutyPoints:z.object({"SET-1":n(-100,100),"SET-2":n(-100,100),TRA:n(-100,100),VAL:n(-100,100),LOC:n(-100,100)}),
 kpiAccept:z.array(n(-4,5)).length(3),bonusEnabled:z.boolean()
}).partial().strict();
async function config(db,member,at=new Date()){
 const g=(await db.query("SELECT settings FROM legalflow.ppi_settings WHERE id=true")).rows[0]?.settings||{};
 const m=member?(await db.query("SELECT settings FROM legalflow.ppi_member_settings WHERE member=$1",[member])).rows[0]?.settings||{}:{};
 let result={...defaults,...g,...m,points:{...defaults.points,...g.points,...m.points},dutyPoints:{...defaults.dutyPoints,...g.dutyPoints,...m.dutyPoints}};
 if(member){
  const cal=await calendar(db,result.timezone,at);
  const overrides=(await db.query("SELECT settings FROM legalflow.ppi_period_settings WHERE scope IN ('global',$1) AND ((period='day' AND starts=$2::date) OR (period='week' AND starts=$3::date)) ORDER BY (scope='global') DESC,(period='week') DESC",[member,cal.day,cal.week])).rows;
  for(const row of overrides)result={...result,...row.settings,points:{...result.points,...row.settings.points}};
 }
 return result;
}
async function permission(db,user,member,write=false){
 const p=(await db.query("SELECT p.manager_id,u.status,s.rank FROM legalflow.crew_profiles p JOIN legalflow.users u ON u.id=p.user_id LEFT JOIN legalflow.crew_standing s ON s.member=p.user_id WHERE p.user_id=$1 AND u.deleted_at IS NULL",[member])).rows[0];
 assert(p&&(user.role==="owner"||user.role==="manager"&&p.manager_id===user.id||!write&&user.role==="crew"&&user.id===member),403,"PPI access unavailable.");
 if(write)assert(can(user,"ppi.manage"),403,"PPI management permission required.");
 return p;
}
async function audit(db,member,actor,reason,data){
 await db.query("INSERT INTO legalflow.ppi_audit(id,member,actor,reason,data) VALUES($1,$2,$3,$4,$5)",[randomUUID(),member,actor,reason,JSON.stringify(data)]);
}
async function calendar(db,tz,at=new Date()){
 return (await db.query(`SELECT ($1::timestamptz AT TIME ZONE $2)::date::text AS day,
 date_trunc('week',$1::timestamptz AT TIME ZONE $2)::date::text AS week,
 (($1::timestamptz AT TIME ZONE $2)::date::timestamp AT TIME ZONE $2) AS start,
 (((($1::timestamptz AT TIME ZONE $2)::date+1)::timestamp) AT TIME ZONE $2) AS finish`,[at,tz])).rows[0];
}
async function lock(db,member){await db.query("SELECT pg_advisory_xact_lock(hashtext('ppi:'||$1))",[member]);}
async function eventScore(db,member,kind,source,reason,actor=null,assignment=null,custom=null,targetDay=null){
 await lock(db,member);
 const s=await config(db,member), cal=await calendar(db,s.timezone);
 if(targetDay&&targetDay>cal.day)cal.day=targetDay;
 const existing=await db.query("SELECT id FROM legalflow.ppi_events WHERE source_key=$1",[source]);
 if(existing.rowCount)return;
 const last=(await db.query("SELECT score_after FROM legalflow.ppi_events WHERE member=$1 AND day=$2 ORDER BY occurred_at DESC,id DESC LIMIT 1",[member,cal.day])).rows[0];
 const pts=custom??s.points[kind]??0;
 const score=Math.max(0,Math.min(100,Number(last?.score_after||0)+pts));
 const st=await standing(db,{role:"owner"},member);
 await db.query("INSERT INTO legalflow.ppi_events(id,member,day,kind,points,score_after,kpi,source_key,reason,actor,assignment_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",[randomUUID(),member,cal.day,kind,pts,score,st.score,source,reason,actor,assignment]);
}
// Only new actions are scored. Existing assignments and records are never backfilled as penalties.
export async function ppiAction(db,member,kind,source,reason,actor=null,assignment=null){
 const s=await config(db,member);
 const duty=kind==="dutySubmitted"?source.split(":")[2]:null;
 const points=duty?Number(s.dutyPoints?.[duty]??s.points[kind]??0):Number(s.points[kind]||0);
 if(points!==0)await eventScore(db,member,kind,source,reason,actor,assignment,points);
}
async function sync(db,member,at=new Date(),repriceDay=false){
 await lock(db,member);
 const s=await config(db,member,at),cal=await calendar(db,s.timezone,at);
 const st=await standing(db,{role:"owner"},member);
 const rate=(await db.query("SELECT hourly,paid_drive,paid_break FROM legalflow.field_rates WHERE member=$1",[member])).rows[0];
 const now=Date.now(), start=+new Date(cal.start), end=Math.min(+new Date(cal.finish),now);
 const activated=+(new Date((await db.query("SELECT updated_at FROM legalflow.ppi_settings WHERE id=true")).rows[0].updated_at));
 const firstActivated=+(new Date((await db.query("SELECT applied_at FROM legalflow.migrations WHERE name='039_crew_ppi.sql'")).rows[0]?.applied_at||activated));
 const times=(await db.query("SELECT * FROM legalflow.task_time WHERE user_id=$1 AND started_at<$3 AND coalesce(ended_at,now())>$2",[member,cal.start,cal.finish])).rows;
 const events=(await db.query("SELECT occurred_at,score_after,kpi FROM legalflow.ppi_events WHERE member=$1 AND day=$2 ORDER BY occurred_at,id",[member,cal.day])).rows;
 const shift=times.filter(t=>!t.assignment_id);
 const records=shift; // Day attendance is the sole payroll source.
 const intervals=records.map(t=>[t.started_at,t.ended_at||new Date(now)]);
 const breaks=records.flatMap(t=>[...(t.breaks||[]).filter(b=>b.start&&b.end).map(b=>[b.start,b.end]),...(t.break_started_at?[[t.break_started_at,t.ended_at||new Date(now)]]:[])]);
 const drives=(await db.query("SELECT started_at,ended_at FROM legalflow.field_drives WHERE user_id=$1 AND started_at<$3 AND coalesce(ended_at,now())>$2",[member,cal.start,cal.finish])).rows;
 const driveIntervals=drives.map(t=>[t.started_at,t.ended_at||new Date(now)]);
 const total=(a,b)=>overlapSeconds(intervals,breaks,a,b);
 const prior=(await db.query("SELECT coalesce(sum(eligible_seconds),0) AS week FROM legalflow.ppi_slots WHERE member=$1 AND day >= $2 AND day<$3",[member,cal.week,cal.day])).rows[0];
 const existing=(await db.query("SELECT * FROM legalflow.ppi_slots WHERE member=$1 AND day=$2",[member,cal.day])).rows;
 const snapshots=new Map(existing.map(r=>[+new Date(r.slot_start),r]));
 let used=0,week=Number(prior.week);
 // Explicit repricing uses the selected day's final score for the whole day.
 const first=repriceDay?start:Math.max(start,firstActivated);
 const dayScore=Number(events.at(-1)?.score_after||0);
 for(let a=Math.floor(first/900000)*900000;a<end;a+=900000){
  const b=Math.min(a+900000,+new Date(cal.finish)),until=Math.min(b,now);
  // A stopped shift can be reconciled immediately. Running shifts accrue in
  // completed quarters only.
  const closed=records.some(t=>t.ended_at&&+new Date(t.ended_at)<=now&&+new Date(t.ended_at)>a&&+new Date(t.started_at)<b);
  if(b>now&&!closed)break;
  const worked=total(Math.max(a,first),until),old=snapshots.get(a);
  if(!worked){
   if(old)await db.query("DELETE FROM legalflow.ppi_slots WHERE member=$1 AND slot_start=$2",[member,new Date(a)]);
   continue;
  }
  const ev=events.filter(e=>+new Date(e.occurred_at)<=Math.max(a,first)).at(-1);
  const score=repriceDay?dayScore:old?Number(old.ppi):Number(ev?.score_after||0),kpi=repriceDay?st.score:old?old.kpi:st.score;
  const calc=old&&!repriceDay?{threshold:old.threshold,rate:Number(old.hourly_rate)}:incentive(score,kpi,st.rank,s);
  const policy=old&&!repriceDay?old.settings:s;
  const eligible=calc.rate>0&&Number(kpi)>=65?eligibleSeconds(worked,used,week,policy):0;
  const approved=records.filter(t=>+new Date(t.started_at)<until&&+new Date(t.ended_at||now)>a).every(t=>t.status==="Approved");
  const baseSeconds=rate?Math.max(0,worked-(rate.paid_drive?0:Math.min(worked,overlapSeconds(driveIntervals,[],a,until)))):0;
  const base=!repriceDay&&old&&Number(old.worked_seconds)>0?Number(old.base_amount)/Number(old.worked_seconds)*worked:baseSeconds/3600*Number(rate?.hourly||0);
  await db.query(`INSERT INTO legalflow.ppi_slots(member,day,slot_start,slot_end,worked_seconds,eligible_seconds,ppi,kpi,threshold,hourly_rate,base_amount,incentive_amount,approved,settings)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
   ON CONFLICT(member,slot_start) DO UPDATE SET worked_seconds=excluded.worked_seconds,
   eligible_seconds=excluded.eligible_seconds,base_amount=excluded.base_amount,
   incentive_amount=excluded.incentive_amount,approved=excluded.approved,
   ppi=excluded.ppi,kpi=excluded.kpi,threshold=excluded.threshold,
   hourly_rate=excluded.hourly_rate,settings=excluded.settings`,
   [member,cal.day,new Date(a),new Date(b),worked,eligible,score,kpi,calc.threshold,calc.rate,base,eligible/3600*calc.rate,approved,JSON.stringify(policy)]);
  used+=eligible;week+=eligible;
 }
 // Remove stale slots after a correction that shortened the shift.
 await db.query("DELETE FROM legalflow.ppi_slots WHERE member=$1 AND day=$2 AND slot_start >= $3",[member,cal.day,new Date(Math.ceil(end/900000)*900000)]);
 return {s,cal,st,rate,score:Number(events.at(-1)?.score_after||0)};
}
export async function syncAttendanceEarnings(db,member,dates,repriceDay=false){
 const s=await config(db,member);
 const days=new Map();
 for(const date of dates){
  const cal=await calendar(db,s.timezone,new Date(date));
  days.set(cal.day,cal.start);
 }
 for(const [,at] of [...days].sort(([a],[b])=>a.localeCompare(b))) await sync(db,member,new Date(at),repriceDay);
}
export function ppiRoutes(router){
 router.get("/ppi/settings",async(req,res)=>{assert(["owner","manager"].includes(req.user.role),403,"Office access required.");res.json(await config(pool));});
 router.put("/ppi/settings",async(req,res)=>{
  assert(can(req.user,"ppi.manage"),403,"PPI management permission required.");
  const {settings,reason}=z.object({settings:settingsSchema.extend({startingKpi:n(0,100).optional()}),reason:z.string().trim().min(3).max(1000)}).parse(req.body);
  await transaction(async db=>{const current=await config(db);const next={...current,...settings};await db.query("UPDATE legalflow.ppi_settings SET settings=$1,updated_by=$2,updated_at=now() WHERE id=true",[JSON.stringify(next),req.user.id]);await audit(db,null,req.user.id,reason,{type:"global settings",before:current,after:next});});res.json({ok:true});
 });
 router.get("/ppi/invitations",async(req,res)=>{
  assert(req.user.role==="crew",403,"Crew access required.");
  res.json((await pool.query("SELECT assignment_id,accepted_at FROM legalflow.ppi_invitations WHERE member=$1 AND accepted_at IS NOT NULL",[req.user.id])).rows);
 });
 router.get("/ppi/:member",async(req,res)=>{
  const q=z.object({period:z.enum(["day","week","month"]).default("day"),date:z.string().date().optional()}).parse(req.query);
  const result=await transaction(async db=>{
   await permission(db,req.user,req.params.member);
   const tz=(await config(db,req.params.member)).timezone;
   const at=q.date?(await db.query("SELECT ($1::date + time '12:00') AT TIME ZONE $2 AS at",[q.date,tz])).rows[0].at:new Date();
   const state=await sync(db,req.params.member,at),day=q.date||state.cal.day;
   const bounds=(await db.query(`SELECT date_trunc($1,$2::date::timestamp)::date::text AS start,
    (date_trunc($1,$2::date::timestamp)+('1 '||$1)::interval)::date::text AS finish`,[q.period,day])).rows[0];
   const sums=(await db.query(`SELECT coalesce(sum(worked_seconds),0) worked,coalesce(sum(eligible_seconds),0) eligible,
    coalesce(sum(base_amount),0) base,coalesce(sum(incentive_amount),0) incentive,
    coalesce(sum(base_amount) FILTER(WHERE approved),0) approved_base,
    coalesce(sum(incentive_amount) FILTER(WHERE approved),0) approved_incentive,avg(ppi) average
    FROM legalflow.ppi_slots WHERE member=$1 AND day >= $2 AND day<$3`,[req.params.member,bounds.start,bounds.finish])).rows[0];
   const history=(await db.query("SELECT e.*,u.name AS actor_name FROM legalflow.ppi_events e LEFT JOIN legalflow.users u ON u.id=e.actor WHERE member=$1 AND day >= $2 AND day<$3 ORDER BY occurred_at DESC LIMIT 200",[req.params.member,bounds.start,bounds.finish])).rows;
   const slots=(await db.query("SELECT * FROM legalflow.ppi_slots WHERE member=$1 AND day >= $2 AND day<$3 ORDER BY slot_start DESC LIMIT 500",[req.params.member,bounds.start,bounds.finish])).rows;
   const auditRows=req.user.role==="crew"?[]:(await db.query("SELECT * FROM legalflow.ppi_audit WHERE member=$1 ORDER BY created_at DESC LIMIT 100",[req.params.member])).rows;
   const selectedScore=Number((await db.query("SELECT score_after FROM legalflow.ppi_events WHERE member=$1 AND day=$2 ORDER BY occurred_at DESC,id DESC LIMIT 1",[req.params.member,day])).rows[0]?.score_after||0);
   return {day,bounds,settings:state.s,rank:state.st.rank,kpi:state.st.score,status:state.st.status,score:selectedScore,...incentive(selectedScore,state.st.score,state.st.rank,state.s),hourly:state.rate?.hourly!=null?Number(state.rate.hourly):null,...sums,bonusRate:state.s.bonusEnabled?bonusRate(sums.average==null?null:Number(sums.average)):0,history,slots,audit:auditRows};
  });res.set("Cache-Control","private, no-store").json(result);
 });
 router.put("/ppi/:member/settings",async(req,res)=>{
  const {settings,reason}=z.object({settings:settingsSchema.extend({rank:z.enum(["C1","C2","C3"]).optional()}).partial(),reason:z.string().trim().min(3).max(1000)}).parse(req.body);
  await transaction(async db=>{await permission(db,req.user,req.params.member,true);await lock(db,req.params.member);
   const before=await config(db,req.params.member);const {rank,...overrides}=settings;
   if(rank)await db.query("INSERT INTO legalflow.crew_standing(member,rank) VALUES($1,$2) ON CONFLICT(member) DO UPDATE SET rank=excluded.rank",[req.params.member,rank]);
   const old=(await db.query("SELECT settings FROM legalflow.ppi_member_settings WHERE member=$1",[req.params.member])).rows[0]?.settings||{};
   await db.query("INSERT INTO legalflow.ppi_member_settings(member,settings,updated_by) VALUES($1,$2,$3) ON CONFLICT(member) DO UPDATE SET settings=excluded.settings,updated_by=excluded.updated_by,updated_at=now()",[req.params.member,JSON.stringify({...old,...overrides}),req.user.id]);
   await audit(db,req.params.member,req.user.id,reason,{type:"member settings",before,after:overrides,rank});
  });res.json({ok:true});
 });
 router.put("/ppi/period-settings",async(req,res)=>{
  const v=z.object({member:z.string().min(1).nullable(),period:z.enum(["day","week"]),starts:z.string().date(),settings:settingsSchema,reason:z.string().trim().min(3).max(1000)}).parse(req.body);
  await transaction(async db=>{
   if(v.member)await permission(db,req.user,v.member,true);else assert(can(req.user,"ppi.manage"),403,"PPI management permission required.");
   if(v.period==="week")assert(new Date(v.starts+"T12:00:00Z").getUTCDay()===1,422,"Week must start on Monday.");
   await db.query("INSERT INTO legalflow.ppi_period_settings(scope,period,starts,settings,updated_by) VALUES($1,$2,$3,$4,$5) ON CONFLICT(scope,period,starts) DO UPDATE SET settings=excluded.settings,updated_by=excluded.updated_by,updated_at=now()",[v.member||"global",v.period,v.starts,JSON.stringify(v.settings),req.user.id]);
   await audit(db,v.member,req.user.id,v.reason,{type:"period settings",...v});
  });res.json({ok:true});
 });
 router.post("/ppi/:member/adjust",async(req,res)=>{
  const v=z.object({points:n(-100,100).refine(x=>x!==0),reason:z.string().trim().min(3).max(1000),requestId:z.string().uuid()}).parse(req.body);
  await transaction(async db=>{await permission(db,req.user,req.params.member,true);await eventScore(db,req.params.member,"manual","manual:"+v.requestId,v.reason,req.user.id,null,v.points);
   await syncAttendanceEarnings(db,req.params.member,[new Date()],true);
  });res.json({ok:true});
 });
 router.post("/ppi/assignments/:id/accept",async(req,res)=>{
  assert(req.user.role==="crew",403,"Crew access required.");
  await transaction(async db=>{
   const a=(await db.query("SELECT a.id,i.assigned_at AS created_at,i.accepted_at,a.data FROM legalflow.task_assignments a JOIN legalflow.ppi_invitations i ON i.assignment_id=a.id WHERE a.id=$1 AND i.member=$2 FOR UPDATE OF i",[req.params.id,req.user.id])).rows[0];
   assert(a&&a.data.status!=="Cancelled",404,"Assignment unavailable.");
   await lock(db,req.user.id);
   if(a.accepted_at)return;
   await db.query("UPDATE legalflow.ppi_invitations SET accepted_at=now() WHERE assignment_id=$1 AND member=$2",[a.id,req.user.id]);
   const s=await config(db,req.user.id),minutes=Math.max(0,(Date.now()-+new Date(a.created_at))/60000);
   const kind=minutes<=30?"accept30":minutes<=60?"accept60":"accept120";
   const prior=(await db.query(`SELECT 1 FROM legalflow.ppi_invitations i JOIN legalflow.task_assignments a ON a.id=i.assignment_id
    WHERE i.member=$1 AND i.assignment_id<>$2 AND i.accepted_at IS NOT NULL
    AND a.data->>'date'=$3 LIMIT 1`,[req.user.id,a.id,a.data.date])).rowCount;
   if(prior){
    await eventScore(db,req.user.id,kind,"accept:"+a.id+":"+req.user.id,"Additional assignment accepted; first daily acceptance already scored",req.user.id,a.id,0,a.data.date);
    return;
   }
   await eventScore(db,req.user.id,kind,"accept:"+a.id+":"+req.user.id,"Assignment accepted after "+Math.round(minutes)+" minutes",req.user.id,a.id,minutes>120?0:s.points[kind],a.data.date);
   const first=(await db.query("SELECT 1 FROM legalflow.ppi_audit WHERE member=$1 AND data->>'assignment'=$2",[req.user.id,a.id])).rowCount;
   if(!first){
    const delta=minutes<=30?s.kpiAccept[0]:minutes<=60?s.kpiAccept[1]:minutes<=120?s.kpiAccept[2]:0;
    if(delta){
     await standing(db,{role:"owner"},req.user.id);
     await db.query("UPDATE legalflow.crew_standing SET adjustment=adjustment+$2 WHERE member=$1",[req.user.id,delta]);
     await db.query("INSERT INTO legalflow.crew_standing_events(id,member,kind,amount,reason,actor) VALUES($1,$2,'adjustment',$3,$4,$2)",[randomUUID(),req.user.id,delta,"First daily assignment accepted after "+Math.round(minutes)+" minutes"]);
    }
    await audit(db,req.user.id,req.user.id,"Assignment acceptance",{assignment:a.id,minutes});
   }
  });res.json({ok:true});
 });
}

let workerBusy=false;
export async function syncPpiLedger(){
 if(workerBusy)return;workerBusy=true;
 try{
  const members=(await pool.query("SELECT DISTINCT t.user_id FROM legalflow.task_time t JOIN legalflow.crew_profiles p ON p.user_id=t.user_id WHERE t.started_at<now() AND coalesce(t.ended_at,now())>now()-interval '2 days'")).rows;
  for(const {user_id} of members){
   try{await transaction(async db=>{await sync(db,user_id,new Date(Date.now()-86400000));await sync(db,user_id);});}
   catch(e){console.error("PPI ledger sync failed",user_id,e.message);}
  }
 }finally{workerBusy=false;}
}

export async function ppiArrival(db,member,job){
 const s=await config(db,member);
 const timely=(await db.query(`SELECT now() <= ((($1::date + $2::time) AT TIME ZONE $3) + interval '5 minutes') AS yes`,[job.data.date,job.data.time||"09:00",s.timezone])).rows[0]?.yes;
 if(timely)await ppiAction(db,member,"arrivalOnTime","arrival:"+job.id+":"+member,"On-time site arrival",member,job.id);
}
