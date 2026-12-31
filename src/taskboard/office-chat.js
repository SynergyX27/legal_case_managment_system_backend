import {can} from "../services/access.service.js";
import {assertNotBlocked} from "../services/moderation.service.js";
import {chatUpload,inspectChatFile} from "./chat-file.js";
import {createHash} from "node:crypto";
import {Readable} from "node:stream";
import {pipeline} from "node:stream/promises";
import * as dropbox from "../services/dropbox.service.js";
import {env} from "../config/env.js";
import {randomUUID} from "node:crypto";
import {z} from "zod";
import {pool,transaction} from "../config/database.js";
import {assert} from "../utils/errors.js";
import {notify} from "../models/audit.model.js";

// Crew can only use their own office contacts. Crew standing deactivation does
// not remove access to the office while the login account remains active.
export async function contacts(db,user){
 assert(user.role==="crew",403,"Crew office inbox access required.");
 return (await db.query(`SELECT u.id,u.name,u.avatar_version AS "avatarVersion",u.role,
  (u.id=p.manager_id OR EXISTS(SELECT 1 FROM legalflow.task_crew tc JOIN legalflow.task_assignments a ON a.id=tc.assignment_id
   LEFT JOIN legalflow.cases ca ON ca.id=a.case_id WHERE tc.user_id=$1 AND COALESCE(NULLIF(a.data->>'attendanceManagerId',''),ca.manager_id,a.standalone_manager_id)=u.id)) AS "isAttendanceManager"
  FROM legalflow.users u LEFT JOIN legalflow.crew_profiles p ON p.user_id=$1
  WHERE u.deleted_at IS NULL AND u.status='Active' AND u.role IN ('owner','manager')
  AND (u.id=p.manager_id OR EXISTS(SELECT 1 FROM legalflow.task_crew tc JOIN legalflow.task_assignments a ON a.id=tc.assignment_id
   LEFT JOIN legalflow.cases ca ON ca.id=a.case_id WHERE tc.user_id=$1 AND COALESCE(NULLIF(a.data->>'attendanceManagerId',''),ca.manager_id,a.standalone_manager_id)=u.id)
   OR EXISTS(SELECT 1 FROM legalflow.conversations c JOIN legalflow.conversation_members cm ON cm.conversation_id=c.id AND cm.user_id=$1
    JOIN legalflow.conversation_members om ON om.conversation_id=c.id AND om.user_id=u.id
    JOIN legalflow.messages m ON m.conversation_id=c.id
    WHERE c.pair=CASE WHEN u.id<$1 THEN u.id||':'||$1 ELSE $1||':'||u.id END))
  ORDER BY CASE WHEN u.id=p.manager_id THEN 0 ELSE 1 END,u.name`,[user.id])).rows;
}
async function thread(db,user,officeId){
 const allowed=await contacts(db,user);
 assert(allowed.some(c=>c.id===officeId),403,"Office contact unavailable.");
 const pair=[user.id,officeId].sort().join(":");
 const id=(await db.query(`INSERT INTO legalflow.conversations(id,pair) VALUES($1,$2)
 ON CONFLICT(pair) DO UPDATE SET pair=$2 RETURNING id`,[randomUUID(),pair])).rows[0].id;
 for(const uid of [user.id,officeId]) await db.query(
  "INSERT INTO legalflow.conversation_members(conversation_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING",[id,uid]);
 return id;
}
export async function officeMembers(db,user,crewId=null){
 assert(["owner","manager"].includes(user.role)&&(!user.role_profile||can(user,"chat.use")),403,"Office messaging permission required.");
 return (await db.query(`SELECT u.id,u.name,u.avatar_version AS "avatarVersion",c.id AS conversation,
  m.text AS preview,m.at FROM legalflow.users u
  LEFT JOIN legalflow.conversations c ON c.pair=CASE WHEN u.id<$1 THEN u.id||':'||$1 ELSE $1||':'||u.id END
  LEFT JOIN LATERAL (SELECT text,at FROM legalflow.messages WHERE conversation_id=c.id AND legalflow.content_message_visible($1,user_id,moderated_at) ORDER BY at DESC,id DESC LIMIT 1) m ON true
  WHERE u.role='crew' AND u.deleted_at IS NULL AND u.status='Active' AND ($2::text IS NULL OR u.id=$2)
  ORDER BY m.at DESC NULLS LAST,u.name LIMIT 500`,[user.id,crewId])).rows;
}
async function officeThread(db,user,crewId){
 const crew=(await officeMembers(db,user,crewId)).find(c=>c.id===crewId);
 assert(crew,403,"Crew conversation unavailable.");
 const pair=[user.id,crewId].sort().join(":");
 const id=(await db.query("INSERT INTO legalflow.conversations(id,pair) VALUES($1,$2) ON CONFLICT(pair) DO UPDATE SET pair=$2 RETURNING id",[randomUUID(),pair])).rows[0].id;
 for(const uid of [user.id,crewId])await db.query("INSERT INTO legalflow.conversation_members(conversation_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING",[id,uid]);
 return id;
}
async function authorizedThread(db,req,crewView){
 return crewView?thread(db,req.user,req.params.id):officeThread(db,req.user,req.params.id);
}
async function officeMessages(db,id,req){
 const q=z.string().trim().max(200).default("").parse(req.query.q);
 const exporting=z.enum(["0","1"]).default("0").parse(req.query.export)==="1";
 const rows=(await db.query(`SELECT m.id,m.user_id AS "authorId",u.name AS "authorName",u.avatar_version AS "avatarVersion",
 m.text AS body,m.at AS "sentAt",
 (SELECT json_build_object('name',f.name,'mime',f.mime,'bytes',f.bytes) FROM legalflow.office_message_attachments f WHERE f.message_id=m.id) AS attachment
 FROM legalflow.messages m JOIN legalflow.users u ON u.id=m.user_id
 WHERE m.conversation_id=$1 AND legalflow.content_message_visible($4,m.user_id,m.moderated_at) AND ($2='' OR strpos(lower(m.text),lower($2))>0 OR EXISTS(
 SELECT 1 FROM legalflow.office_message_attachments f WHERE f.message_id=m.id AND strpos(lower(f.name),lower($2))>0))
 ORDER BY m.at DESC,m.id DESC LIMIT $3`,[id,q,exporting?10001:100,req.user.id])).rows.reverse();
 assert(!exporting||rows.length<=10000,422,"Conversation exceeds the export limit of 10,000 messages.");
 return rows;
}
function officeAttachmentRoutes(router,base,crewView){
 router.post(base+"/:id/attachment",chatUpload.single("file"),async(req,res)=>{
  const file=await inspectChatFile(req.file);
  const {clientId,body}=z.object({clientId:z.string().uuid(),body:z.string().trim().max(4000).default("")}).parse(req.body);
  await transaction(async db=>{
   const id=await authorizedThread(db,req,crewView);
   await assertNotBlocked(db,req.user.id,req.params.id);
   await db.query("SELECT pg_advisory_xact_lock(hashtext($1))",[clientId]);
   const existing=(await db.query(`SELECT m.conversation_id,m.user_id,m.text,f.sha256,f.name FROM legalflow.messages m
    LEFT JOIN legalflow.office_message_attachments f ON f.message_id=m.id WHERE m.id=$1`,[clientId])).rows[0];
   const text=body||file.name;
   if(existing){assert(existing.conversation_id===id&&existing.user_id===req.user.id&&existing.text===text&&existing.sha256===file.hash&&existing.name===file.name,409,"Message identifier already used.");return;}
   const key=createHash("sha256").update(id+":"+req.user.id+":"+clientId).digest("hex");
   const location=env.DROPBOX_ROOT.replace(/\/$/,"")+"/office-chat/"+key+"/"+file.hash;
   await dropbox.uploadReservedFile(location,req.file.buffer);
   await db.query("INSERT INTO legalflow.messages(id,conversation_id,user_id,text) VALUES($1,$2,$3,$4)",[clientId,id,req.user.id,text]);
   await db.query("INSERT INTO legalflow.office_message_attachments(message_id,name,mime,bytes,sha256,dropbox_path) VALUES($1,$2,$3,$4,$5,$6)",
    [clientId,file.name,file.mime,file.bytes,file.hash,location]);
   await notify(db,[req.params.id],"message",req.user.name+" sent an attachment","/communications",
    {key:"office:"+clientId,payload:{title:"New message",body:"You have a new office message.",channelId:"messages",
     data:{type:"office",contactId:req.user.id}}});
  });
  res.status(201).json({ok:true});
 });
 router.get(base+"/:id/messages/:messageId/attachment",async(req,res)=>{
  const messageId=z.string().uuid().parse(req.params.messageId);
  const f=await transaction(async db=>{
   const id=await authorizedThread(db,req,crewView);
   return (await db.query(`SELECT f.* FROM legalflow.office_message_attachments f JOIN legalflow.messages m ON m.id=f.message_id
    WHERE m.id=$1 AND m.conversation_id=$2 AND legalflow.content_message_visible($3,m.user_id,m.moderated_at)`,[messageId,id,req.user.id])).rows[0];
  });
  assert(f,404,"Attachment not found.");
  const stream=await dropbox.downloadFile(f.dropbox_path);
  res.setHeader("Content-Type",f.mime);res.setHeader("X-Content-Type-Options","nosniff");
  res.setHeader("Cache-Control","private, no-store");
  res.setHeader("Content-Disposition","attachment; filename*=UTF-8''"+encodeURIComponent(f.name));
  await pipeline(Readable.fromWeb(stream),res);
 });
}
export function officeChatRoutes(router){
 officeAttachmentRoutes(router,"/office-crew",false);
 officeAttachmentRoutes(router,"/office-inbox",true);
 // Office inbox reads are shared by web and mobile through conversation_members.
 router.get("/office-unread",async(req,res)=>{
  const u=req.user;
  let pairs;
  if(u.role==="crew") pairs=(await contacts(pool,u)).map(p=>[u.id,p.id]);
  else pairs=(await officeMembers(pool,u)).map(p=>[u.id,p.id]);
  const keys=pairs.map(pair=>pair.sort().join(":"));
  const row=(await pool.query(`SELECT count(m.id)::int AS count FROM legalflow.conversations c
   JOIN legalflow.conversation_members cm ON cm.conversation_id=c.id AND cm.user_id=$1
   LEFT JOIN legalflow.messages last ON last.id=cm.last_read_id AND last.conversation_id=c.id
   JOIN legalflow.messages m ON m.conversation_id=c.id AND m.user_id<>$1 AND legalflow.content_message_visible($1,m.user_id,m.moderated_at)
   WHERE c.pair=ANY($2::text[]) AND (last.id IS NULL OR (m.at,m.id)>(last.at,last.id))`,[u.id,keys])).rows[0];
  res.set("Cache-Control","private, no-store").json({count:row.count});
 });
 async function markOfficeRead(req,res){
  const {lastMessageId}=z.object({lastMessageId:z.string().uuid()}).parse(req.body);
  await transaction(async db=>{
   const id=req.user.role==="crew"?await thread(db,req.user,req.params.id):await officeThread(db,req.user,req.params.id);
   const updated=await db.query(`UPDATE legalflow.conversation_members cm SET last_read_id=m.id
    FROM legalflow.messages m WHERE cm.conversation_id=$1 AND cm.user_id=$2 AND m.id=$3 AND m.conversation_id=$1
    AND (cm.last_read_id IS NULL OR NOT EXISTS(SELECT 1 FROM legalflow.messages old WHERE old.id=cm.last_read_id AND (old.at,old.id)>(m.at,m.id)))`,[id,req.user.id,lastMessageId]);
   assert(updated.rowCount,422,"Message not found or already read.");
  });
  res.json({ok:true});
 }
 router.post("/office-inbox/:id/read",markOfficeRead);
 router.post("/office-crew/:id/read",markOfficeRead);
 router.get("/office-crew",async(req,res)=>{
  const rows=await officeMembers(pool,req.user);
  for(const p of rows){
   const key=[req.user.id,p.id].sort().join(":");
   const r=(await pool.query(`SELECT count(m.id)::int AS count FROM legalflow.conversations c
    JOIN legalflow.conversation_members cm ON cm.conversation_id=c.id AND cm.user_id=$1
    LEFT JOIN legalflow.messages last ON last.id=cm.last_read_id
    JOIN legalflow.messages m ON m.conversation_id=c.id AND m.user_id<>$1 AND legalflow.content_message_visible($1,m.user_id,m.moderated_at)
    WHERE c.pair=$2 AND (last.id IS NULL OR (m.at,m.id)>(last.at,last.id))`,[req.user.id,key])).rows[0];
   p.unread=r.count;
  }
  res.set("Cache-Control","private, no-store").json(rows);
 });
 router.get("/office-crew/:id/messages",async(req,res)=>{
  const messages=await transaction(async db=>{
   const id=await officeThread(db,req.user,req.params.id);
   return await officeMessages(db,id,req);
  });res.set("Cache-Control","private, no-store").json({messages});
 });
 router.post("/office-crew/:id/messages",async(req,res)=>{
  const {body,clientId}=z.object({body:z.string().trim().min(1).max(4000),clientId:z.string().uuid()}).parse(req.body);
  await transaction(async db=>{
   const id=await officeThread(db,req.user,req.params.id);
   await assertNotBlocked(db,req.user.id,req.params.id);
   const inserted=await db.query("INSERT INTO legalflow.messages(id,conversation_id,user_id,text) VALUES($1,$2,$3,$4) ON CONFLICT(id) DO NOTHING RETURNING id",[clientId,id,req.user.id,body]);
   if(inserted.rowCount)await notify(db,[req.params.id],"message",req.user.name+" sent a message","/communications",
    {key:"office:"+clientId,payload:{title:"New message",body:"You have a new office message.",channelId:"messages",
     data:{type:"office",contactId:req.user.id}}});
   else assert((await db.query("SELECT 1 FROM legalflow.messages WHERE id=$1 AND conversation_id=$2 AND user_id=$3 AND text=$4",[clientId,id,req.user.id,body])).rowCount,409,"Message identifier already used.");
  });res.json({ok:true});
 });
 router.get("/office-inbox",async(req,res)=>{
  const result=await contacts(pool,req.user);
  for(const contact of result){
   const pair=[req.user.id,contact.id].sort().join(":");
   const row=(await pool.query(`SELECT c.id,m.text,m.at,
     (SELECT count(*)::int FROM legalflow.messages unread
      WHERE unread.conversation_id=c.id AND unread.user_id<>$2 AND legalflow.content_message_visible($2,unread.user_id,unread.moderated_at)
      AND (last.id IS NULL OR (unread.at,unread.id)>(last.at,last.id))) AS unread
    FROM legalflow.conversations c
    LEFT JOIN legalflow.conversation_members cm ON cm.conversation_id=c.id AND cm.user_id=$2
    LEFT JOIN legalflow.messages last ON last.id=cm.last_read_id AND last.conversation_id=c.id
    LEFT JOIN LATERAL (SELECT text,at FROM legalflow.messages WHERE conversation_id=c.id AND legalflow.content_message_visible($2,user_id,moderated_at) ORDER BY at DESC,id DESC LIMIT 1) m ON true
    WHERE c.pair=$1`,[pair,req.user.id])).rows[0];
   Object.assign(contact,{conversationId:row?.id??null,preview:row?.text??null,at:row?.at??null,unread:row?.unread??0});
  }
  res.set("Cache-Control","private, no-store").json(result);
 });
 router.get("/office-inbox/:officeId/messages",async(req,res)=>{
  const messages=await transaction(async db=>{
   const id=await thread(db,req.user,req.params.officeId);
   return await officeMessages(db,id,req);
  });
  res.set("Cache-Control","private, no-store").json({messages});
 });
 router.post("/office-inbox/:officeId/messages",async(req,res)=>{
  const {body,clientId}=z.object({body:z.string().trim().min(1).max(4000),clientId:z.string().uuid()}).parse(req.body);
  await transaction(async db=>{
   const id=await thread(db,req.user,req.params.officeId);
   await assertNotBlocked(db,req.user.id,req.params.officeId);
   // The client-generated ID makes retries safe.
   const inserted=await db.query(`INSERT INTO legalflow.messages(id,conversation_id,user_id,text) VALUES($1,$2,$3,$4)
    ON CONFLICT(id) DO NOTHING RETURNING id`,[clientId,id,req.user.id,body]);
   if(inserted.rowCount) await notify(db,[req.params.officeId],"message",req.user.name+" sent an office message","/communications",
    {key:"office:"+clientId,payload:{title:"New message",body:"You have a new office message.",channelId:"messages",
     data:{type:"office",contactId:req.user.id}}});
   else {
    const existing=(await db.query("SELECT 1 FROM legalflow.messages WHERE id=$1 AND conversation_id=$2 AND user_id=$3 AND text=$4",[clientId,id,req.user.id,body])).rowCount;
    assert(existing,409,"Message identifier already used.");
   }
  });
  res.json({ok:true});
 });
}
