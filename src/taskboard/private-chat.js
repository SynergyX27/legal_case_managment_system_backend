import {z} from "zod";
import {pool,transaction} from "../config/database.js";
import {assert} from "../utils/errors.js";
const joins=`FROM legalflow.task_crew tc JOIN legalflow.task_assignments a ON a.id=tc.assignment_id LEFT JOIN legalflow.cases c ON c.id=a.case_id JOIN legalflow.users u ON u.id=tc.user_id`;
const scope=`($2='owner' OR ($2='manager' AND coalesce(c.manager_id,a.standalone_manager_id)=$1) OR tc.user_id=$1 OR
 (a.data->>'leadId'=$1 AND a.data->'chatGrants'->($1::text) ? tc.user_id AND EXISTS(SELECT 1 FROM legalflow.task_crew lc WHERE lc.assignment_id=a.id AND lc.user_id=$1)))`;
const reads=`LEFT JOIN legalflow.field_reads r ON r.assignment_id=a.id AND r.member_id=tc.user_id AND r.reader=$1`;
async function allowed(db,req){const result=await db.query(`SELECT a.id ${joins} WHERE ${scope} AND a.id=$3 AND tc.user_id=$4 FOR SHARE OF a,tc`,[req.user.id,req.user.role,req.params.id,req.params.member]);assert(result.rowCount,403,"Conversation access unavailable.");}
export function privateChat(router,assignment,signal){
 router.get("/inbox",async(req,res)=>{
  const q=z.string().trim().max(200).parse(req.query.q??"").toLowerCase(), filter=z.string().max(200).optional().parse(req.query.assignment);
  const limit=z.coerce.number().int().min(1).max(100).default(50).parse(req.query.limit),offset=z.coerce.number().int().min(0).max(100000).default(0).parse(req.query.offset);
  const {rows}=await pool.query(`SELECT a.id AS assignment,tc.user_id AS member,u.name,u.avatar_version AS "avatarVersion",a.data->>'title' AS title,coalesce(nullif(c.data->>'residentAddress',''),c.data->>'address',a.data->'location'->>'address') AS address,
   count(m.id) FILTER(WHERE m.user_id<>$1 AND m.id>coalesce(r.through,0))::int AS unread,max(m.sent_at) AS "lastAt",
   (array_agg(m.body ORDER BY m.id DESC) FILTER(WHERE m.id IS NOT NULL))[1] AS preview ${joins} ${reads}
   LEFT JOIN legalflow.task_messages m ON m.assignment_id=a.id AND m.member_id=tc.user_id
   WHERE ${scope} AND ($4::text IS NULL OR a.id=$4) GROUP BY a.id,tc.user_id,u.name,u.avatar_version,c.id
   HAVING $3='' OR strpos(lower(concat_ws(' ',u.name,a.data->>'title',c.number,c.data->>'residentAddress',c.data->>'address',a.data->'location'->>'address')),$3)>0 OR bool_or(strpos(lower(m.body),$3)>0)
   ORDER BY max(m.id) DESC NULLS LAST,a.id,tc.user_id LIMIT $5 OFFSET $6`,[req.user.id,req.user.role,q,filter??null,limit+1,offset]);
  const items=rows.slice(0,limit);res.json({items,hasMore:rows.length>limit,nextOffset:offset+items.length});
 });
 router.get("/chat/unread",async(req,res)=>{
  const {rows}=await pool.query(`SELECT a.id,count(m.id)::int AS count ${joins} ${reads}
    JOIN legalflow.task_messages m ON m.assignment_id=a.id AND m.member_id=tc.user_id WHERE ${scope} AND m.user_id<>$1 AND m.id>coalesce(r.through,0) GROUP BY a.id`,[req.user.id,req.user.role]);
  res.json(Object.fromEntries(rows.map(row=>[row.id,row.count])));
 });
 // Explicitly mark all accessible property conversations read.
 router.post("/chat/read-all",async(req,res)=>{
  await transaction(async db=>{
   await db.query(`INSERT INTO legalflow.field_reads(assignment_id,member_id,reader,through)
    SELECT a.id,tc.user_id,$1,max(m.id) ${joins} JOIN legalflow.task_messages m ON m.assignment_id=a.id AND m.member_id=tc.user_id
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
  const rows=await transaction(async db=>{await allowed(db,req);return (await db.query(`SELECT m.id::text,m.user_id AS "authorId",u.name AS "authorName",u.avatar_version AS "avatarVersion",m.sent_at AS "sentAt",body FROM legalflow.task_messages m JOIN legalflow.users u ON u.id=m.user_id WHERE assignment_id=$1 AND member_id=$2 AND ($3::bigint IS NULL OR m.id<$3) ORDER BY m.id DESC LIMIT 51`,[req.params.id,req.params.member,before??null])).rows;});
  res.json({messages:rows.slice(0,50).reverse(),hasOlder:rows.length>50});
 });
 router.post(path,async(req,res)=>{
  const {clientId,body}=z.object({clientId:z.string().uuid(),body:z.string().trim().min(1).max(4000)}).parse(req.body);
  const result=await transaction(async db=>{const a=await assignment(db,req.user,req.params.id);await allowed(db,req);
   const r=await db.query(`INSERT INTO legalflow.task_messages(assignment_id,member_id,user_id,client_id,body) VALUES($1,$2,$3,$4,$5) ON CONFLICT(assignment_id,user_id,client_id) DO UPDATE SET client_id=excluded.client_id WHERE task_messages.member_id=excluded.member_id AND task_messages.body=excluded.body RETURNING id::text,user_id AS "authorId",body,sent_at AS "sentAt"`,[a.id,req.params.member,req.user.id,clientId,body]);assert(r.rowCount,409,"Duplicate message identifier.");return {a,msg:r.rows[0]};});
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
