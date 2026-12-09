import {z} from "zod";
import {pool} from "../config/database.js";
import {assert} from "../utils/errors.js";
const money=z.number().min(0).max(10000000);
const span=z.object({start:z.string().datetime(),end:z.string().datetime()}).refine(v=>Date.parse(v.end)>Date.parse(v.start)&&Date.parse(v.end)-Date.parse(v.start)<=32*86400000);
export function partition(start,end,times,trips,sites,now=Date.now()){
 const events=new Map(),hours={drive:0,break:0,work:0,unknown:0},active={shift:0,drive:0,work:0,break:0};
 function add(type,from,to){
  const a=Math.max(start,+new Date(from)),b=Math.min(end,to?+new Date(to):now,now);if(!(b>a))return;
  for(const [at,delta] of [[a,1],[b,-1]]){const list=events.get(at)||[];list.push({type,delta});events.set(at,list);}
 }
 for(const t of times){add(t.assignment_id?"work":"shift",t.started_at,t.ended_at);
  if(!t.assignment_id){for(const b of t.breaks||[])add("break",b.start,b.end);if(t.break_started_at)add("break",t.break_started_at,t.ended_at);}
 }
 for(const d of trips)add("drive",d.started_at,d.ended_at);
 for(const s of sites)if(s.start && s.end)add("work",s.start,s.end);
 let last=start;
 for(const at of [...events.keys()].sort((a,b)=>a-b)){
  if(active.shift)hours[active.break?"break":active.work?"work":active.drive?"drive":"unknown"]+=(at-last)/3600000;
  for(const e of events.get(at))active[e.type]+=e.delta;last=at;
 }
 return hours;
}
function miles(points){let sum=0,prev;const r=Math.PI/180;
 for(const p of points){if(p.accuracy>100)continue;if(prev?.drive_id===p.drive_id){const h=Math.sin((p.lat-prev.lat)*r/2)**2+Math.cos(prev.lat*r)*Math.cos(p.lat*r)*Math.sin((p.lng-prev.lng)*r/2)**2;sum+=7917.52*Math.asin(Math.sqrt(Math.min(1,h)));}prev=p;}return sum;
}
async function validateUser(u,id){const p=(await pool.query("SELECT manager_id FROM legalflow.crew_profiles WHERE user_id=$1",[id])).rows[0];
 assert(p && (u.role==="owner"||u.id===id||u.role==="manager"&&p.manager_id===u.id),403,"Clock access unavailable.");}
async function summary(member,start,end){
 const args=[member,start,end];
 const {rows:times}=await pool.query("SELECT * FROM legalflow.task_time WHERE user_id=$1 AND started_at<$3 AND coalesce(ended_at,now())>$2",args);
 const {rows:drives}=await pool.query("SELECT * FROM legalflow.field_drives WHERE user_id=$1 AND started_at<$3 AND coalesce(ended_at,now())>$2",args);
 const {rows:points}=await pool.query("SELECT p.* FROM legalflow.field_positions p JOIN legalflow.field_drives d ON d.id=p.drive_id WHERE d.user_id=$1 AND p.at>=$2 AND p.at<$3 ORDER BY p.drive_id,p.at",args);
 const {rows:sites}=await pool.query(`SELECT data->'onsiteTimes'->($1::text) AS stamps,data->>'minutes' AS minutes,data->>'title' AS title FROM legalflow.task_assignments WHERE (data->'onsiteTimes'->($1::text)->>'arrival')::timestamptz<$3 AND coalesce((data->'onsiteTimes'->($1::text)->>'departure')::timestamptz,now())>$2`,args);
 const {rows:submissions}=await pool.query(`SELECT d.key AS task,d.value->>'submitted' AS submitted,a.data->'onsiteTimes'->($1::text)->>'end' AS finished
   FROM legalflow.task_assignments a CROSS JOIN LATERAL jsonb_each(coalesce(a.data->'duties','{}')) d
   WHERE d.value->>'member'=$1 AND (d.value->>'submitted')::timestamptz>=$2 AND (d.value->>'submitted')::timestamptz<$3`,args);
 const delays=submissions.filter(s=>s.finished).map(s=>Math.max(0,Date.parse(s.submitted)-Date.parse(s.finished)));
 const siteMinutes=sites.filter(s=>s.stamps.departure).reduce((n,s)=>n+Math.max(0,Math.min(Date.parse(end),Date.parse(s.stamps.departure))-Math.max(Date.parse(start),Date.parse(s.stamps.arrival)))/60000,0);
 const hours=partition(Date.parse(start),Date.parse(end),times,drives,sites.map(s=>s.stamps)),distance=miles(points);
 const rates=(await pool.query("SELECT * FROM legalflow.field_rates WHERE member=$1",[member])).rows[0] || null;
 const pay=rates?Number(rates.hourly)*(hours.work+(rates.paid_drive?hours.drive:0)+(rates.paid_break?hours.break:0)):null;
 let planned=0,actual=0;
 for(const s of sites)if(s.stamps.start && s.stamps.end>=start && s.stamps.end<end){planned+=Number(s.minutes)*60;actual+=(Date.parse(s.stamps.end)-Date.parse(s.stamps.start))/1000;}
 for(const d of drives)if(d.planned_seconds!=null && d.ended_at && new Date(d.ended_at)>=new Date(start)&&new Date(d.ended_at)<new Date(end)){planned+=d.planned_seconds;actual+=(new Date(d.ended_at)-new Date(d.started_at))/1000;}
 return {hours,siteMinutes,submissionCount:submissions.length,meanSubmissionMinutes:delays.length?delays.reduce((a,b)=>a+b,0)/delays.length/60000:null,miles:distance,rates,pay,reimbursement:rates?distance*Number(rates.mileage):null,fuel:rates?distance/Number(rates.mpg)*Number(rates.gallon):null,sites:sites.length,efficiency:actual>0&&planned>0?Math.round(planned/actual*100):null};
}
export function reportRoutes(router){
 router.get("/site-points/:assignment",async(req,res)=>{
  const {rows}=await pool.query(`SELECT p.* FROM legalflow.field_site_points p JOIN legalflow.task_assignments a ON a.id=p.assignment_id
   LEFT JOIN legalflow.cases c ON c.id=a.case_id WHERE p.assignment_id=$1 AND ($2='owner' OR ($2='manager' AND coalesce(c.manager_id,a.standalone_manager_id)=$3) OR p.user_id=$3) ORDER BY p.at`,[req.params.assignment,req.user.role,req.user.id]);res.json(rows);
 });
 router.get("/field-clock/:member",async(req,res)=>{await validateUser(req.user,req.params.member);const {start,end}=span.parse(req.query);res.json(await summary(req.params.member,start,end));});
 router.put("/field-clock/:member/rates",async(req,res)=>{assert(["owner","manager"].includes(req.user.role),403,"Office access required.");await validateUser(req.user,req.params.member);
 const v=z.object({hourly:money,mileage:money,mpg:z.number().positive().max(1000),gallon:money,vehicle:z.string().trim().min(1).max(180),paidDrive:z.boolean(),paidBreak:z.boolean()}).parse(req.body);
 await pool.query(`INSERT INTO legalflow.field_rates VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(member) DO UPDATE SET hourly=excluded.hourly,mileage=excluded.mileage,mpg=excluded.mpg,gallon=excluded.gallon,vehicle=excluded.vehicle,paid_drive=excluded.paid_drive,paid_break=excluded.paid_break`,[req.params.member,v.hourly,v.mileage,v.mpg,v.gallon,v.vehicle,v.paidDrive,v.paidBreak]);res.json({ok:true});});
 const group=async(u,id)=>{const g=(await pool.query("SELECT * FROM legalflow.crew_groups WHERE id=$1 AND ($2='owner' OR ($2='manager' AND manager_id=$3))",[id,u.role,u.id])).rows[0];assert(g,403,"Group access unavailable.");return g;};
 router.put("/field-costs/:group",async(req,res)=>{await group(req.user,req.params.group);const v=z.object({day:z.string().date(),revenue:money,supplies:money,other:money}).parse(req.body);
 await pool.query("INSERT INTO legalflow.field_costs VALUES($1,$2,$3,$4,$5) ON CONFLICT(group_id,day) DO UPDATE SET revenue=excluded.revenue,supplies=excluded.supplies,other=excluded.other",[req.params.group,v.day,v.revenue,v.supplies,v.other]);res.json({ok:true});});
 router.get("/field-costs/:group",async(req,res)=>{const g=await group(req.user,req.params.group);const {start,end}=span.parse(req.query),day=z.string().date().parse(req.query.day);
 assert(Date.parse(end)-Date.parse(start)<=25*3600000,422,"Choose one day.");
 const costs=(await pool.query("SELECT * FROM legalflow.field_costs WHERE group_id=$1 AND day=$2",[g.id,day])).rows[0] || null;
 const members=[];for(const id of new Set(g.members)){await validateUser(req.user,id);members.push(await summary(id,start,end));}
 const estimated=members.every(m=>m.rates)?members.reduce((sum,m)=>sum+m.pay+m.reimbursement,0):null;
 res.json({costs,estimated,fuel:members.every(m=>m.rates)?members.reduce((sum,m)=>sum+m.fuel,0):null,margin:estimated!=null&&costs?costs.revenue-costs.supplies-costs.other-estimated:null});
 });
}
