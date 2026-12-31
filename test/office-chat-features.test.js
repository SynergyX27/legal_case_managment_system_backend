import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {PGlite} from "@electric-sql/pglite";

test("office message search and export respect conversation access",async()=>{
 const db=await PGlite.create();
 Object.assign(process.env,{NODE_ENV:"test",DATABASE_URL:"postgresql://test:test@localhost/test",DB_SSL_MODE:"disable",
 SESSION_SECRET:"test-only-0123456789-abcdefghijklmnopqrstuvwxyz",APP_ENCRYPTION_KEY:"a".repeat(64),
 APP_ORIGIN:"http://localhost:8080",DROPBOX_REDIRECT_URI:"http://localhost:8080/callback"});
 const {pool}=await import("../src/config/database.js");
 const {officeChatRoutes}=await import("../src/taskboard/office-chat.js");
 const query=pool.query,connect=pool.connect;
 pool.query=(...args)=>db.query(...args);
 pool.connect=async()=>({query:(...args)=>db.query(...args),release(){}});
 try{
  await db.exec(`CREATE SCHEMA legalflow;
  CREATE TABLE legalflow.users(id text PRIMARY KEY,name text,avatar_version text,role text,status text,deleted_at timestamptz);
  CREATE TABLE legalflow.crew_profiles(user_id text,manager_id text);
  CREATE TABLE legalflow.task_crew(user_id text,assignment_id text);
  CREATE TABLE legalflow.task_assignments(id text,case_id text,data jsonb,standalone_manager_id text);
  CREATE TABLE legalflow.cases(id text,manager_id text);
  CREATE TABLE legalflow.conversations(id text PRIMARY KEY,pair text UNIQUE);
  CREATE TABLE legalflow.conversation_members(conversation_id text,user_id text,last_read_id text,PRIMARY KEY(conversation_id,user_id));
  CREATE TABLE legalflow.task_messages(id bigint PRIMARY KEY);
  CREATE TABLE legalflow.messages(id text PRIMARY KEY,conversation_id text,user_id text,text text,at timestamptz DEFAULT now());
  INSERT INTO legalflow.users VALUES ('m','Manager',null,'manager','Active',null),('c','Crew',null,'crew','Active',null),('other','Other',null,'manager','Active',null);
  INSERT INTO legalflow.crew_profiles VALUES ('c','m');
  INSERT INTO legalflow.conversations VALUES ('00000000-0000-4000-8000-000000000001','c:m');
  INSERT INTO legalflow.messages(id,conversation_id,user_id,text) VALUES
   ('00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000001','c','Inspection report'),
   ('00000000-0000-4000-8000-000000000003','00000000-0000-4000-8000-000000000001','m','Please review');`);
  await db.exec(await readFile(new URL("../migrations/045_office_chat_attachments.sql",import.meta.url),"utf8"));
  await db.exec(await readFile(new URL("../migrations/058_content_moderation.sql",import.meta.url),"utf8"));
  const handlers={};officeChatRoutes({get:(p,f)=>handlers["GET "+p]=f,post:(p,f)=>handlers["POST "+p]=f});
  async function call(route,user,id,query={}){
   let result;const res={set(){return this},json(v){result=v}};
   await handlers[route]({user,params:{id,officeId:id},query},res);return result;
  }
  const manager={id:"m",role:"manager"},crew={id:"c",role:"crew"};
  assert.equal((await call("GET /office-crew/:id/messages",manager,"c",{q:"inspection"})).messages.length,1);
  assert.equal((await call("GET /office-inbox/:officeId/messages",crew,"m",{export:"1"})).messages.length,2);
  // A manager can start an independent conversation without reading another manager's messages.
  await assert.rejects(call("GET /office-inbox/:officeId/messages",crew,"other"));
  assert.equal((await call("GET /office-crew/:id/messages",{id:"other",role:"manager"},"c")).messages.length,0);
  await assert.rejects(call("GET /office-inbox/:officeId/messages",crew,"other"));
  await db.query("INSERT INTO legalflow.messages(id,conversation_id,user_id,text) SELECT '00000000-0000-4000-8000-000000000004',id,'other','New office message' FROM legalflow.conversations WHERE pair='c:other'");
  const list=await call("GET /office-inbox",crew);
  assert(list.some(p=>p.id==="other"&&p.preview==="New office message"&&p.conversationId));
  assert.equal((await call("GET /office-inbox/:officeId/messages",crew,"other")).messages.length,1);
  assert.equal((await call("GET /office-crew/:id/messages",manager,"c")).messages.length,2);
  await assert.rejects(call("GET /office-crew/:id/messages",{id:"other",role:"manager",role_profile:"manager",status:"Active",permissions:{"chat.use":false}},"c"));
  assert(handlers["POST /office-crew/:id/attachment"]);
  assert(handlers["POST /office-inbox/:id/attachment"]);
 }finally{pool.query=query;pool.connect=connect;await pool.end();await db.close();}
});
