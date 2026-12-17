import {randomUUID} from "node:crypto";
import {fileTypeFromBuffer} from "file-type";
import {pool,transaction} from "../config/database.js";
import {assert} from "../utils/errors.js";
import {audit} from "../models/audit.model.js";

export async function uploadAvatar(req,res){
 const bytes=req.file?.buffer;
 assert(bytes && bytes.length<=5*1024*1024,422,"Choose an image up to 5 MB.");
 const type=await fileTypeFromBuffer(bytes);
 assert(type && ["image/png","image/jpeg","image/webp"].includes(type.mime),422,"Choose a PNG, JPEG or WebP image.");
 const version=randomUUID();
 await transaction(async db=>{
  await db.query(`INSERT INTO legalflow.user_avatars(user_id,content,mime,version) VALUES($1,$2,$3,$4)
   ON CONFLICT(user_id) DO UPDATE SET content=excluded.content,mime=excluded.mime,version=excluded.version,updated_at=now()`,[req.user.id,bytes,type.mime,version]);
  await db.query("UPDATE legalflow.users SET avatar_version=$2,updated_at=now() WHERE id=$1",[req.user.id,version]);
  await audit(db,req.user,"profile.avatar.updated",req.user.id);
 });
 res.json({version});
}
export async function removeAvatar(req,res){
 await transaction(async db=>{
  await db.query("DELETE FROM legalflow.user_avatars WHERE user_id=$1",[req.user.id]);
  await db.query("UPDATE legalflow.users SET avatar_version=NULL,updated_at=now() WHERE id=$1",[req.user.id]);
  await audit(db,req.user,"profile.avatar.removed",req.user.id);
 });
 res.json({ok:true});
}
export async function getAvatar(req,res){
 // Only authenticated users may fetch an avatar. Crew can see themselves,
 // their office contacts and participants on their assigned services.
 const id=req.params.id;
 if(req.user.role==="crew" && id!==req.user.id){
  const allowed=await pool.query(`SELECT 1 FROM legalflow.users u WHERE u.id=$2 AND u.deleted_at IS NULL AND u.status='Active' AND
   (u.role='owner' OR (u.role='manager' AND EXISTS(SELECT 1 FROM legalflow.crew_profiles p WHERE p.user_id=$1 AND p.manager_id=u.id))
   OR EXISTS(SELECT 1 FROM legalflow.task_crew a JOIN legalflow.task_crew b ON a.assignment_id=b.assignment_id WHERE a.user_id=$1 AND b.user_id=u.id))`,[req.user.id,id]);
  assert(allowed.rowCount,404,"Profile photo unavailable.");
 }
 const row=(await pool.query("SELECT content,mime,version FROM legalflow.user_avatars WHERE user_id=$1",[id])).rows[0];
 assert(row,404,"Profile photo unavailable.");
 res.set({"Content-Type":row.mime,"Cache-Control":"private, no-store","X-Content-Type-Options":"nosniff"}).send(row.content);
}
