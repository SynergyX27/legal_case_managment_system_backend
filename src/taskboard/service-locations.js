import {z} from "zod";
import {isSuper,can} from "../services/access.service.js";
import {env} from "../config/env.js";
import {pool,transaction} from "../config/database.js";
import {assert} from "../utils/errors.js";
import {randomUUID} from "node:crypto";

export const servicePoint=z.object({lat:z.number().min(-90).max(90),lng:z.number().min(-180).max(180)}).nullable();
export function locationAddress(row){
 const d=row.case_data||row.data?.location||{};
 return [...new Set([d.residentAddress||d.address,d.city,d.state,d.zip].filter(Boolean))].join(", ");
}
export async function geocodeAddress(address){
 assert(env.GOOGLE_MAPS_API_KEY,503,"Google Maps server key is not configured.");
 const url=new URL("https://maps.googleapis.com/maps/api/geocode/json");
 url.searchParams.set("address",address);url.searchParams.set("key",env.GOOGLE_MAPS_API_KEY);
 let response;
 try{response=await fetch(url,{signal:AbortSignal.timeout(12000)});}catch{assert(false,503,"Google Maps could not be reached.");}
 assert(response.ok,503,"Google Maps could not be reached.");
 const body=await response.json();
 if(body.status==="ZERO_RESULTS") assert(false,422,"Google could not locate this address. Add the town and country or place the pin manually.");
 if(body.status!=="OK") assert(false,503,"Google Maps address lookup is unavailable ("+String(body.status||"unknown")+
   "). Ask the administrator to check the server Geocoding API key, billing and API restrictions.");
 assert(body.results?.[0]?.geometry?.location,422,"Address could not be located. Place the pin manually.");
 const r=body.results[0],p=r.geometry.location;
 return {lat:p.lat,lng:p.lng,formattedAddress:r.formatted_address,partial:!!r.partial_match};
}
export function locationRoutes(router,assignment){
 function owner(user){assert(isSuper(user),403,"Security is available to owners and super admins.");}
 router.post("/service-location/geocode",async(req,res)=>{
  assert(["owner","manager"].includes(req.user.role) &&
    (can(req.user,"taskboard.create") || can(req.user,"taskboard.edit")),403,"Service assignment permission required.");
  const {address}=z.object({address:z.string().trim().min(4).max(600)}).parse(req.body);
  res.json(await geocodeAddress(address));
 });
 router.get("/security/service-locations",async(req,res)=>{
  owner(req.user);
  const page=z.coerce.number().int().min(1).max(100000).parse(req.query.page||1);
  const search=String(req.query.search||"").slice(0,200);
  const rows=(await pool.query(`SELECT a.id,a.data->>'title' AS title,a.data->>'date' AS date,a.case_id,
   a.data->'servicePoint' AS point,c.data AS case_data,a.data
   FROM legalflow.task_assignments a LEFT JOIN legalflow.cases c ON c.id=a.case_id
   WHERE concat_ws(' ',a.data->>'title',c.data->>'address',c.data->>'residentAddress',a.data->'location'->>'address') ILIKE '%'||$1||'%'
   ORDER BY a.data->>'date' DESC NULLS LAST,a.id LIMIT 51 OFFSET $2`,[search,(page-1)*50])).rows;
  res.set("Cache-Control","private, no-store").json({rows:rows.slice(0,50).map(r=>({id:r.id,title:r.title,date:r.date,caseId:r.case_id,address:locationAddress(r),point:r.point||null})),hasNext:rows.length>50});
 });
 router.post("/security/service-locations/:id/mark",async(req,res)=>{
  owner(req.user);
  const row=await transaction(db=>assignment(db,req.user,req.params.id));
  const address=locationAddress(row);
  assert(address,422,"This service has no address.");
  const point=await geocodeAddress(address);
  await pool.query("UPDATE legalflow.task_assignments SET data=jsonb_set(data,'{servicePoint}',$2::jsonb),version=version+1,updated_at=now() WHERE id=$1 AND NOT (data ? 'servicePoint' AND data->'servicePoint' <> 'null'::jsonb)",[row.id,JSON.stringify({lat:point.lat,lng:point.lng})]);
  const saved=(await pool.query("SELECT data->'servicePoint' AS point FROM legalflow.task_assignments WHERE id=$1",[row.id])).rows[0];
  res.json({point:saved.point});
 });
}
