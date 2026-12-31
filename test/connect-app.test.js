import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";

test("Connect via real app: route mounting, authorized board creation, private sender identity, assignment history", async () => {
  const db = await PGlite.create();
  const folder = new URL("../migrations/", import.meta.url);
  for (const f of (await readdir(folder))
    .filter((x) => x.endsWith(".sql"))
    .sort())
    await db.exec(await readFile(new URL(f, folder), "utf8"));
  await db.exec(`
 INSERT INTO legalflow.users(id,name,email,username,password_hash,role,status,permissions) VALUES
 ('o','Owner','o@test.invalid','o','test','owner','Active','{}'),
 ('m','Manager','m@test.invalid','m','test','manager','Active','{"cases.edit":true,"connect.manage":true}'),
 ('review','Reviewer','review@test.invalid','review','test','manager','Active','{"moderation.manage":true}'),
 ('other','Other','other@test.invalid','other','test','manager','Active','{}'),
 ('c','Crew','c@test.invalid','c','test','crew','Active','{}'),
 ('d','Other Crew','d@test.invalid','d','test','crew','Active','{}'),
 ('s','Staff','s@test.invalid','s','test','staff','Active','{"chat.use":true}'),
 ('t','Team','t@test.invalid','t','test','staff','Active','{"chat.use":true}');
 INSERT INTO legalflow.crew_profiles(user_id,manager_id) VALUES('c','m'),('d','other');
 INSERT INTO legalflow.clients(id,data) VALUES('client','{"name":"Test client"}');
 INSERT INTO legalflow.cases(id,number,client_id,staff_id,manager_id,data) VALUES('case','A-1','client','s','m','{}');
 INSERT INTO legalflow.task_assignments(id,case_id,data) VALUES('job','case','{"title":"Service","status":"Scheduled","leadId":"c"}');
 INSERT INTO legalflow.task_crew(assignment_id,user_id) VALUES('job','c'),('job','d');
 `);
  const socket = new PGLiteSocketServer({ db, host: "127.0.0.1", port: 0 });
  await socket.start();
  Object.assign(process.env, {
    NODE_ENV: "test",
    DATABASE_URL:
      "postgresql://test:test@127.0.0.1:" +
      socket.getServerConn().split(":").at(-1) +
      "/test",
    DB_SSL_MODE: "disable",
    DB_POOL_MAX: "1",
    SESSION_SECRET: "test-content-safety-0123456789-abcdefghijklmnopqrstuvwxyz",
    APP_ENCRYPTION_KEY: "a".repeat(64),
    APP_ORIGIN: "http://localhost:8080",
    DROPBOX_REDIRECT_URI: "http://localhost:8080/callback",
    TWILIO_SMS_ENABLED: "false",
  });
  const { pool } = await import("../src/config/database.js");
  const { createApp } = await import("../src/app.js");
  const { issueMobileSession } =
    await import("../src/services/mobile-auth.service.js");
  const { findUser } = await import("../src/models/user.model.js");
  let server;
  try {
    const tokens = {};
    for (const u of ["o", "m", "review", "other", "c", "d", "s", "t"])
      tokens[u] = (await issueMobileSession(await findUser(u))).token;
    server = createApp().listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const call = async (u, path, method = "GET", body) => {
      const form = body instanceof FormData;
      const response = await fetch(
        `http://127.0.0.1:${server.address().port}/api${path}`,
        {
          method,
          headers: {
            ...(u ? { Authorization: "Bearer " + tokens[u] } : {}),
            ...(!form ? { "Content-Type": "application/json" } : {}),
          },
          body:
            body === undefined ? undefined : form ? body : JSON.stringify(body),
        },
      );
      return {
        status: response.status,
        data: await response.json().catch(() => null),
      };
    };
    const expect = async (p, status) => {
      const r = await p;
      assert.equal(r.status, status, JSON.stringify(r.data));
      return r.data;
    };
    const terms = await expect(call(null, "/terms-of-use"), 200);
    for(const u of ["o","m","c","d"])await expect(call(u,"/moderation/terms","POST",{version:terms.version,accepted:true}),200);
    assert((await expect(call("o","/connect/admin/users"),200)).some(u=>u.id==="c"));
    await expect(call("c","/connect/admin/users"),403);
    await expect(call("other","/connect/admin/boards"),403);
    const board=await expect(call("m","/connect/admin/boards","POST",{name:"COX - GA",kind:"crew",direction:"two_way"}),201);
    await expect(call("m","/connect/admin/boards/"+board.id+"/members","PUT",{staff:["m"],participants:["c","d"]}),200);
    const mine=await expect(call("c","/connect/threads"),200), other=await expect(call("d","/connect/threads"),200);
    const chat=mine.items.find(x=>x.kind==="board"), site=mine.items.find(x=>x.kind==="site");
    assert(chat&&site&&mine.items.some(x=>x.kind==="status"));
    assert(!other.items.some(x=>x.id===chat.id));
    const msg="/connect/threads/"+chat.id+"/messages";
    await expect(call("m",msg,"POST",{clientId:randomUUID(),body:"Private management test"}),201);
    assert.equal((await expect(call("c",msg),200)).messages[0].authorName,"Compliance");
    await expect(call("d",msg),404);
    const peers=await expect(call("c","/connect/assignments/job/peers"),200);
    assert(peers.some(x=>x.id==="d"));
    const wt=await expect(call("c","/connect/assignments/job/walkie","POST",{peerId:"d"}),201);
    const privateMsg="/connect/threads/"+wt.id+"/messages";
    await expect(call("c",privateMsg,"POST",{clientId:randomUUID(),body:"Private site message"}),201);
    await pool.query("UPDATE legalflow.task_assignments SET data=jsonb_set(data,'{status}',to_jsonb($1::text)) WHERE id='job'",["Completed"]);
    assert.equal((await expect(call("d",privateMsg),200)).canSend,false);
    await expect(call("d",privateMsg,"POST",{clientId:randomUUID(),body:"Not allowed"}),403);
  } finally {
    if (server) await new Promise((r) => server.close(r));
    await pool.end();
    await socket.stop();
    await db.close();
  }
});
