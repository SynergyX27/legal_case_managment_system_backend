import {events,listAutomatic,validTemplate} from "./automatic.js";
import {Router} from "express";
import {createHash} from "node:crypto";
import {Readable} from "node:stream";
import {pipeline} from "node:stream/promises";
import {env} from "../config/env.js";
import * as dropbox from "../services/dropbox.service.js";
import {chatUpload,inspectChatFile} from "../taskboard/chat-file.js";
import {z} from "zod";
import {rateLimit} from "express-rate-limit";
import {pool,transaction} from "../config/database.js";
import {assert} from "../utils/errors.js";
import {enqueuePush} from "../services/push.service.js";
import {assertNotBlocked,requireTerms} from "../services/moderation.service.js";
import {access,boardAdmin,officeRole,closedStatus,publishedIdentity,walkieKey} from "./policy.js";

export const connectRouter=Router();
const uuid=z.string().uuid(), uid=z.string().min(1).max(200);
const body=z.string().trim().min(1).max(4000);
const seq=z.string().regex(/^[1-9][0-9]{0,17}$/);
const uniqueIds=z.array(uid).max(500).transform(v=>[...new Set(v)]);
const roles=["owner","manager","staff"];
const q=async(db,sql,args=[]) => (await db.query(sql,args)).rows;
const one=async(db,sql,args=[]) => (await q(db,sql,args))[0];
const admin=req=>assert(boardAdmin(req.user),403,"Connect management permission required.");
const ownerOrModeration=req=>assert(req.user.role==="owner"||(req.user.role==="manager"&&req.user.permissions?.["moderation.manage"]===true),403,"Moderation permission required.");
const writeLimit=rateLimit({windowMs:60000,limit:60,standardHeaders:"draft-8",legacyHeaders:false});
connectRouter.use(async(req,res,next)=>{
 if(req.method==="POST"&&(/^\/threads\/[^/]+\/(messages|attachment)$/.test(req.path)||req.path==="/admin/announcements"))await requireTerms(pool,req.user.id);
 next();
});
connectRouter.use((req,res,next)=>{res.setHeader("Cache-Control","no-store");next();});

async function activeUser(db,id){
 return one(db,"SELECT id,name,role FROM legalflow.users WHERE id=$1 AND deleted_at IS NULL AND status='Active' FOR SHARE",[id]);
}
async function membership(db,boardId,userId,type){
 return !!(await one(db,"SELECT 1 FROM legalflow.connect_board_members WHERE board_id=$1 AND user_id=$2 AND member_type=$3 FOR SHARE",[boardId,userId,type]));
}
async function assignment(db,id){
 if(!id)return null;
 return one(db,"SELECT a.id,a.data->>'status' AS status,a.data->>'title' AS title,coalesce(c.manager_id,a.standalone_manager_id) AS manager_id FROM legalflow.task_assignments a LEFT JOIN legalflow.cases c ON c.id=a.case_id WHERE a.id=$1 FOR SHARE OF a",[id]);
}
async function assigned(db,a,userId){
 if(!a)return false;
 return !!(await one(db,"SELECT 1 FROM legalflow.task_crew WHERE assignment_id=$1 AND user_id=$2 FOR SHARE",[a,userId]));
}
async function ensureThread(db,key,kind,{boardId=null,subjectId=null,assignmentId=null,peerA=null,peerB=null}={}){
 const result=await one(db,`INSERT INTO legalflow.connect_threads(thread_key,kind,board_id,subject_id,assignment_id,peer_a,peer_b)
 VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(thread_key) DO UPDATE SET thread_key=EXCLUDED.thread_key RETURNING *`,
 [key,kind,boardId,subjectId,assignmentId,peerA,peerB]);
 return result;
}
async function getContext(db,user,id){
 const t=await one(db,"SELECT * FROM legalflow.connect_threads WHERE id=$1",[uuid.parse(id)]);
 assert(t,404,"Conversation unavailable.");
 // For board/assignment writes, lock the parent before acquiring a thread lock.
 const board=t.board_id?await one(db,"SELECT * FROM legalflow.connect_boards WHERE id=$1 FOR SHARE",[t.board_id]):null;
 const a=t.assignment_id?await assignment(db,t.assignment_id):null;
 const thread=await one(db,"SELECT * FROM legalflow.connect_threads WHERE id=$1 FOR UPDATE",[t.id]);
 assert(thread,404,"Conversation unavailable.");
 const staff=!!board&&await membership(db,board.id,user.id,"staff");
 const subjectMember=!!board&&await membership(db,board.id,t.subject_id,"participant");
 const member=!!a&&await assigned(db,a.id,user.id);
 const closedMember=!!(await one(db,"SELECT 1 FROM legalflow.connect_closed_members WHERE thread_id=$1 AND user_id=$2",[t.id,user.id]));
 const other=t.kind==="walkie"?(t.peer_a===user.id?t.peer_b:t.peer_a):null;
 const peerAssigned=!!a&&!!other&&await assigned(db,a.id,other);
 const assignmentOffice=!!a&&(user.role==="owner"||(user.role==="manager"&&a.manager_id===user.id));
 const permitted=access(user,{thread,board,staff,subjectMember,assigned:member,closedMember,peerAssigned,assignmentOffice,officeCanSend:user.role==="owner"||user.permissions?.["cases.edit"]===true,assignmentStatus:a?.status,assignmentExists:!!a});
 assert(permitted.read,404,"Conversation unavailable.");
 return {thread,board,a,other,...permitted};
}
async function participants(db,ctx,user){
 const t=ctx.thread;
 if(t.kind==="board"){
   if(user.id!==t.subject_id)return [t.subject_id];
   return (await q(db,"SELECT m.user_id FROM legalflow.connect_board_members m JOIN legalflow.users u ON u.id=m.user_id WHERE m.board_id=$1 AND m.member_type='staff' AND u.status='Active' AND u.deleted_at IS NULL ORDER BY m.user_id",[t.board_id])).map(x=>x.user_id);
 }
 if(t.kind==="walkie")return [ctx.other];
 if(t.kind==="site"){const ids=(await q(db,"SELECT user_id FROM legalflow.task_crew WHERE assignment_id=$1 AND user_id<>$2 ORDER BY user_id FOR SHARE",[t.assignment_id,user.id])).map(x=>x.user_id);if(ctx.a?.manager_id&&ctx.a.manager_id!==user.id)ids.push(ctx.a.manager_id);return ids;}
 return [];
}
async function send(db,ctx,user,clientId,text,file=null,buffer=null){
 assert(ctx.send,403,"This conversation is read-only.");
 // Block controls are enforced before accepting any two-way message.
 for(const other of [...new Set(await participants(db,ctx,user))].filter(Boolean).sort())await assertNotBlocked(db,user.id,other);
 const existing=await one(db,"SELECT m.id::text,m.actor_id,m.body,f.sha256,f.name FROM legalflow.connect_messages m LEFT JOIN legalflow.connect_message_attachments f ON f.message_id=m.id WHERE m.thread_id=$1 AND m.client_id=$2",[ctx.thread.id,clientId]);
 if(existing){
   assert(existing.actor_id===user.id&&existing.body===text&& (file?existing.sha256===file.hash&&existing.name===file.name:existing.sha256==null),409,"Message identifier already used.");
   return {id:existing.id};
 }
 const result=await one(db,"INSERT INTO legalflow.connect_messages(thread_id,actor_id,client_id,body,author_role) VALUES($1,$2,$3,$4,$5) RETURNING id::text",[ctx.thread.id,user.id,clientId,text,user.role]);
 if(file){
   const key=createHash("sha256").update(ctx.thread.id+":"+user.id+":"+clientId).digest("hex");
   const location=env.DROPBOX_ROOT.replace(/\/$/,"")+"/connect-chat/"+key+"/"+file.hash;
   await dropbox.uploadReservedFile(location,buffer);
   await db.query("INSERT INTO legalflow.connect_message_attachments(message_id,name,mime,bytes,sha256,dropbox_path) VALUES($1,$2,$3,$4,$5,$6)",[result.id,file.name,file.mime,file.bytes,file.hash,location]);
 }
 const recipients=[...new Set(await participants(db,ctx,user))].filter(id=>id&&id!==user.id);
 await push(db,recipients,"connect-message:"+result.id,ctx.thread.id,"New Connect message");
 return result;
}
async function push(db,recipients,key,threadId,title){
 if(!recipients.length)return;
 await enqueuePush(db,recipients,key,{title,body:"Open RELMM Connect to view the update.",channelId:"messages",data:{type:"connect",threadId}});
}
async function statusMessage(db,recipient,eventId,text,actorId=null,actorRole="system"){
 const active=await activeUser(db,recipient);
 if(!active||active.role!=="crew")return false;
 const t=await ensureThread(db,"status:"+recipient,"status",{subjectId:recipient});
 const existing=await one(db,"SELECT body,actor_id FROM legalflow.connect_messages WHERE thread_id=$1 AND client_id=$2",[t.id,eventId]);
 if(existing){assert(existing.body===text&&existing.actor_id===actorId,409,"Announcement identifier already used.");return true;}
 await db.query("INSERT INTO legalflow.connect_messages(thread_id,actor_id,client_id,body,author_role) VALUES($1,$2,$3,$4,$5)",[t.id,actorId,eventId,text,actorRole]);
 if(actorId)await push(db,[recipient],"connect-status:"+t.id+":"+eventId,t.id,"Status Notification");
 return true;
}
// Call this from approved RELMM event handlers using the existing transaction.
// Supply a stable UUID per event, never a client-supplied system identity.
export async function enqueueConnectStatus(db,recipient,eventId,text){
 return statusMessage(db,uid.parse(recipient),uuid.parse(eventId),body.parse(text),null);
}
connectRouter.get("/admin/automatic",async(req,res)=>{
 admin(req);res.json(await listAutomatic(pool));
});
connectRouter.put("/admin/automatic/:event",writeLimit,async(req,res)=>{
 admin(req);const key=req.params.event;assert(Object.hasOwn(events,key),404,"Unknown message event.");
 const v=z.object({enabled:z.boolean(),title:z.string().trim().min(1).max(120),template:z.string().trim().min(1).max(3500),crew:z.boolean(),office:z.boolean(),push:z.boolean()}).strict().parse(req.body);
 assert(validTemplate(v.title,events[key].variables)&&validTemplate(v.template,events[key].variables),422,"Use only the available template variables.");
 await pool.query(`INSERT INTO legalflow.connect_automatic_settings(event,enabled,title,template,crew,office,push,updated_by)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(event) DO UPDATE SET enabled=excluded.enabled,title=excluded.title,template=excluded.template,crew=excluded.crew,office=excluded.office,push=excluded.push,updated_by=excluded.updated_by,updated_at=now()`,[key,v.enabled,v.title,v.template,v.crew,v.office,v.push,req.user.id]);
 res.json({ok:true});
});
connectRouter.get("/admin/automatic/history",async(req,res)=>{
 admin(req);
 const v=z.object({event:z.string().max(100).default(""),status:z.enum(["","sent","skipped","failed"]).default(""),q:z.string().trim().max(200).default(""),offset:z.coerce.number().int().min(0).max(100000).default(0)}).parse(req.query);
 const rows=await q(pool,`SELECT h.*,coalesce(s.name,'Former crew member') AS subject_name,coalesce(u.name,'Former recipient') AS recipient_name,
 CASE WHEN NOT h.push_requested THEN 'not_requested' WHEN NOT EXISTS(SELECT 1 FROM legalflow.push_outbox p WHERE p.event_key=COALESCE(h.push_event_key,'automatic:'||h.id::text) AND p.user_id=h.recipient_id) THEN 'no_device'
 WHEN EXISTS(SELECT 1 FROM legalflow.push_outbox p WHERE p.event_key=COALESCE(h.push_event_key,'automatic:'||h.id::text) AND p.user_id=h.recipient_id AND p.state IN ('pending','receipt')) THEN 'queued'
 WHEN EXISTS(SELECT 1 FROM legalflow.push_outbox p WHERE p.event_key=COALESCE(h.push_event_key,'automatic:'||h.id::text) AND p.user_id=h.recipient_id AND p.state='failed') THEN 'failed_or_partial' ELSE 'processed' END AS push_status
 FROM legalflow.connect_automatic_history h LEFT JOIN legalflow.users u ON u.id=h.recipient_id LEFT JOIN legalflow.users s ON s.id=h.subject_id
 WHERE ($1='' OR h.event=$1) AND ($2='' OR h.status=$2) AND ($3='' OR concat_ws(' ',u.name,s.name,h.title,h.body) ILIKE '%'||$3||'%')
 ORDER BY h.created_at DESC,h.id DESC LIMIT 51 OFFSET $4`,[v.event,v.status,v.q,v.offset]);
 res.json({items:rows.slice(0,50),hasMore:rows.length>50});
});
connectRouter.get("/admin/boards",async(req,res)=>{
 admin(req);
 res.json(await q(pool,`SELECT b.*, (SELECT count(*)::int FROM legalflow.connect_board_members m WHERE m.board_id=b.id) member_count FROM legalflow.connect_boards b ORDER BY b.created_at DESC LIMIT 500`));
});
connectRouter.get("/admin/users",async(req,res)=>{
 admin(req);
 const search=z.string().trim().max(120).default("").parse(req.query.q);
 res.json(await q(pool,`SELECT id,name,role FROM legalflow.users WHERE deleted_at IS NULL AND status='Active'
 AND role IN ('crew','customer','owner','manager','staff') AND ($1='' OR strpos(lower(name),lower($1))>0) ORDER BY name,id LIMIT 200`,[search]));
});
const boardInput=z.object({name:z.string().trim().min(1).max(100),kind:z.enum(["crew","customer"]),direction:z.enum(["one_way","two_way"])});
connectRouter.post("/admin/boards",writeLimit,async(req,res)=>{
 admin(req);const v=boardInput.parse(req.body);
 const result=await one(pool,"INSERT INTO legalflow.connect_boards(name,kind,direction,created_by) VALUES($1,$2,$3,$4) RETURNING *",[v.name,v.kind,v.direction,req.user.id]);
 res.status(201).json(result);
});
connectRouter.patch("/admin/boards/:id",writeLimit,async(req,res)=>{
 admin(req);const id=uuid.parse(req.params.id);
 const v=z.object({name:boardInput.shape.name,direction:boardInput.shape.direction,archived:z.boolean()}).parse(req.body);
 const result=await one(pool,"UPDATE legalflow.connect_boards SET name=$2,direction=$3,archived_at=CASE WHEN $4 THEN COALESCE(archived_at,now()) ELSE NULL END WHERE id=$1 RETURNING *",[id,v.name,v.direction,v.archived]);
 assert(result,404,"Board unavailable.");res.json(result);
});
connectRouter.get("/admin/boards/:id/members",async(req,res)=>{
 admin(req);res.json(await q(pool,`SELECT m.user_id AS id,m.member_type,u.name,u.role FROM legalflow.connect_board_members m JOIN legalflow.users u ON u.id=m.user_id WHERE m.board_id=$1 ORDER BY m.member_type,u.name`,[uuid.parse(req.params.id)]));
});
connectRouter.put("/admin/boards/:id/members",writeLimit,async(req,res)=>{
 admin(req);const id=uuid.parse(req.params.id);
 const v=z.object({staff:uniqueIds,participants:uniqueIds}).parse(req.body);
 assert(!v.staff.some(x=>v.participants.includes(x)),422,"A user cannot have both board roles.");
 await transaction(async db=>{
   const b=await one(db,"SELECT * FROM legalflow.connect_boards WHERE id=$1 FOR UPDATE",[id]);
   assert(b,404,"Board unavailable.");assert(!b.archived_at,409,"Board is archived.");
   for(const [type,ids] of [["staff",v.staff],["participant",v.participants]]){
     for(const id2 of ids){
       const u=await activeUser(db,id2);assert(u&&(type==="staff"?roles.includes(u.role):u.role===b.kind),422,"Choose active users matching the board audience.");
     }
   }
   await db.query("DELETE FROM legalflow.connect_board_members WHERE board_id=$1",[id]);
   for(const [type,ids] of [["staff",v.staff],["participant",v.participants]]){
     for(const id2 of ids)await db.query("INSERT INTO legalflow.connect_board_members(board_id,user_id,member_type) VALUES($1,$2,$3)",[id,id2,type]);
   }
   for(const subjectId of v.participants)await ensureThread(db,"board:"+JSON.stringify([id,subjectId]),"board",{boardId:id,subjectId});
 });res.json({ok:true});
});
// One row per manual broadcast, reconstructed from the existing per-recipient status messages.
connectRouter.get("/admin/announcements",async(req,res)=>{
 admin(req);
 const v=z.object({limit:z.coerce.number().int().min(1).max(100).default(25),offset:z.coerce.number().int().min(0).max(50000).default(0),q:z.string().trim().max(200).default("")}).parse(req.query);
 const rows=await q(pool,`SELECT min(m.id)::text AS id,m.body,min(m.sent_at) AS "sentAt",
   COALESCE(u.name,'Former team member') AS "senderName",
   count(DISTINCT t.subject_id)::int AS "recipientCount",
   count(*) FILTER (WHERE m.hidden_at IS NOT NULL)::int AS "hiddenCount"
   FROM legalflow.connect_messages m
   JOIN legalflow.connect_threads t ON t.id=m.thread_id AND t.kind='status'
   LEFT JOIN legalflow.users u ON u.id=m.actor_id
   WHERE m.actor_id IS NOT NULL AND m.author_role IN ('owner','manager')
     AND ($1='' OR strpos(lower(m.body),lower($1))>0)
   GROUP BY m.actor_id,m.client_id,m.body,u.name
   ORDER BY min(m.sent_at) DESC,min(m.id) DESC LIMIT $2 OFFSET $3`,[v.q,v.limit+1,v.offset]);
 res.json({items:rows.slice(0,v.limit),nextOffset:v.offset+Math.min(rows.length,v.limit),hasMore:rows.length>v.limit});
});
connectRouter.post("/admin/announcements",writeLimit,async(req,res)=>{
 admin(req);
 const v=z.object({clientId:uuid,body,allCrew:z.boolean().default(false),recipients:uniqueIds.default([])}).parse(req.body);
 assert(v.allCrew||v.recipients.length,422,"Choose recipients.");
 assert(!(v.allCrew&&v.recipients.length),422,"Choose all crew or selected crew, not both.");
 const count=await transaction(async db=>{
   const ids=v.allCrew?(await q(db,"SELECT id FROM legalflow.users WHERE deleted_at IS NULL AND status='Active' AND role='crew' ORDER BY id LIMIT 10001")).map(x=>x.id):v.recipients.sort();
   assert(ids.length<=10000,422,"Send smaller announcement batches.");
   let count=0;
   for(const id of ids)if(await statusMessage(db,id,v.clientId,v.body,req.user.id,req.user.role))count++;
   assert(count===ids.length,422,"Choose active crew members only.");
   return count;
 });res.status(201).json({recipientCount:count});
});
connectRouter.get("/unread",async(req,res)=>{
 const row=await one(pool,`SELECT count(*)::int AS count FROM legalflow.connect_messages m
 JOIN legalflow.connect_threads t ON t.id=m.thread_id
 LEFT JOIN legalflow.connect_boards b ON b.id=t.board_id
 LEFT JOIN legalflow.task_assignments a ON a.id=t.assignment_id
 LEFT JOIN legalflow.cases ac ON ac.id=a.case_id
 LEFT JOIN legalflow.connect_reads r ON r.thread_id=t.id AND r.user_id=$1
 WHERE m.hidden_at IS NULL AND m.actor_id IS DISTINCT FROM $1 AND m.id>COALESCE(r.through,0)
 AND (t.kind='status' OR m.actor_id IS NULL OR NOT legalflow.content_pair_blocked($1,m.actor_id))
 AND ((t.kind='status' AND t.subject_id=$1)
 OR (t.kind='board' AND ($2='owner' OR ($2 IN ('manager','staff') AND EXISTS(SELECT 1 FROM legalflow.connect_board_members bm WHERE bm.board_id=t.board_id AND bm.user_id=$1 AND bm.member_type='staff'))
 OR (t.subject_id=$1 AND b.kind=$2 AND EXISTS(SELECT 1 FROM legalflow.connect_board_members bm WHERE bm.board_id=t.board_id AND bm.user_id=$1 AND bm.member_type='participant'))))
 OR (t.kind='site' AND a.id IS NOT NULL AND ($2='owner' OR ($2='manager' AND coalesce(ac.manager_id,a.standalone_manager_id)=$1)))
 OR ($2='crew' AND t.kind IN ('site','walkie') AND (t.kind='site' OR $1 IN(t.peer_a,t.peer_b)) AND
 (((t.closed_at IS NOT NULL OR a.id IS NULL OR a.data->>'status' IN ('Completed','Cancelled')) AND EXISTS(SELECT 1 FROM legalflow.connect_closed_members cm WHERE cm.thread_id=t.id AND cm.user_id=$1))
 OR (t.closed_at IS NULL AND a.id IS NOT NULL AND COALESCE(a.data->>'status','') NOT IN ('Completed','Cancelled') AND EXISTS(SELECT 1 FROM legalflow.task_crew tc WHERE tc.assignment_id=t.assignment_id AND tc.user_id=$1)))))`,[req.user.id,req.user.role]);
 res.json(row||{count:0});
});
connectRouter.get("/threads",async(req,res)=>{
 const v=z.object({limit:z.coerce.number().int().min(1).max(100).default(50),offset:z.coerce.number().int().min(0).max(50000).default(0)}).parse(req.query);
 const items=await transaction(async db=>{
   if(req.user.role==="crew")await ensureThread(db,"status:"+req.user.id,"status",{subjectId:req.user.id});
   // Filter membership in SQL before paging. No customer may access internal chats.
   const rows=await q(db,`SELECT t.id,t.kind,t.assignment_id,t.closed_at,b.name AS board_name,b.direction,b.archived_at,
       a.data->>'status' AS status,a.data->>'title' AS assignment_title,
       CASE WHEN $2 IN ('owner','manager','staff') THEN subject.name ELSE NULL END AS participant_name,
       CASE WHEN t.kind='walkie' THEN peer.name ELSE NULL END AS peer_name,
       COALESCE((SELECT count(*)::int FROM legalflow.connect_messages m
        WHERE m.thread_id=t.id AND m.hidden_at IS NULL AND m.actor_id IS DISTINCT FROM $1
        AND m.id>COALESCE((SELECT r.through FROM legalflow.connect_reads r WHERE r.thread_id=t.id AND r.user_id=$1),0)
        AND (t.kind='status' OR m.actor_id IS NULL OR NOT legalflow.content_pair_blocked($1,m.actor_id))),0) AS unread,
       (SELECT m.body FROM legalflow.connect_messages m WHERE m.thread_id=t.id AND m.hidden_at IS NULL
        AND (t.kind='status' OR m.actor_id IS NULL OR m.actor_id=$1 OR NOT legalflow.content_pair_blocked($1,m.actor_id))
        ORDER BY m.id DESC LIMIT 1) AS preview
     FROM legalflow.connect_threads t
     LEFT JOIN legalflow.connect_boards b ON b.id=t.board_id
     LEFT JOIN legalflow.task_assignments a ON a.id=t.assignment_id
 LEFT JOIN legalflow.cases ac ON ac.id=a.case_id
     LEFT JOIN legalflow.users subject ON subject.id=t.subject_id
     LEFT JOIN legalflow.users peer ON peer.id=CASE WHEN t.peer_a=$1 THEN t.peer_b ELSE t.peer_a END
     WHERE (t.kind='status' AND t.subject_id=$1)
      OR (t.kind='board' AND (($2='owner') OR ($2 IN ('manager','staff') AND EXISTS(SELECT 1 FROM legalflow.connect_board_members m WHERE m.board_id=t.board_id AND m.user_id=$1 AND m.member_type='staff'))
       OR (t.subject_id=$1 AND b.kind=$2 AND EXISTS(SELECT 1 FROM legalflow.connect_board_members m WHERE m.board_id=t.board_id AND m.user_id=$1 AND m.member_type='participant'))))
      OR (t.kind='site' AND a.id IS NOT NULL AND ($2='owner' OR ($2='manager' AND coalesce(ac.manager_id,a.standalone_manager_id)=$1)))
 OR ($2='crew' AND t.kind IN ('site','walkie') AND (t.kind='site' OR $1 IN (t.peer_a,t.peer_b)) AND
       (((t.closed_at IS NOT NULL OR a.id IS NULL OR a.data->>'status' IN ('Completed','Cancelled')) AND EXISTS(SELECT 1 FROM legalflow.connect_closed_members m WHERE m.thread_id=t.id AND m.user_id=$1))
        OR (t.closed_at IS NULL AND a.id IS NOT NULL AND COALESCE(a.data->>'status','') NOT IN ('Completed','Cancelled') AND EXISTS(SELECT 1 FROM legalflow.task_crew tc WHERE tc.assignment_id=t.assignment_id AND tc.user_id=$1))))
     ORDER BY (t.kind='status') DESC, (SELECT max(m.id) FROM legalflow.connect_messages m WHERE m.thread_id=t.id) DESC NULLS LAST,t.created_at DESC,t.id LIMIT $3 OFFSET $4`,[req.user.id,req.user.role,v.limit,v.offset]);
   return rows;
 });res.json({items,nextOffset:v.offset+items.length,hasMore:items.length===v.limit});
});
// Site Groups: one card per accessible assignment, independently of the number of private threads.
const siteScope=`($2='owner' OR ($2='manager' AND coalesce(c.manager_id,a.standalone_manager_id)=$1)
 OR ($2='crew' AND (EXISTS(SELECT 1 FROM legalflow.task_crew tc WHERE tc.assignment_id=a.id AND tc.user_id=$1)
 OR EXISTS(SELECT 1 FROM legalflow.connect_closed_members cm WHERE cm.thread_id=t.id AND cm.user_id=$1))))`;
connectRouter.get("/site-groups",async(req,res)=>{
 const v=z.object({limit:z.coerce.number().int().min(1).max(100).default(50),offset:z.coerce.number().int().min(0).max(50000).default(0),q:z.string().trim().max(200).default("")}).parse(req.query);
 const rows=await q(pool,`SELECT a.id,a.data->>'title' AS title,a.data->>'status' AS status,
 a.data->>'date' AS date,coalesce(nullif(c.data->>'residentAddress',''),c.data->>'address',a.data->'location'->>'address') AS address,
 t.id AS "threadId",t.closed_at,
 (SELECT count(*)::int FROM legalflow.task_crew tc WHERE tc.assignment_id=a.id) AS "crewCount"
 FROM legalflow.task_assignments a LEFT JOIN legalflow.cases c ON c.id=a.case_id
 LEFT JOIN legalflow.connect_threads t ON t.thread_key='site:'||a.id
 WHERE ${siteScope} AND (t.id IS NOT NULL OR EXISTS(SELECT 1 FROM legalflow.task_crew tc WHERE tc.assignment_id=a.id))
 AND ($3='' OR strpos(lower(concat_ws(' ',a.data->>'title',c.data->>'residentAddress',c.data->>'address',a.data->'location'->>'address')) ,lower($3))>0)
 ORDER BY (COALESCE(a.data->>'status','') IN ('Completed','Cancelled') OR t.closed_at IS NOT NULL),a.data->>'date' DESC NULLS LAST,a.id
 LIMIT $4 OFFSET $5`,[req.user.id,req.user.role,v.q,v.limit+1,v.offset]);
 res.json({items:rows.slice(0,v.limit),hasMore:rows.length>v.limit,nextOffset:v.offset+Math.min(rows.length,v.limit)});
});
connectRouter.get("/assignments/:id/channels",async(req,res)=>{
 const id=uid.parse(req.params.id);
 const result=await transaction(async db=>{
   const a=await assignment(db,id);assert(a,404,"Assignment unavailable.");
   const office=req.user.role==="owner"||(req.user.role==="manager"&&a.manager_id===req.user.id);
   const site=await one(db,"SELECT * FROM legalflow.connect_threads WHERE thread_key=$1",["site:"+id]);
   const member=req.user.role==="crew"&&await assigned(db,id,req.user.id);
   const historical=req.user.role==="crew"&&site&&await one(db,"SELECT 1 FROM legalflow.connect_closed_members WHERE thread_id=$1 AND user_id=$2",[site.id,req.user.id]);
   assert(office||member||historical,404,"Assignment unavailable.");
   const group=site||(!closedStatus(a.status)&&(await one(db,"SELECT 1 FROM legalflow.task_crew WHERE assignment_id=$1 LIMIT 1",[id]))?await ensureThread(db,"site:"+id,"site",{assignmentId:id}):null);
   const shared=group&&(office||((group.closed_at||closedStatus(a.status))?historical:member))?{id:group.id,kind:"site",assignment_id:id,assignment_title:a.title,status:a.status,closed_at:group.closed_at}:null;
   // Office staff never receive crew-to-crew private thread IDs or previews.
   const walkies=req.user.role==="crew"?await q(db,`SELECT t.id,t.kind,t.assignment_id,$3::text AS assignment_title,$4::text AS status,t.closed_at,u.name AS peer_name
   FROM legalflow.connect_threads t JOIN legalflow.users u ON u.id=CASE WHEN t.peer_a=$1 THEN t.peer_b ELSE t.peer_a END
   WHERE t.assignment_id=$2 AND t.kind='walkie' AND $1 IN(t.peer_a,t.peer_b)
   AND ((t.closed_at IS NULL AND $4 NOT IN ('Completed','Cancelled') AND $5::boolean) OR EXISTS(SELECT 1 FROM legalflow.connect_closed_members cm WHERE cm.thread_id=t.id AND cm.user_id=$1))
   ORDER BY u.name,t.id`,[req.user.id,id,a.title,a.status,!!member]):[];
   return {id,title:a.title,status:a.status,closed:!!group?.closed_at||closedStatus(a.status),group:shared,walkies};
 });res.json(result);
});
connectRouter.get("/assignments/:id/peers",async(req,res)=>{
 assert(req.user.role==="crew",403,"Crew access required.");
 const id=uid.parse(req.params.id);
 const rows=await transaction(async db=>{
   const a=await assignment(db,id);
   assert(a&&!closedStatus(a.status)&&await assigned(db,id,req.user.id),404,"Active assignment unavailable.");
   return q(db,`SELECT u.id,u.name FROM legalflow.task_crew tc JOIN legalflow.users u ON u.id=tc.user_id
     WHERE tc.assignment_id=$1 AND u.id<>$2 AND u.role='crew' AND u.deleted_at IS NULL AND u.status='Active' AND NOT legalflow.content_pair_blocked($2,u.id) ORDER BY u.name`,[id,req.user.id]);
 });res.json(rows);
});
connectRouter.post("/assignments/:id/walkie",writeLimit,async(req,res)=>{
 assert(req.user.role==="crew",403,"Crew access required.");
 const id=uid.parse(req.params.id),peer=uid.parse(req.body.peerId);
 const t=await transaction(async db=>{
   const a=await assignment(db,id),u=await activeUser(db,peer);
   assert(peer!==req.user.id&&a&&!closedStatus(a.status)&&u?.role==="crew"&&await assigned(db,id,req.user.id)&&await assigned(db,id,peer),404,"Active assigned crew member unavailable.");
   await assertNotBlocked(db,req.user.id,peer);
   const [peerA,peerB]=[req.user.id,peer].sort();
   return ensureThread(db,walkieKey(id,peerA,peerB),"walkie",{assignmentId:id,peerA,peerB});
 });res.status(201).json({id:t.id});
});
connectRouter.get("/threads/:id/messages",async(req,res)=>{
 const v=z.object({before:seq.optional(),limit:z.coerce.number().int().min(1).max(100).default(50)}).parse(req.query);
 const result=await transaction(async db=>{
   const c=await getContext(db,req.user,req.params.id);
   const rows=await q(db,`SELECT m.id::text,m.actor_id,m.body,m.sent_at,u.name,m.author_role AS role,m.automatic_title,m.automatic_tone,m.automatic_event,
       (SELECT json_build_object('name',f.name,'mime',f.mime,'bytes',f.bytes) FROM legalflow.connect_message_attachments f WHERE f.message_id=m.id) AS attachment
     FROM legalflow.connect_messages m
     LEFT JOIN legalflow.users u ON u.id=m.actor_id WHERE m.thread_id=$1 AND m.hidden_at IS NULL
     AND ($2::bigint IS NULL OR (m.sent_at,m.id)<(SELECT prior.sent_at,prior.id FROM legalflow.connect_messages prior WHERE prior.id=$2 AND prior.thread_id=m.thread_id))
     AND ($5='status' OR m.actor_id IS NULL OR m.actor_id=$3 OR NOT legalflow.content_pair_blocked($3,m.actor_id))
     ORDER BY m.sent_at DESC,m.id DESC LIMIT $4`,[c.thread.id,v.before??null,req.user.id,v.limit+1,c.thread.kind]);
   const messages=rows.slice(0,v.limit).reverse().map(m=>({id:m.id,body:m.body,sentAt:m.sent_at,attachment:m.attachment,automaticTitle:m.automatic_title,automaticTone:m.automatic_tone,automaticEvent:m.automatic_event,...publishedIdentity({kind:c.thread.kind,actorId:m.actor_id,actorName:m.name,actorRole:m.role,viewerId:req.user.id}),
     ...(officeRole(req.user)&&c.thread.kind==="board"?{auditActorId:m.actor_id,auditActorName:m.name}:{})}));
   return {messages,canSend:c.send,hasOlder:rows.length>v.limit};
 });res.json(result);
});
connectRouter.post("/threads/:id/messages",writeLimit,async(req,res)=>{
 const v=z.object({clientId:uuid,body}).parse(req.body);
 const result=await transaction(async db=>send(db,await getContext(db,req.user,req.params.id),req.user,v.clientId,v.body));
 res.status(201).json(result);
});
connectRouter.post("/threads/:id/attachment",writeLimit,chatUpload.single("file"),async(req,res)=>{
 const v=z.object({clientId:uuid,body:z.string().trim().max(4000).default("")}).parse(req.body);
 const file=await inspectChatFile(req.file);
 const result=await transaction(async db=>send(db,await getContext(db,req.user,req.params.id),req.user,v.clientId,v.body||file.name,file,req.file.buffer));
 res.status(201).json(result);
});
connectRouter.get("/threads/:id/messages/:messageId/attachment",async(req,res)=>{
 const messageId=seq.parse(req.params.messageId);
 const file=await transaction(async db=>{
   const c=await getContext(db,req.user,req.params.id);
   return one(db,`SELECT f.* FROM legalflow.connect_message_attachments f JOIN legalflow.connect_messages m ON m.id=f.message_id
      WHERE m.id=$1 AND m.thread_id=$2 AND m.hidden_at IS NULL
      AND (m.actor_id IS NULL OR m.actor_id=$3 OR NOT legalflow.content_pair_blocked($3,m.actor_id))`,[messageId,c.thread.id,req.user.id]);
 });
 assert(file,404,"Attachment not found.");
 const stream=await dropbox.downloadFile(file.dropbox_path);
 res.setHeader("Content-Type",file.mime);
 res.setHeader("X-Content-Type-Options","nosniff");
 res.setHeader("Cache-Control","private, no-store");
 res.setHeader("Content-Disposition","attachment; filename*=UTF-8''"+encodeURIComponent(file.name));
 await pipeline(Readable.fromWeb(stream),res);
});
connectRouter.post("/threads/:id/read",async(req,res)=>{
 await transaction(async db=>{
   const c=await getContext(db,req.user,req.params.id);
   const id=seq.parse(req.body?.through);
   const row=await one(db,"SELECT max(m.id)::text AS through FROM legalflow.connect_messages m JOIN legalflow.connect_messages cursor ON cursor.thread_id=m.thread_id AND cursor.id=$2 WHERE m.thread_id=$1 AND (m.sent_at,m.id)<=(cursor.sent_at,cursor.id)",[c.thread.id,id]);
   assert(row?.through,404,"Message unavailable.");const through=row.through;
   await db.query(`INSERT INTO legalflow.connect_reads(thread_id,user_id,through) VALUES($1,$2,$3) ON CONFLICT(thread_id,user_id) DO UPDATE SET through=greatest(connect_reads.through,EXCLUDED.through)`,[c.thread.id,req.user.id,through]);
 });res.json({ok:true});
});
connectRouter.post("/threads/:id/reports",writeLimit,async(req,res)=>{
 const v=z.object({messageId:seq,reason:z.string().trim().min(1).max(1000)}).parse(req.body);
 await transaction(async db=>{
   const c=await getContext(db,req.user,req.params.id);
   const m=await one(db,`SELECT id FROM legalflow.connect_messages WHERE thread_id=$1 AND id=$2 AND hidden_at IS NULL
     AND actor_id IS DISTINCT FROM $3 AND (actor_id IS NULL OR NOT legalflow.content_pair_blocked($3,actor_id))`,[c.thread.id,v.messageId,req.user.id]);
   assert(m,404,"Message unavailable.");
   await db.query("INSERT INTO legalflow.connect_reports(message_id,reporter_id,reason) VALUES($1,$2,$3) ON CONFLICT(message_id,reporter_id) DO NOTHING",[m.id,req.user.id,v.reason]);
 });res.status(201).json({ok:true});
});
connectRouter.get("/admin/reports",async(req,res)=>{
 ownerOrModeration(req);res.json(await q(pool,`SELECT r.*,m.thread_id,m.body,m.actor_id FROM legalflow.connect_reports r JOIN legalflow.connect_messages m ON m.id=r.message_id WHERE r.reviewed_at IS NULL ORDER BY r.created_at LIMIT 200`));
});
connectRouter.post("/admin/reports/:id/resolve",writeLimit,async(req,res)=>{
 ownerOrModeration(req);const id=uuid.parse(req.params.id),resolution=z.enum(["dismissed","hidden"]).parse(req.body.resolution);
 await transaction(async db=>{
   const r=await one(db,"SELECT * FROM legalflow.connect_reports WHERE id=$1 FOR UPDATE",[id]);
   assert(r&&!r.reviewed_at,409,"Report unavailable or already reviewed.");
   if(resolution==="hidden")await db.query("UPDATE legalflow.connect_messages SET hidden_at=COALESCE(hidden_at,now()) WHERE id=$1",[r.message_id]);
   await db.query("UPDATE legalflow.connect_reports SET reviewed_by=$2,reviewed_at=now(),resolution=$3 WHERE id=$1",[id,req.user.id,resolution]);
 });res.json({ok:true});
});
