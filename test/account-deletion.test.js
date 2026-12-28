import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { hashPassword } from "../src/services/password.service.js";

test("account deletion: credential and manual requests, authorization, permanent cleanup, safe shared records", async () => {
  const db = await PGlite.create();
  const folder = new URL("../migrations/", import.meta.url);
  for (const f of (await readdir(folder))
    .filter((x) => x.endsWith(".sql"))
    .sort())
    await db.exec(await readFile(new URL(f, folder), "utf8"));
  const hash = await hashPassword("correct-password");
  for (const [id, role, status] of [
    ["owner", "owner", "Active"],
    ["owner2", "owner", "Active"],
    ["manager", "manager", "Active"],
    ["crew", "crew", "Active"],
    ["other", "crew", "Active"],
    ["pending", "crew", "Inactive"],
    ["customer", "customer", "Active"],
  ]) {
    if (role === "customer")
      await db.query(
        'INSERT INTO legalflow.clients(id,data) VALUES(\'client\', \'{"name":"Private Client","email":"customer@test.invalid","primaryUserId":"customer"}\')',
      );
    await db.query(
      "INSERT INTO legalflow.users(id,name,email,username,password_hash,role,status,client_id) VALUES($1,$1,$2,$1,$3,$4,$5,$6)",
      [
        id,
        id + "@test.invalid",
        hash,
        role,
        status,
        role === "customer" ? "client" : null,
      ],
    );
  }
  await db.exec(`INSERT INTO legalflow.crew_profiles(user_id,manager_id,data) VALUES('crew','manager','{"private":"test"}'),('other','manager','{}');
 INSERT INTO legalflow.user_avatars(user_id,content,mime,version) VALUES('crew','a','image/png','v'),('other','b','image/png','v');
 INSERT INTO legalflow.preferences(user_id,data) VALUES('crew','{"test":true}'),('other','{}');
 INSERT INTO legalflow.notifications(id,user_id,kind,text) VALUES('old','crew','info','private');
 INSERT INTO legalflow.clients(id,data) VALUES('work-client','{}');
 INSERT INTO legalflow.task_assignments(id,standalone_manager_id,standalone_client_id,data) VALUES('job','manager','work-client','{"status":"Completed","leadId":"crew"}');
 INSERT INTO legalflow.task_crew(assignment_id,user_id) VALUES('job','crew'),('job','other');
 INSERT INTO legalflow.task_time(id,user_id,assignment_id,started_at,ended_at,status) VALUES('time','crew','job',now()-interval '1 day',now()-interval '23 hours','Approved');
 INSERT INTO legalflow.shift_positions(shift_id,at,lat,lng) VALUES('time',now()-interval '1 day',1,2);
 INSERT INTO legalflow.field_drives(id,user_id,shift_id,assignment_id,started_at,ended_at) VALUES('11111111-1111-4111-8111-111111111111','crew','time','job',now()-interval '1 day',now()-interval '23 hours');
 INSERT INTO legalflow.field_positions(drive_id,at,lat,lng) VALUES('11111111-1111-4111-8111-111111111111',now()-interval '1 day',1,2);
 INSERT INTO legalflow.task_files(id,profile_id,name,mime,bytes,dropbox_path,upload_hash,uploaded_by,state) VALUES('profile-doc','crew','doc.pdf','application/pdf',1,'/test/profile-doc.pdf','hash','crew','ready');
 INSERT INTO legalflow.crew_onboarding(member,registration) VALUES('crew','Approved');
 INSERT INTO legalflow.content_user_blocks(blocker_id,blocked_id) VALUES('other','crew');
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
    SESSION_SECRET:
      "test-account-deletion-0123456789-abcdefghijklmnopqrstuvwxyz",
    APP_ENCRYPTION_KEY: "a".repeat(64),
    APP_ORIGIN: "http://localhost:8080",
    DROPBOX_REDIRECT_URI: "http://localhost:8080/callback",
    TWILIO_SMS_ENABLED: "false",
  });
  const { pool } = await import("../src/config/database.js"),
    { createApp } = await import("../src/app.js"),
    { issueMobileSession } =
      await import("../src/services/mobile-auth.service.js"),
    { findUser } = await import("../src/models/user.model.js");
  let server;
  try {
    const tokens = {};
    for (const id of [
      "owner",
      "owner2",
      "manager",
      "crew",
      "other",
      "customer",
    ])
      tokens[id] = (await issueMobileSession(await findUser(id))).token;
    await db.query(
      "INSERT INTO legalflow.push_devices(id,user_id,session_id,token,platform) SELECT 'dev','crew',id,'ExpoPushToken[example]','android' FROM legalflow.mobile_sessions WHERE user_id='crew'",
    );
    server = createApp().listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const call = async (user, path, method = "GET", body, expected = 200) => {
      const res = await fetch(
        "http://127.0.0.1:" + server.address().port + "/api" + path,
        {
          method,
          headers: {
            ...(user ? { Authorization: "Bearer " + tokens[user] } : {}),
            "Content-Type": "application/json",
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        },
      );
      const data = await res.json();
      assert.equal(res.status, expected, JSON.stringify(data));
      return data;
    };
    const publicPath = "/public/account-deletion",
      admin = "/account-deletion/admin",
      self = "/account-deletion/me";
    const base = { password: "correct-password", confirm: true };
    assert.equal((await call(null, publicPath + "/policy")).retention, "");
    const policy = {
      retention: "Disposable test policy: no production retention promise.",
    };
    await call("manager", admin + "/policy", "PUT", policy, 403);
    await call("owner", admin + "/policy", "PUT", policy);
    assert.equal(
      (await call(null, publicPath + "/policy")).retention,
      policy.retention,
    );
    await call(
      null,
      publicPath + "/request",
      "POST",
      { ...base, identity: "crew", password: "wrong" },
      400,
    );
    await call("crew", self, "POST", { ...base, password: "wrong" }, 400);
    await call("crew", admin, "GET", undefined, 403);
    await call("manager", admin, "GET", undefined, 403);
    const r = await call("crew", self, "POST", base, 202);
    const same = await call(
      null,
      publicPath + "/request",
      "POST",
      { ...base, identity: "crew" },
      202,
    );
    assert.equal(same.id, r.id);
    assert.equal((await call("crew", self)).request.id, r.id);
    await call(
      null,
      publicPath + "/help",
      "POST",
      { email: "pending@test.invalid", confirm: true },
      202,
    );
    await call(
      null,
      publicPath + "/help",
      "POST",
      { email: "missing@test.invalid", confirm: true },
      202,
    );
    const list = (await call("owner", admin)).requests;
    assert.equal(list.length, 2);
    const fallback = list.find((x) => x.user_id === "pending");
    assert.equal(fallback.verified_at, null);
    const complete = {
      action: "complete",
      confirmation: "DELETE",
      externalCleanup: true,
      cleanupNote:
        "Provider cleanup and contact confirmed in this disposable test.",
      retainedRecords: true,
      retentionNote: "Approved time record kept for payroll review.",
      retentionReviewOn: "2099-01-01",
    };
    await call("owner", admin + "/" + fallback.id, "POST", complete, 422);
    await call(
      "owner",
      admin + "/" + r.id,
      "POST",
      { ...complete, externalCleanup: false },
      422,
    );
    const inventory = await call(
      "owner",
      admin + "/" + r.id + "/profile-files",
    );
    assert.equal(inventory.files[0].id, "profile-doc");
    await call(
      "crew",
      admin + "/" + r.id + "/profile-files",
      "GET",
      undefined,
      403,
    );
    await call("owner", admin + "/" + r.id, "POST", complete, 409);
    await call("owner", admin + "/" + r.id, "POST", {
      ...complete,
      profileFileIds: ["profile-doc"],
    });
    assert.equal(
      (
        await db.query(
          "SELECT 1 FROM legalflow.task_files WHERE profile_id='crew'",
        )
      ).rows.length,
      0,
    );
    const row = (
      await db.query("SELECT * FROM legalflow.users WHERE id='crew'")
    ).rows[0];
    assert.equal(row.name, "Deleted account");
    assert.equal(row.status, "Inactive");
    assert.ok(row.account_erased_at);
    assert.notEqual(row.email, "crew@test.invalid");
    assert.notEqual(row.password_hash, hash);
    for (const [table, column] of [
      ["user_avatars", "user_id"],
      ["preferences", "user_id"],
      ["notifications", "user_id"],
      ["mobile_sessions", "user_id"],
      ["push_devices", "user_id"],
      ["crew_profiles", "user_id"],
      ["crew_onboarding", "member"],
    ])
      assert.equal(
        (
          await db.query(
            "SELECT 1 FROM legalflow." + table + " WHERE " + column + "='crew'",
          )
        ).rows.length,
        0,
        table,
      );
    assert.equal(
      (await db.query("SELECT 1 FROM legalflow.field_positions")).rows.length,
      0,
    );
    assert.equal(
      (await db.query("SELECT 1 FROM legalflow.shift_positions")).rows.length,
      0,
    );
    assert.equal(
      (
        await db.query(
          "SELECT 1 FROM legalflow.task_time WHERE id='time' AND status='Approved'",
        )
      ).rows.length,
      1,
    );
    assert.equal(
      (
        await db.query(
          "SELECT 1 FROM legalflow.task_crew WHERE assignment_id='job'",
        )
      ).rows.length,
      2,
    );
    assert.equal(
      (
        await db.query(
          "SELECT 1 FROM legalflow.user_avatars WHERE user_id='other'",
        )
      ).rows.length,
      1,
    );
    await call("crew", self, "GET", undefined, 401);
    await call(
      null,
      publicPath + "/request",
      "POST",
      { ...base, identity: "crew" },
      400,
    );
    await call("owner", admin + "/" + fallback.id, "POST", {
      ...complete,
      verificationNote: "Verified registered mailbox by direct contact.",
    });
    assert.ok(
      (
        await db.query(
          "SELECT account_erased_at FROM legalflow.users WHERE id='pending'",
        )
      ).rows[0].account_erased_at,
    );
    const customer = await call("customer", self, "POST", base, 202);
    await call("owner", admin + "/" + customer.id, "POST", {
      ...complete,
      retainedRecords: false,
    });
    assert.equal(
      (await db.query("SELECT data FROM legalflow.clients WHERE id='client'"))
        .rows[0].data.email,
      undefined,
    );
    const selfOwner = await call("owner", self, "POST", base, 202);
    await call("owner", admin + "/" + selfOwner.id, "POST", complete, 409);
    // A running assignment must not be left orphaned.
    await db.exec(
      "INSERT INTO legalflow.task_assignments(id,standalone_manager_id,standalone_client_id,data) VALUES('open','manager','work-client','{\"status\":\"Scheduled\",\"leadId\":\"other\"}'); INSERT INTO legalflow.task_crew(assignment_id,user_id) VALUES('open','other')",
    );
    const other = await call("other", self, "POST", base, 202);
    await call("owner", admin + "/" + other.id, "POST", complete, 409);
    assert.equal(
      (
        await db.query(
          "SELECT account_erased_at FROM legalflow.users WHERE id='other'",
        )
      ).rows[0].account_erased_at,
      null,
    );
  } finally {
    if (server) await new Promise((r) => server.close(r));
    await pool.end();
    await socket.stop();
    await db.close();
  }
});
