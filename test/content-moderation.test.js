import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";

test("content safety: consent, message reporting, private blocks, delegated review and persistent removal", async () => {
  const db = await PGlite.create();
  const folder = new URL("../migrations/", import.meta.url);
  for (const f of (await readdir(folder))
    .filter((x) => x.endsWith(".sql"))
    .sort())
    await db.exec(await readFile(new URL(f, folder), "utf8"));
  await db.exec(`
 INSERT INTO legalflow.users(id,name,email,username,password_hash,role,status,permissions) VALUES
 ('o','Owner','o@test.invalid','o','test','owner','Active','{}'),
 ('m','Manager','m@test.invalid','m','test','manager','Active','{"cases.edit":true}'),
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
 INSERT INTO legalflow.task_crew(assignment_id,user_id) VALUES('job','c');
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
    assert.equal(
      (await expect(call("c", "/moderation/terms"), 200)).accepted,
      false,
    );
    const cm = "/taskboard/office-inbox/m",
      mc = "/taskboard/office-crew/c";
    const property = "/taskboard/assignments/job/private/c/messages";
    await expect(
      call("c", cm + "/messages", "POST", {
        body: "before consent",
        clientId: randomUUID(),
      }),
      428,
    );
    await expect(call("c", "/taskboard/files", "POST", new FormData()), 428);
    await expect(call("c", cm + "/messages"), 200);
    await expect(
      call("c", "/moderation/terms", "POST", {
        version: terms.version,
        accepted: false,
      }),
      422,
    );
    await expect(
      call("c", "/moderation/terms", "POST", {
        version: "obsolete",
        accepted: true,
      }),
      409,
    );
    for (const u of ["o", "m", "c", "d", "review", "other", "s", "t"]) {
      assert.equal(
        (
          await expect(
            call(u, "/moderation/terms", "POST", {
              version: terms.version,
              accepted: true,
            }),
            200,
          )
        ).accepted,
        true,
      );
    }
    // Reacceptance is idempotent.
    const at = (await expect(call("c", "/moderation/terms"), 200)).acceptedAt;
    assert.equal(
      (
        await expect(
          call("c", "/moderation/terms", "POST", {
            version: terms.version,
            accepted: true,
          }),
          200,
        )
      ).acceptedAt,
      at,
    );
    const mid = randomUUID();
    await expect(
      call("m", mc + "/messages", "POST", {
        body: "Reportable office message",
        clientId: mid,
      }),
      200,
    );
    const inbox = await expect(call("c", "/taskboard/inbox"), 200);
    assert.equal(inbox.items.find((x) => x.assignment === "job").peerId, "m");
    const pm = await expect(
      call("m", property, "POST", {
        body: "Reportable property message",
        clientId: randomUUID(),
      }),
      200,
    );
    await pool.query(
      "INSERT INTO legalflow.office_message_attachments(message_id,name,mime,bytes,sha256,dropbox_path) VALUES($1,'evidence.txt','text/plain',32,'hash','/fake')",
      [mid],
    );
    await pool.query(
      "INSERT INTO legalflow.task_message_attachments(message_id,name,mime,bytes,sha256,dropbox_path) VALUES($1,'evidence.txt','text/plain',32,'hash','/fake-property')",
      [pm.id],
    );
    const reportBody = {
      kind: "message",
      targetId: mid,
      reason: "harassment",
      details: "Please review",
    };
    await expect(call("d", "/moderation/reports", "POST", reportBody), 404);
    // A foreign property thread cannot be reported by guessing its message ID.
    await expect(
      call("d", "/moderation/reports", "POST", {
        kind: "property_message",
        targetId: pm.id,
        reason: "spam",
      }),
      403,
    );
    await expect(call("m", "/moderation/reports", "POST", reportBody), 422);
    const r = await expect(
      call("c", "/moderation/reports", "POST", reportBody),
      201,
    );
    assert.equal(
      (await expect(call("c", "/moderation/reports", "POST", reportBody), 201))
        .id,
      r.id,
    );
    const pr = await expect(
      call("c", "/moderation/reports", "POST", {
        kind: "property_message",
        targetId: pm.id,
        reason: "spam",
      }),
      201,
    );
    const ur = await expect(
      call("c", "/moderation/reports", "POST", {
        kind: "user",
        targetId: "m",
        reason: "other",
        details: "Unacceptable behavior",
      }),
      201,
    );
    await expect(call("c", "/moderation/reports"), 403);
    await expect(call("other", "/moderation/reports"), 403);
    const queue = await expect(call("review", "/moderation/reports"), 200);
    assert.equal(queue.items.length, 3);
    assert.equal(
      queue.items.find((x) => x.id === r.id).evidence.body,
      "Reportable office message",
    );
    assert.equal(
      queue.items.find((x) => x.id === r.id).evidence.attachment.name,
      "evidence.txt",
    );
    assert.equal(
      (await expect(call("c", "/moderation/reports/mine"), 200)).length,
      3,
    );
    assert.equal(
      (await expect(call("m", "/moderation/reports/mine"), 200)).length,
      0,
    );
    await expect(call("c", "/moderation/blocks", "POST", { userId: "d" }), 403);
    await expect(call("c", "/moderation/blocks", "POST", { userId: "c" }), 422);
    await expect(call("c", "/moderation/blocks", "POST", { userId: "m" }), 201);
    assert.deepEqual(
      (await expect(call("c", "/moderation/blocks"), 200)).map((x) => x.id),
      ["m"],
    );
    assert.deepEqual(await expect(call("m", "/moderation/blocks"), 200), []);
    await expect(
      call("c", cm + "/messages", "POST", {
        body: "blocked",
        clientId: randomUUID(),
      }),
      403,
    );
    await expect(
      call("m", mc + "/messages", "POST", {
        body: "blocked",
        clientId: randomUUID(),
      }),
      403,
    );
    await expect(
      call("m", property, "POST", { body: "blocked", clientId: randomUUID() }),
      403,
    );
    await expect(
      call("c", property, "POST", { body: "blocked", clientId: randomUUID() }),
      403,
    );
    const attachment = () => {
      const f = new FormData();
      f.append("file", new Blob(["test"], { type: "text/plain" }), "test.txt");
      f.append("body", "test");
      f.append("clientId", randomUUID());
      return f;
    };
    await expect(call("m", mc + "/attachment", "POST", attachment()), 403);
    await expect(
      call("m", property + "/attachment", "POST", attachment()),
      403,
    );
    assert.equal(
      (await expect(call("c", cm + "/messages?export=1"), 200)).messages.length,
      0,
    );
    assert.equal((await expect(call("c", property), 200)).messages.length, 0);
    assert.equal(
      (await expect(call("c", "/taskboard/office-unread"), 200)).count,
      0,
    );
    assert.equal(
      (await expect(call("c", "/taskboard/chat/unread"), 200)).job || 0,
      0,
    );
    await expect(call("c", cm + "/messages/" + mid + "/attachment"), 404);
    await expect(call("c", property + "/" + pm.id + "/attachment"), 404);
    // Unblocking an account does not remove a block created by the other account.
    await expect(call("m", "/moderation/blocks", "POST", { userId: "c" }), 201);
    await expect(call("c", "/moderation/blocks/m", "DELETE"), 200);
    await expect(
      call("c", cm + "/messages", "POST", {
        body: "blocked",
        clientId: randomUUID(),
      }),
      403,
    );
    await expect(call("m", "/moderation/blocks/c", "DELETE"), 200);
    await expect(
      call("c", cm + "/messages", "POST", {
        body: "allowed again",
        clientId: randomUUID(),
      }),
      200,
    );
    assert(
      (await expect(call("c", cm + "/messages"), 200)).messages.some(
        (x) => x.id === mid,
      ),
    );
    await expect(
      call("other", "/moderation/reports/" + r.id, "PATCH", {
        status: "resolved",
        action: "hide_message",
        note: "Not permitted",
      }),
      403,
    );
    await expect(
      call("review", "/moderation/reports/" + r.id, "PATCH", {
        status: "in_review",
        note: "Reviewing evidence",
      }),
      200,
    );
    await expect(
      call("o", "/moderation/reports/" + r.id, "PATCH", {
        status: "resolved",
        action: "hide_message",
        note: "Removed after review",
      }),
      200,
    );
    await expect(
      call("review", "/moderation/reports/" + pr.id, "PATCH", {
        status: "resolved",
        action: "hide_message",
        note: "Removed spam",
      }),
      200,
    );
    await expect(
      call("review", "/moderation/reports/" + ur.id, "PATCH", {
        status: "dismissed",
        note: "Reviewed user report",
      }),
      200,
    );
    await expect(
      call("o", "/moderation/reports/" + r.id, "PATCH", {
        status: "dismissed",
        note: "Cannot reopen",
      }),
      409,
    );
    assert(
      !(await expect(call("c", cm + "/messages"), 200)).messages.some(
        (x) => x.id === mid,
      ),
    );
    assert(
      !(await expect(call("m", mc + "/messages"), 200)).messages.some(
        (x) => x.id === mid,
      ),
    );
    await expect(call("c", cm + "/messages/" + mid + "/attachment"), 404);
    await expect(call("c", property + "/" + pm.id + "/attachment"), 404);
    const resolved = await expect(
      call("o", "/moderation/reports?status=resolved"),
      200,
    );
    assert.equal(resolved.items.find((x) => x.id === r.id).history.length, 3);
    assert.equal(
      resolved.items.find((x) => x.id === r.id).evidence.body,
      "Reportable office message",
    );
    // Generic direct conversation uses the same blocks, evidence and hidden history.
    const direct = await expect(
      call("s", "/conversations", "POST", { otherId: "t" }),
      200,
    );
    await expect(
      call("s", "/conversations/" + direct.id + "/messages", "POST", {
        text: "Direct report test",
      }),
      201,
    );
    const directId = (
      await pool.query(
        "SELECT id FROM legalflow.messages WHERE conversation_id=$1",
        [direct.id],
      )
    ).rows[0].id;
    const dr = await expect(
      call("t", "/moderation/reports", "POST", {
        kind: "message",
        targetId: directId,
        reason: "spam",
      }),
      201,
    );
    await expect(call("t", "/moderation/blocks", "POST", { userId: "s" }), 201);
    await expect(
      call("s", "/conversations/" + direct.id + "/messages", "POST", {
        text: "Blocked",
      }),
      403,
    );
    const ws = await expect(call("t", "/workspace"), 200);
    assert.equal(
      ws.conversations.find((x) => x.id === direct.id).messages.length,
      0,
    );
    await expect(call("t", "/moderation/blocks/s", "DELETE"), 200);
    await expect(
      call("o", "/moderation/reports/" + dr.id, "PATCH", {
        status: "resolved",
        action: "hide_message",
        note: "Remove direct spam",
      }),
      200,
    );
    assert.equal(
      (await expect(call("t", "/workspace"), 200)).conversations.find(
        (x) => x.id === direct.id,
      ).messages.length,
      0,
    );
    // A manager cannot use a jury-of-one report to review their own conduct.
    await pool.query(
      "UPDATE legalflow.users SET permissions=permissions||'{\"moderation.manage\":true}'::jsonb WHERE id='m'",
    );
    const mQueue = await expect(
      call("m", "/moderation/reports?status=all"),
      200,
    );
    assert(!mQueue.items.some((x) => x.reported_user_id === "m"));
  } finally {
    if (server) await new Promise((r) => server.close(r));
    await pool.end();
    await socket.stop();
    await db.close();
  }
});
