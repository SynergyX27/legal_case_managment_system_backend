import {assertNotBlocked} from "../services/moderation.service.js";
import {enqueuePush} from "../services/push.service.js";
import multer from "multer";
import {fileTypeFromBuffer} from "file-type";
import {createHash} from "node:crypto";
import {Readable} from "node:stream";
import {pipeline} from "node:stream/promises";
import * as dropbox from "../services/dropbox.service.js";
import {env} from "../config/env.js";
import {z} from "zod";
import {pool,transaction} from "../config/database.js";
import {assert} from "../utils/errors.js";
const joins=`FROM (SELECT assignment_id,user_id FROM legalflow.task_crew UNION SELECT t.assignment_id,cm.user_id FROM legalflow.connect_closed_members cm JOIN legalflow.connect_threads t ON t.id=cm.thread_id WHERE t.kind='site' AND t.assignment_id IS NOT NULL) tc JOIN legalflow.task_assignments a ON a.id=tc.assignment_id LEFT JOIN legalflow.cases c ON c.id=a.case_id JOIN legalflow.users u ON u.id=tc.user_id`;
const scope=`($2='owner' OR ($2='manager' AND coalesce(c.manager_id,a.standalone_manager_id)=$1) OR tc.user_id=$1 OR
 (a.data->>'leadId'=$1 AND a.data->'chatGrants'->($1::text) ? tc.user_id AND EXISTS(SELECT 1 FROM legalflow.task_crew lc WHERE lc.assignment_id=a.id AND lc.user_id=$1)))`;
const reads=`LEFT JOIN legalflow.field_reads r ON r.assignment_id=a.id AND r.member_id=tc.user_id AND r.reader=$1`;
export async function allowed(db,req,write=false){const result=await db.query(`SELECT a.id,a.data->>'status' AS status,EXISTS(SELECT 1 FROM legalflow.connect_threads t WHERE t.thread_key='site:'||a.id AND t.closed_at IS NOT NULL) AS closed ${joins} WHERE ${scope} AND a.id=$3 AND tc.user_id=$4 FOR SHARE OF a`,[req.user.id,req.user.role,req.params.id,req.params.member]);assert(result.rowCount,403,"Conversation access unavailable.");const canSend=!result.rows[0].closed&&!["Completed","Cancelled"].includes(result.rows[0].status)&&(req.user.role!=="manager"||req.user.permissions?.["cases.edit"]===true);if(write)assert(canSend,403,"This assignment conversation is read-only.");return canSend;}
async function propertyRecipient(db,req){
 const target=req.params.member;
 let recipient=target;
 if(req.user.id===target){
  recipient=(await db.query(`SELECT coalesce(c.manager_id,a.standalone_manager_id) AS id
   FROM legalflow.task_assignments a LEFT JOIN legalflow.cases c ON c.id=a.case_id WHERE a.id=$1`,[req.params.id])).rows[0]?.id;
 }
 return recipient;
}
async function checkPropertyBlock(db,req){await assertNotBlocked(db,req.user.id,await propertyRecipient(db,req));}
async function pushPropertyMessage(db,req,messageId){
 const target=req.params.member,recipient=await propertyRecipient(db,req);
 if(!recipient||recipient===req.user.id)return;
 await enqueuePush(db,[recipient],"property-message:"+messageId,{title:"New message",body:"You have a new property message.",
  channelId:"messages",data:{type:"property",assignmentId:req.params.id,memberId:target}});
}
export function privateChat(router,assignment,signal){
 router.get("/inbox",async(req,res)=>{
  const q=z.string().trim().max(200).parse(req.query.q??"").toLowerCase(), filter=z.string().max(200).optional().parse(req.query.assignment);
  const limit=z.coerce.number().int().min(1).max(100).default(50).parse(req.query.limit),offset=z.coerce.number().int().min(0).max(100000).default(0).parse(req.query.offset),memberFilter=z.string().max(200).optional().parse(req.query.member);
  const {rows}=await pool.query(`SELECT a.id AS assignment,tc.user_id AS member,u.name,
   CASE WHEN tc.user_id=$1 THEN coalesce(c.manager_id,a.standalone_manager_id) ELSE tc.user_id END AS "peerId",
   CASE WHEN tc.user_id=$1 THEN (SELECT name FROM legalflow.users WHERE id=coalesce(c.manager_id,a.standalone_manager_id)) ELSE u.name END AS "peerName",
   u.avatar_version AS "avatarVersion",a.data->>'status' AS status,a.data->>'title' AS title,coalesce(nullif(c.data->>'residentAddress',''),c.data->>'address',a.data->'location'->>'address') AS address,
   count(m.id) FILTER(WHERE m.user_id<>$1 AND m.id>coalesce(r.through,0))::int AS unread,max(m.sent_at) AS "lastAt",
   (array_agg(m.body ORDER BY m.id DESC) FILTER(WHERE m.id IS NOT NULL))[1] AS preview ${joins} ${reads}
   LEFT JOIN legalflow.task_messages m ON m.assignment_id=a.id AND m.member_id=tc.user_id AND legalflow.content_message_visible($1,m.user_id,m.moderated_at)
   WHERE ${scope} AND ($4::text IS NULL OR a.id=$4) AND ($7::text IS NULL OR tc.user_id=$7) GROUP BY a.id,tc.user_id,u.name,u.avatar_version,c.id
   HAVING $3='' OR strpos(lower(concat_ws(' ',u.name,a.data->>'title',c.number,c.data->>'residentAddress',c.data->>'address',a.data->'location'->>'address')),$3)>0 OR bool_or(strpos(lower(m.body),$3)>0)
   ORDER BY max(m.id) DESC NULLS LAST,a.id,tc.user_id LIMIT $5 OFFSET $6`,[req.user.id,req.user.role,q,filter??null,limit+1,offset,memberFilter??null]);
  const items=rows.slice(0,limit);res.json({items,hasMore:rows.length>limit,nextOffset:offset+items.length});
 });
 router.get("/chat/unread",async(req,res)=>{
  const {rows}=await pool.query(`SELECT a.id,count(m.id)::int AS count ${joins} ${reads}
    JOIN legalflow.task_messages m ON m.assignment_id=a.id AND m.member_id=tc.user_id AND legalflow.content_message_visible($1,m.user_id,m.moderated_at) WHERE ${scope} AND m.user_id<>$1 AND m.id>coalesce(r.through,0) GROUP BY a.id`,[req.user.id,req.user.role]);
  res.json(Object.fromEntries(rows.map(row=>[row.id,row.count])));
 });
 // Explicitly mark all accessible property conversations read.
 router.post("/chat/read-all",async(req,res)=>{
  await transaction(async db=>{
   await db.query(`INSERT INTO legalflow.field_reads(assignment_id,member_id,reader,through)
    SELECT a.id,tc.user_id,$1,max(m.id) ${joins} JOIN legalflow.task_messages m ON m.assignment_id=a.id AND m.member_id=tc.user_id AND legalflow.content_message_visible($1,m.user_id,m.moderated_at)
    WHERE ${scope} GROUP BY a.id,tc.user_id
    ON CONFLICT(assignment_id,member_id,reader) DO UPDATE SET through=greatest(field_reads.through,excluded.through)`,[req.user.id,req.user.role]);
  });
  signal(null,req.user.id);res.json({ok:true});
 });
 router.post("/assignments/:id/chat-access",async(req,res)=>{
  const {member,enable}=z.object({member:z.string().max(200),enable:z.boolean()}).parse(req.body);
  await transaction(async db=>{const a=await assignment(db,req.user,req.params.id,true),lead=a.data.leadId;
   assert(a.crew.includes(lead)&&a.crew.includes(member)&&lead!==member,422,"Choose an assigned lead and crew member.");
   const grants=new Set(a.data.chatGrants?.[lead]??[]);if(enable)grants.add(member);else grants.delete(member);
   await db.query("UPDATE legalflow.task_assignments SET data=jsonb_set(data,'{chatGrants}',$2::jsonb) WHERE id=$1",[a.id,JSON.stringify({...a.data.chatGrants,[lead]:[...grants]})]);
  });res.json({ok:true});
 });
 const path="/assignments/:id/private/:member/messages";
 router.get(path,async(req,res)=>{
  const before=z.string().regex(/^[1-9]\d{0,17}$/).optional().parse(req.query.before);
  const search=z.string().trim().max(200).default("").parse(req.query.q);
  const result=await transaction(async db=>{const canSend=await allowed(db,req);const rows=(await db.query(`SELECT m.id::text,m.user_id AS "authorId",u.name AS "authorName",u.avatar_version AS "avatarVersion",m.sent_at AS "sentAt",body,
   (SELECT json_build_object('name',f.name,'mime',f.mime,'bytes',f.bytes) FROM legalflow.task_message_attachments f WHERE f.message_id=m.id) AS attachment
   FROM legalflow.task_messages m JOIN legalflow.users u ON u.id=m.user_id WHERE assignment_id=$1 AND member_id=$2 AND legalflow.content_message_visible($5,m.user_id,m.moderated_at) AND ($3::bigint IS NULL OR m.id<$3) AND ($4='' OR strpos(lower(m.body),lower($4))>0) ORDER BY m.id DESC LIMIT 51`,[req.params.id,req.params.member,before??null,search,req.user.id])).rows;return {rows,canSend};});
  res.json({messages:result.rows.slice(0,50).reverse(),hasOlder:result.rows.length>50,canSend:result.canSend});
 });
 const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:10*1024*1024,files:1,fields:2}});
 router.post(path+"/attachment",upload.single("file"),async(req,res)=>{
  assert(req.file?.size>0,422,"Choose a file to attach.");
  const {clientId,body}=z.object({clientId:z.string().uuid(),body:z.string().trim().max(4000).default("")}).parse(req.body);
  const file=req.file, detected=await fileTypeFromBuffer(file.buffer);
  const allowedMimes=new Set(["image/jpeg","image/png","image/webp","image/gif","image/avif","application/pdf",
   "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
   "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"]);
  const mime=detected?.mime || (["text/plain","text/csv"].includes(file.mimetype)&&!file.buffer.includes(0) ? file.mimetype : "");
  assert(allowedMimes.has(mime)||["text/plain","text/csv"].includes(mime),422,"Unsupported attachment type.");
  const name=file.originalname.replace(/[\\/\x00-\x1f]/g,"_").slice(0,240)||"attachment";
  const hash=createHash("sha256").update(file.buffer).digest("hex");
  const result=await transaction(async db=>{
   await allowed(db,req,true);await checkPropertyBlock(db,req);
   const lockKey=JSON.stringify([req.params.id,req.user.id,clientId]);
   await db.query("SELECT pg_advisory_xact_lock(hashtext($1))",[lockKey]);
   const existing=(await db.query(`SELECT m.id,m.member_id,m.body,f.sha256,f.name,f.mime,f.bytes FROM legalflow.task_messages m
    LEFT JOIN legalflow.task_message_attachments f ON f.message_id=m.id WHERE m.assignment_id=$1 AND m.user_id=$2 AND m.client_id=$3`,
    [req.params.id,req.user.id,clientId])).rows[0];
   const text=body||name;
   if(existing){
    assert(existing.member_id===req.params.member&&existing.body===text&&existing.sha256===hash&&existing.name===name,409,"Attachment identifier already used.");
    return {id:String(existing.id),attachment:{name:existing.name,mime:existing.mime,bytes:existing.bytes},body:text};
   }
   const key=createHash("sha256").update(lockKey).digest("hex");
   const location=env.DROPBOX_ROOT.replace(/\/$/,"")+"/chat-attachments/"+key+"/"+hash;
   await dropbox.uploadReservedFile(location,file.buffer);
   const id=(await db.query("INSERT INTO legalflow.task_messages(assignment_id,member_id,user_id,client_id,body) VALUES($1,$2,$3,$4,$5) RETURNING id::text",
    [req.params.id,req.params.member,req.user.id,clientId,text])).rows[0].id;
   await db.query("INSERT INTO legalflow.task_message_attachments(message_id,name,mime,bytes,sha256,dropbox_path) VALUES($1,$2,$3,$4,$5,$6)",
    [id,name,mime,file.size,hash,location]);
   await pushPropertyMessage(db,req,id);
   return {id,body:text,attachment:{name,mime,bytes:file.size}};
  });
  signal(null,req.user.id);res.status(201).json(result);
 });
 router.get(path+"/:messageId/attachment",async(req,res)=>{
  const id=z.string().regex(/^[1-9]\d{0,17}$/).parse(req.params.messageId);
  const f=await transaction(async db=>{
   await allowed(db,req);
   return (await db.query(`SELECT f.* FROM legalflow.task_message_attachments f JOIN legalflow.task_messages m ON m.id=f.message_id
    WHERE m.id=$1 AND m.assignment_id=$2 AND m.member_id=$3 AND legalflow.content_message_visible($4,m.user_id,m.moderated_at)`,[id,req.params.id,req.params.member,req.user.id])).rows[0];
  });
  assert(f,404,"Attachment not found.");
  const stream=await dropbox.downloadFile(f.dropbox_path);
  res.setHeader("Content-Type",f.mime);res.setHeader("X-Content-Type-Options","nosniff");
  res.setHeader("Cache-Control","private, no-store");
  res.setHeader("Content-Disposition","attachment; filename*=UTF-8''"+encodeURIComponent(f.name));
  await pipeline(Readable.fromWeb(stream),res);
 });
 router.post(path,async(req,res)=>{
  const {clientId,body}=z.object({clientId:z.string().uuid(),body:z.string().trim().min(1).max(4000)}).parse(req.body);
  const result=await transaction(async db=>{const a=await assignment(db,req.user,req.params.id);await allowed(db,req,true);await checkPropertyBlock(db,req);
   const r=await db.query(`INSERT INTO legalflow.task_messages(assignment_id,member_id,user_id,client_id,body) VALUES($1,$2,$3,$4,$5) ON CONFLICT(assignment_id,user_id,client_id) DO UPDATE SET client_id=excluded.client_id WHERE task_messages.member_id=excluded.member_id AND task_messages.body=excluded.body RETURNING id::text,user_id AS "authorId",body,sent_at AS "sentAt"`,[a.id,req.params.member,req.user.id,clientId,body]);assert(r.rowCount,409,"Duplicate message identifier.");await pushPropertyMessage(db,req,r.rows[0].id);return {a,msg:r.rows[0]};});
  signal(result.a);res.json({...result.msg,authorName:req.user.name});
 });
 router.post(path+"/read",async(req,res)=>{
  const {through}=z.object({through:z.string().regex(/^[1-9]\d{0,17}$/)}).parse(req.body);
  await transaction(async db=>{await allowed(db,req);await db.query(`INSERT INTO legalflow.field_reads(assignment_id,member_id,reader,through)
    SELECT assignment_id,member_id,$3,id FROM legalflow.task_messages WHERE assignment_id=$1 AND member_id=$2 AND id=$4
    ON CONFLICT(assignment_id,member_id,reader) DO UPDATE SET through=greatest(field_reads.through,excluded.through)`,[req.params.id,req.params.member,req.user.id,through]);});
  signal(null,req.user.id);res.json({ok:true});
 });
}
