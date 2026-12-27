import ExcelJS from "exceljs";
import {z} from "zod";
import {pool} from "../config/database.js";
import {workspaceScope} from "../services/studio-access.service.js";
import {caseScope} from "../services/access.service.js";
import {assert} from "../utils/errors.js";
const querySchema=z.object({q:z.string().trim().max(150).default(""),status:z.enum(["all","pending","scheduled","completed","declined","cancelled","expired"]).default("all"),from:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),to:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),archived:z.enum(["active","archived","all"]).default("active"),workspace:z.string().max(128).optional(),signer:z.string().max(150).optional(),page:z.coerce.number().int().min(1).max(100000).default(1)});
const statusSQL="CASE WHEN e.status='pending' AND e.expires_at<=now() THEN 'expired' WHEN e.status='pending' AND e.scheduled_at IS NOT NULL AND e.dispatched_at IS NULL THEN 'scheduled' ELSE e.status END";
function filtered(req){
 const f=querySchema.parse(req.query),ws=workspaceScope(req.user),cs=caseScope(req.user),values=[...ws.values,...cs.values],where=[ws.sql];
 const caseJoin=cs.sql.replace(/\$(\d+)/g,(_,n)=>"$"+(Number(n)+ws.values.length));
 const add=v=>{values.push(v);return "$"+values.length};
 if(f.archived!=="all")where.push("e.archived_at IS "+(f.archived==="active"?"NULL":"NOT NULL"));
 if(f.q){const p=add("%"+f.q+"%");where.push(`(e.title ILIKE ${p} OR w.name ILIKE ${p} OR c.number ILIKE ${p} OR EXISTS(SELECT 1 FROM legalflow.studio_signers s WHERE s.envelope_id=e.id AND (s.email ILIKE ${p} OR s.phone ILIKE ${p} OR s.display_name ILIKE ${p})))`);}
 if(f.signer){const p=add("%"+f.signer+"%");where.push(`EXISTS(SELECT 1 FROM legalflow.studio_signers s WHERE s.envelope_id=e.id AND (s.email ILIKE ${p} OR s.phone ILIKE ${p} OR s.display_name ILIKE ${p}))`);}
 if(f.status!=="all")where.push(statusSQL+"="+add(f.status));if(f.workspace)where.push("w.id="+add(f.workspace));if(f.from)where.push("e.created_at>="+add(f.from)+"::date");if(f.to)where.push("e.created_at<"+add(f.to)+"::date+interval '1 day'");
 return {f,values,base:` FROM legalflow.studio_envelopes e JOIN legalflow.studio_workspaces w ON w.id=e.workspace_id LEFT JOIN legalflow.cases c ON c.id=e.case_id AND (${caseJoin}) AND c.data->>'deleted' IS DISTINCT FROM 'true' WHERE ${where.join(" AND ")}`};
}
const cols=`e.id,e.title,w.id AS "workspaceId",w.name AS "workspaceName",c.number AS "caseNumber",${statusSQL} AS status,e.created_at AS "createdAt",e.expires_at AS "expiresAt",e.completed_at AS "completedAt",e.scheduled_at AS "scheduledAt",e.archived_at AS "archivedAt",(SELECT count(*)::int FROM legalflow.studio_signers s WHERE s.envelope_id=e.id) AS "signerCount",(SELECT count(*)::int FROM legalflow.studio_signers s WHERE s.envelope_id=e.id AND s.signed_at IS NOT NULL) AS "signedCount",(SELECT string_agg(s.display_name||' ('||COALESCE(s.email,s.phone,'No contact')||')',', ' ORDER BY s.position) FROM legalflow.studio_signers s WHERE s.envelope_id=e.id) AS recipients`;
export async function dashboard(req,res){
 const {f,values,base}=filtered(req);const [rows,stats,months]=await Promise.all([pool.query("SELECT "+cols+base+" ORDER BY e.created_at DESC,e.id LIMIT 50 OFFSET $"+(values.length+1),[...values,(f.page-1)*50]),pool.query(`SELECT count(*)::int AS total,count(*) FILTER(WHERE ${statusSQL}='completed')::int AS completed,count(*) FILTER(WHERE ${statusSQL}='pending')::int AS pending,count(*) FILTER(WHERE ${statusSQL}='scheduled')::int AS scheduled,count(*) FILTER(WHERE ${statusSQL} IN ('expired','declined','cancelled'))::int AS closed,avg(extract(epoch from (e.completed_at-COALESCE(e.dispatched_at,e.created_at)))/3600) FILTER(WHERE e.status='completed') AS "averageHours"`+base,values),pool.query(`SELECT to_char(date_trunc('month',e.created_at AT TIME ZONE 'UTC'),'YYYY-MM') AS month,count(*)::int AS sent,count(*) FILTER(WHERE e.status='completed')::int AS completed`+base+" GROUP BY 1 ORDER BY 1 DESC LIMIT 12",values)]);
 res.set("Cache-Control","no-store").json({rows:rows.rows,stats:stats.rows[0],months:months.rows.reverse(),page:f.page,pageSize:50});
}
export async function exportDashboard(req,res){
 const {values,base}=filtered(req);const rows=(await pool.query("SELECT "+cols+base+" ORDER BY e.created_at DESC,e.id LIMIT 10001",values)).rows;assert(rows.length<=10000,422,"Filter the report to 10,000 or fewer agreements.");
 const workbook=new ExcelJS.Workbook(),sheet=workbook.addWorksheet("Agreements");sheet.columns=[["title","Agreement",36],["workspaceName","Workspace",24],["caseNumber","Case",18],["status","Status",16],["recipients","Recipients",48],["signedCount","Signed",12],["signerCount","Signers",12],["createdAt","Created (UTC)",24],["expiresAt","Expires (UTC)",24],["completedAt","Completed (UTC)",24],["archivedAt","Archived (UTC)",24]].map(([key,header,width])=>({key,header,width}));
 for(const r of rows)sheet.addRow({...r,...Object.fromEntries(["createdAt","expiresAt","completedAt","archivedAt"].map(k=>[k,r[k]?new Date(r[k]).toISOString():""]))});sheet.getRow(1).font={bold:true};sheet.views=[{state:"frozen",ySplit:1}];sheet.autoFilter={from:"A1",to:"K1"};res.set("Cache-Control","no-store").type("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet").attachment("relmm-agreements.xlsx").send(Buffer.from(await workbook.xlsx.writeBuffer()));
}
