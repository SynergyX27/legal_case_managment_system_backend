import {requireAssignmentAcceptance} from "./assignment-acceptance.js";
import {workAccess} from "./security-compliance.js";
import {syncGaps} from "./gps-gaps.js";
import {randomUUID,createHmac,timingSafeEqual} from "node:crypto";
import {z} from "zod";
import {pool,transaction} from "../config/database.js";
import {env} from "../config/env.js";
import {assert} from "../utils/errors.js";
const point=z.object({lat:z.number().min(-90).max(90),lng:z.number().min(-180).max(180)});
const signature=s=>createHmac("sha256",env.SESSION_SECRET).update("drive:"+s).digest("hex");
const scope=`($1='owner' OR ($1='manager' AND coalesce(c.manager_id,a.standalone_manager_id)=$2) OR d.user_id=$2 OR EXISTS(SELECT 1 FROM legalflow.field_location_access la WHERE la.member=d.user_id AND la.viewer=$2))`;
const joins=`FROM legalflow.field_drives d JOIN legalflow.task_assignments a ON a.id=d.assignment_id LEFT JOIN legalflow.cases c ON c.id=a.case_id`;
export function verifyQuote(member,destination,quote){
 const {signature:sig}=quote;
 const payload={member:quote.member,destination:quote.destination,seconds:quote.seconds,meters:quote.meters,lat:quote.lat,lng:quote.lng,until:quote.until};
 assert(quote.member===member && quote.destination===destination && quote.until>Date.now() && /^[0-9a-f]{64}$/.test(sig) && timingSafeEqual(Buffer.from(sig),Buffer.from(signature(JSON.stringify(payload)))),409,"Refresh the route estimate.");
}
export function driveRoutes(router,assignment){
 router.get("/drive/history",async(req,res)=>{
  const q=z.object({member:z.string().min(1).max(200),page:z.coerce.number().int().min(1).max(100000).default(1),limit:z.coerce.number().int().min(1).max(100).default(25),search:z.string().trim().max(200).default(""),status:z.enum(["all","live","recorded"]).default("all"),from:z.string().date().optional(),through:z.string().date().optional()}).parse(req.query);
  const where=`${scope} AND d.user_id=$3 AND ($4='' OR coalesce(a.data->>'title','') ILIKE '%'||$4||'%' OR d.id::text ILIKE '%'||$4||'%')
   AND ($5='all' OR ($5='live' AND d.ended_at IS NULL AND NOT (d.extended AND d.override_until<=now())) OR ($5='recorded' AND (d.ended_at IS NOT NULL OR (d.extended AND d.override_until<=now()))))
   AND ($6::date IS NULL OR d.started_at >= $6::date) AND ($7::date IS NULL OR d.started_at < $7::date+interval '1 day')`;
  const args=[req.user.role,req.user.id,q.member,q.search,q.status,q.from||null,q.through||null];
  const count=await pool.query(`SELECT count(*)::int AS total ${joins} WHERE ${where}`,args);
  const rows=await pool.query(`SELECT d.*,CASE WHEN d.extended AND d.override_until<=now() THEN coalesce(d.ended_at,d.override_until) ELSE d.ended_at END AS ended_at,a.data->>'title' AS title ${joins} WHERE ${where} ORDER BY d.started_at DESC,d.id DESC LIMIT $8 OFFSET $9`,[...args,q.limit,(q.page-1)*q.limit]);
  res.set("Cache-Control","private, no-store").json({rows:rows.rows,total:count.rows[0].total});
 });
 router.get("/drive/accessible",async(req,res)=>{
  if(req.user.role!=="crew")return res.json({members:[]});
  const {rows}=await pool.query(`SELECT u.id,u.name FROM legalflow.field_location_access la JOIN legalflow.users u ON u.id=la.member WHERE la.viewer=$1 AND u.status='Active' AND u.deleted_at IS NULL ORDER BY u.name`,[req.user.id]);
  res.json({members:rows});
 });
 router.get("/field-clock/:member/access",async(req,res)=>{
  const member=z.string().min(1).max(200).parse(req.params.member);
  assert(["owner","manager"].includes(req.user.role),403,"Office access required.");
  const profile=(await pool.query("SELECT p.manager_id FROM legalflow.crew_profiles p WHERE p.user_id=$1",[member])).rows[0];
  assert(profile&&(req.user.role==="owner"||profile.manager_id===req.user.id),403,"Crew profile access unavailable.");
  const {rows}=await pool.query("SELECT viewer FROM legalflow.field_location_access WHERE member=$1 ORDER BY granted_at",[member]);
  res.json({viewers:rows.map(r=>r.viewer)});
 });
 router.put("/field-clock/:member/access",async(req,res)=>{
  const member=z.string().min(1).max(200).parse(req.params.member),viewers=[...new Set(z.array(z.string().min(1).max(200)).max(100).parse(req.body.viewers))];
  assert(["owner","manager"].includes(req.user.role),403,"Office access required.");
  const profile=(await pool.query("SELECT manager_id FROM legalflow.crew_profiles WHERE user_id=$1",[member])).rows[0];
  assert(profile&&(req.user.role==="owner"||profile.manager_id===req.user.id),403,"Crew profile access unavailable.");
  const eligible=(await pool.query("SELECT u.id FROM legalflow.users u LEFT JOIN legalflow.crew_profiles p ON p.user_id=u.id WHERE u.id=ANY($1::text[]) AND u.status='Active' AND u.deleted_at IS NULL AND ($2='owner' OR u.id=$3 OR p.manager_id=$3)",[viewers,req.user.role,req.user.id])).rows;
  assert(eligible.length===viewers.length,403,"Choose active users available in your workspace.");
  await transaction(async db=>{await db.query("DELETE FROM legalflow.field_location_access WHERE member=$1",[member]);if(viewers.length)await db.query("INSERT INTO legalflow.field_location_access(member,viewer,granted_by) SELECT $1,unnest($2::text[]),$3",[member,viewers,req.user.id]);});
  res.json({viewers});
 });
 router.post("/drive/:id/override",async(req,res)=>{
  assert(["owner","manager"].includes(req.user.role),403,"Office permission required.");
  const {minutes}=z.object({minutes:z.union([z.literal(0),z.literal(15),z.literal(30),z.literal(60)])}).parse(req.body);
  const key=z.string().uuid().parse(req.params.id);
  await transaction(async db=>{const d=(await db.query("SELECT assignment_id FROM legalflow.field_drives WHERE id=$1",[key])).rows[0];assert(d,404,"Drive unavailable.");await assignment(db,req.user,d.assignment_id,true);
  const result=await db.query("UPDATE legalflow.field_drives SET override_by=$2,override_until=now()+$3*interval '1 minute',ended_at=CASE WHEN extended AND $3=0 THEN now() ELSE ended_at END WHERE id=$1 AND ended_at IS NULL AND (NOT extended OR override_until>now())",[key,req.user.id,minutes]);assert(result.rowCount,409,"Drive has ended.");});res.json({ok:true});
 });
 router.post("/drive/estimate",async(req,res)=>{
  assert(req.user.role==="crew",403,"Crew access required.");
  const v=point.extend({destination:z.string().min(1).max(200)}).parse(req.body);
  const job=await transaction(db=>assignment(db,req.user,v.destination));
  const data=job.case_data || job.data.location || {},address=[data.residentAddress||data.address,data.city,data.state,data.zip].filter(Boolean).join(", ");
  assert(address && env.GOOGLE_MAPS_API_KEY,422,"A service address and server Google Maps configuration are required.");
  const result=await fetch("https://routes.googleapis.com/directions/v2:computeRoutes",{method:"POST",signal:AbortSignal.timeout(10000),headers:{"Content-Type":"application/json","X-Goog-Api-Key":env.GOOGLE_MAPS_API_KEY,"X-Goog-FieldMask":"routes.duration,routes.distanceMeters"},body:JSON.stringify({origin:{location:{latLng:{latitude:v.lat,longitude:v.lng}}},destination:job.data.servicePoint?{location:{latLng:{latitude:job.data.servicePoint.lat,longitude:job.data.servicePoint.lng}}}:{address},travelMode:"DRIVE"})});
  assert(result.ok,502,"Driving estimate unavailable.");const route=(await result.json()).routes?.[0];assert(route,422,"No route found.");
  const quote={member:req.user.id,destination:v.destination,seconds:Math.ceil(parseFloat(route.duration)),meters:route.distanceMeters || 0,lat:v.lat,lng:v.lng,until:Date.now()+1800000};
  res.json({...quote,signature:signature(JSON.stringify(quote))});
 });
 router.post("/drive",async(req,res)=>{
  assert(req.user.role==="crew",403,"Crew access required.");
  const {destination,quote}=z.object({destination:z.string().min(1).max(200),quote:z.object({member:z.string(),destination:z.string(),seconds:z.number().int().nonnegative(),meters:z.number().int().nonnegative(),until:z.number(),signature:z.string().regex(/^[0-9a-f]{64}$/),lat: z.number().optional(),lng:z.number().optional()}).optional()}).parse(req.body);
  if(quote)verifyQuote(req.user.id,destination,quote);
  const drive=await transaction(async db=>{
   await db.query("SELECT id FROM legalflow.users WHERE id=$1 FOR UPDATE",[req.user.id]);
   assert(!(await workAccess(db,req.user.id)).blocked,409,"Availability approval is required before starting work.");
   assert(!(await syncGaps(db,req.user.id)).length,409,"Submit the missing GPS report before starting work.");
   const job=await assignment(db,req.user,destination);
   await requireAssignmentAcceptance(db,req.user.id,destination);
   assert(!["Completed","Cancelled"].includes(job.data.status),409,"Destination is closed.");
   const timers=(await db.query("SELECT * FROM legalflow.task_time WHERE user_id=$1 AND ended_at IS NULL",[req.user.id])).rows;
   if (!timers.length) {
    const shift=(await db.query("INSERT INTO legalflow.task_time(id,user_id,started_at) VALUES($1,$2,now()) RETURNING *",[randomUUID(),req.user.id])).rows[0];
    timers.push(shift);
   }
   assert(timers.length===1 && !timers[0].assignment_id && !timers[0].break_started_at,409,"End your break or service timer before driving.");
   const old=(await db.query("SELECT * FROM legalflow.field_drives WHERE user_id=$1 AND ended_at IS NULL",[req.user.id])).rows[0];
   if(old){assert(old.assignment_id===destination,409,"End your current drive first.");return old;}
   return (await db.query("INSERT INTO legalflow.field_drives(id,user_id,shift_id,assignment_id,planned_seconds,planned_meters) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",[randomUUID(),req.user.id,timers[0].id,destination,quote?.seconds??null,quote?.meters??null])).rows[0];
  });res.json(drive);
 });
 router.post("/drive/:id/end",async(req,res)=>{await pool.query("UPDATE legalflow.field_drives SET ended_at=coalesce(ended_at,now()) WHERE id=$1 AND user_id=$2",[z.string().uuid().parse(req.params.id),req.user.id]);res.json({ok:true});});
 router.post("/drive/:id/points",async(req,res)=>{
  const points=z.array(point.extend({at:z.string().datetime(),accuracy:z.number().nonnegative().nullable()})).min(1).max(200).parse(req.body);
  await transaction(async db=>{const trip=(await db.query("SELECT * FROM legalflow.field_drives WHERE id=$1 AND user_id=$2 FOR UPDATE",[z.string().uuid().parse(req.params.id),req.user.id])).rows[0];assert(trip&&!trip.ended_at&&(!trip.extended || +new Date(trip.override_until)>Date.now()),409,"Drive has ended.");
   await db.query(`INSERT INTO legalflow.field_positions(drive_id,at,lat,lng,accuracy) SELECT $1,p.at,p.lat,p.lng,p.accuracy FROM jsonb_to_recordset($2::jsonb) AS p(at timestamptz,lat float8,lng float8,accuracy float8) WHERE p.at>=$3 AND p.at<=now()+interval '10 seconds' ON CONFLICT DO NOTHING`,[trip.id,JSON.stringify(points),trip.started_at]);
  });res.json({ok:true});
 });
 router.get("/drive",async(req,res)=>{res.json((await pool.query(`SELECT d.*,CASE WHEN d.extended AND d.override_until<=now() THEN coalesce(d.ended_at,d.override_until) ELSE d.ended_at END AS ended_at,a.data->>'title' AS title ${joins} WHERE ${scope} ORDER BY d.started_at DESC LIMIT 200`,[req.user.role,req.user.id])).rows);});
 router.get("/assignment-live-drive/:assignment",async(req,res)=>{
  assert(["owner","manager"].includes(req.user.role)||req.user.role==="crew",403,"Location access required.");
  const id=z.string().min(1).max(200).parse(req.params.assignment);
  const {rows}=await pool.query(`SELECT d.id,d.user_id,u.name,d.started_at,a.data->>'title' AS title
   ${joins} JOIN legalflow.users u ON u.id=d.user_id WHERE ${scope} AND d.assignment_id=$3
   AND d.ended_at IS NULL AND (NOT d.extended OR d.override_until>now()) ORDER BY d.started_at DESC`,
   [req.user.role,req.user.id,id]);
  const drives=await Promise.all(rows.map(async d=>{
   const points=(await pool.query("SELECT at,lat,lng FROM (SELECT at,lat,lng FROM legalflow.field_positions WHERE drive_id=$1 ORDER BY at DESC LIMIT 1000) p ORDER BY at",[d.id])).rows;
   return {...d,points};
  }));
  res.set("Cache-Control","private, no-store").json(drives);
 });
 router.get("/drive/:id/visits",async(req,res)=>{
  const key=z.string().uuid().parse(req.params.id);
  const {rows}=await pool.query(`SELECT DISTINCT ON(site.assignment_id) site.assignment_id,sitejob.data->>'title' AS title,p.at
   ${joins} JOIN legalflow.field_positions p ON p.drive_id=d.id
   JOIN legalflow.field_site_points site ON site.user_id=d.user_id AND site.action='arrival' AND site.assignment_id<>d.assignment_id
   JOIN legalflow.task_assignments sitejob ON sitejob.id=site.assignment_id LEFT JOIN legalflow.cases sc ON sc.id=sitejob.case_id
   WHERE ${scope} AND d.id=$3
   AND coalesce(p.accuracy,100)<=100 AND coalesce(site.accuracy,100)<=100
   AND abs(site.lat-p.lat)<0.001 AND abs(site.lng-p.lng)*cos(radians(p.lat))<0.001
   ORDER BY site.assignment_id,p.at`,[req.user.role,req.user.id,key]);res.json(rows);
 });
 router.get("/drive/:id/points",async(req,res)=>{res.json((await pool.query(`SELECT p.* ${joins} JOIN legalflow.field_positions p ON p.drive_id=d.id WHERE ${scope} AND d.id=$3 ORDER BY p.at`,[req.user.role,req.user.id,z.string().uuid().parse(req.params.id)])).rows);});
}
