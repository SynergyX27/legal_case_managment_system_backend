import {Readable} from "node:stream";
import {pipeline} from "node:stream/promises";
import {randomUUID} from "node:crypto";
import {z} from "zod";
import {assert} from "../utils/errors.js";
import {pool,transaction} from "../config/database.js";
import {downloadFile} from "../services/dropbox.service.js";
export async function guestEvidence(req,res){
 const {rows}=await pool.query(`SELECT f.dropbox_path,f.mime FROM legalflow.tra_shares s JOIN legalflow.task_files f ON f.id=s.file_id
 JOIN legalflow.task_assignments a ON a.id=f.assignment_id JOIN legalflow.service_invoice_assignments i ON i.assignment_id=a.id
 WHERE s.token=$1 AND f.state='ready' AND (a.data->'duties'->'TRA'->'files') ? f.id
 UNION ALL
 SELECT f.dropbox_path,f.mime FROM legalflow.set_shares s JOIN legalflow.task_files f ON f.id=s.file_id
 JOIN legalflow.task_assignments a ON a.id=f.assignment_id JOIN legalflow.service_invoice_assignments i ON i.assignment_id=a.id
 WHERE s.token=$1 AND f.state='ready' AND ((a.data->'duties'->'SET-1'->'files') ? f.id OR (a.data->'duties'->'SET-2'->'files') ? f.id) LIMIT 1`,[z.string().uuid().parse(req.params.token)]);
 assert(rows[0],404,"Evidence link unavailable.");
 res.set({"Content-Type":rows[0].mime,"Cache-Control":"private, no-store","X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer"});
 await pipeline(Readable.fromWeb(await downloadFile(rows[0].dropbox_path)),res);
}
export function shareRoutes(router,assignment,audit){
 router.post("/assignments/:id/release",async(req,res)=>{
 const {kind,file,enable}=z.object({kind:z.enum(["SET-1","SET-2","TRA"]),file:z.string().max(200),enable:z.boolean()}).parse(req.body);
 await transaction(async db=>{const job=await assignment(db,req.user,req.params.id,true);
 assert(job.data.duties?.[kind]?.files?.includes(file),404,"Task evidence unavailable.");
 const f=(await db.query("SELECT document_id FROM legalflow.task_files WHERE id=$1 AND assignment_id=$2 AND state='ready' FOR UPDATE",[file,job.id])).rows[0];
 assert(f,404,"Photo unavailable.");
 if(kind==="TRA"){
 if(enable)await db.query("INSERT INTO legalflow.tra_shares VALUES($1,$2,$3) ON CONFLICT DO NOTHING",[file,randomUUID(),req.user.id]);
 else await db.query("DELETE FROM legalflow.tra_shares WHERE file_id=$1",[file]);
 }else{
 if(f.document_id)await db.query("UPDATE legalflow.documents SET approval=$2,updated_at=now() WHERE id=$1",[f.document_id,enable?"approved":"pending"]);
 if(enable)await db.query("INSERT INTO legalflow.set_shares(file_id,token,approved_by) VALUES($1,$2,$3) ON CONFLICT(file_id) DO UPDATE SET token=excluded.token,approved_by=excluded.approved_by,approved_at=now()",[file,randomUUID(),req.user.id]);
 else await db.query("DELETE FROM legalflow.set_shares WHERE file_id=$1",[file]);
 }
 await audit(db,req.user,job.id,"Evidence visibility",null,{file,kind,enable});
 });res.json({ok:true});
 });
}
