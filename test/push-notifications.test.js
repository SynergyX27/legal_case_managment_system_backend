import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {PGlite} from "@electric-sql/pglite";
import {registration,registerDevice,unregisterDevice,enqueuePush} from "../src/services/push.service.js";

test("push devices are session scoped and events deduplicate",async()=>{
 const db=new PGlite();
 try{
  await db.exec(`CREATE SCHEMA legalflow;
   CREATE TABLE legalflow.users(id text PRIMARY KEY,status text,deleted_at timestamptz);
   CREATE TABLE legalflow.mobile_sessions(id text PRIMARY KEY);
   INSERT INTO legalflow.users VALUES ('crew','Active',NULL),('inactive','Inactive',NULL);
   INSERT INTO legalflow.mobile_sessions VALUES ('session'),('session2');`);
  await db.exec(await readFile(new URL("../migrations/049_push_notifications.sql",import.meta.url),"utf8"));
  const token="ExponentPushToken[example_123]";
  assert.equal(registration.safeParse({token,platform:"android"}).success,true);
  assert.equal(registration.safeParse({token:"invalid",platform:"android"}).success,false);
  await registerDevice(db,"crew","session",{token,platform:"android"});
  await registerDevice(db,"crew","session2",{token,platform:"android"});
  const payload={title:"New message",body:"New message",data:{type:"office"},channelId:"messages"};
  await enqueuePush(db,["crew","crew","inactive"],"message:1",payload);
  await enqueuePush(db,["crew"],"message:1",payload);
  assert.equal((await db.query("SELECT count(*)::int n FROM legalflow.push_outbox")).rows[0].n,1);
  await unregisterDevice(db,"crew",token);
  await enqueuePush(db,["crew"],"message:2",payload);
  assert.equal((await db.query("SELECT count(*)::int n FROM legalflow.push_outbox")).rows[0].n,1);
  await db.query("DELETE FROM legalflow.mobile_sessions WHERE id='session2'");
  assert.equal((await db.query("SELECT count(*)::int n FROM legalflow.push_devices")).rows[0].n,0);
  assert.equal((await db.query("SELECT count(*)::int n FROM legalflow.push_outbox")).rows[0].n,0);
 }finally{await db.close();}
});
