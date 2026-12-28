import test from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
test("Task Board: real roles, persistence, scoped assignments, clocks, corrections and reviews", async () => {
  const db = await PGlite.create(),
    socket = new PGLiteSocketServer({ db, host: "127.0.0.1", port: 0 });
  await socket.start();
  const port =
    socket.getServer?.()?.address()?.port ??
    socket.server?.address()?.port ??
    socket.port;
  Object.assign(process.env, {
    NODE_ENV: "test",
    DATABASE_URL: `postgresql://test:test@127.0.0.1:${port}/test`,
    DB_SSL_MODE: "disable",
    DB_POOL_MAX: "1",
    SESSION_SECRET: "test-taskboard-session-secret-abcdefghijklmnopqrstuvwxyz",
    APP_ENCRYPTION_KEY: "a".repeat(64),
    APP_ORIGIN: "http://localhost:8080",
    DROPBOX_APP_KEY: "test",
    DROPBOX_APP_SECRET: "test",
    DROPBOX_REFRESH_TOKEN: "local-test-refresh",
    DROPBOX_REDIRECT_URI: "http://localhost:8080/callback",
  });
  const { pool } = await import("../src/config/database.js"),
    { migrate } = await import("../scripts/migrate.js"),
    { createApp } = await import("../src/app.js"),
    { hashPassword } = await import("../src/services/password.service.js");
  let server;
  const realFetch = globalThis.fetch;
  try {
    await migrate();
    await migrate();
    const hash = await hashPassword("Test-password-12345");
    for (const [id, role] of [
      ["o", "owner"],
      ["m", "manager"],
      ["other", "manager"],
      ["s", "staff"],
    ])
      await pool.query(
        "INSERT INTO legalflow.users(id,name,email,username,password_hash,role,status) VALUES($1,$1,$2,$1,$3,$4,'Active')",
        [id, id + "@test.invalid", hash, role],
      );
    await pool.query(
      "INSERT INTO legalflow.clients(id,data) VALUES('client','{}')",
    );
    for (const [id, mgr] of [
      ["case", "m"],
      ["private", "other"],
    ])
      await pool.query(
        "INSERT INTO legalflow.cases(id,number,client_id,staff_id,manager_id,data) VALUES($1,$1,'client','s',$2,$3)",
        [
          id,
          mgr,
          {
            tenant: "Test Tenant",
            address: "123 Test Road",
            serviceDate: "2026-12-05",
            serviceTime: "10:00",
          },
        ],
      );
    server = createApp().listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${server.address().port}/api`;
    class Client {
      cookie = "";
      csrf = "";
      async call(path, method = "GET", body) {
        const r = await fetch(base + path, {
          method,
          headers: {
            Cookie: this.cookie,
            Origin: "http://localhost:8080",
            "X-CSRF-Token": this.csrf,
            ...(body ? { "Content-Type": "application/json" } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        });
        const cookie = r.headers.get("set-cookie");
        if (cookie) this.cookie = cookie.split(";")[0];
        const d = await r.json();
        if (d.csrfToken) this.csrf = d.csrfToken;
        return { status: r.status, d };
      }
      async login(name) {
        await this.call("/auth/session");
        assert.equal(
          (
            await this.call("/auth/login", "POST", {
              identity: name,
              password: "Test-password-12345",
            })
          ).status,
          200,
        );
        const terms=(await this.call("/moderation/terms")).d;
        assert.equal((await this.call("/moderation/terms","POST",{version:terms.version,accepted:true})).status,200);
      }
    }
    const owner = new Client(),
      manager = new Client(),
      other = new Client(),
      crew = new Client();
    await owner.login("o");
    await manager.login("m");
    await other.login("other");
    const create = await manager.call("/taskboard/crew", "POST", {
      name: "John",
      email: "john@test.invalid",
      phone: "123",
      username: "john",
      password: "Test-password-12345",
      managerId: "m",
      arrangement: "Individual",
      area: "Test",
    });
    assert.equal(create.status, 201, JSON.stringify(create));
    const uid = create.d.id;
    await crew.login("john");
    assert.equal((await crew.call("/cases")).status, 403);
    assert.equal((await crew.call("/workspace")).d.users.length, 1);
    assert.deepEqual((await crew.call("/taskboard/state")).d.jobs, []);
    const state = (await manager.call("/taskboard/state")).d;
    assert.equal(state.jobs.length, 1);
    let job = state.jobs[0];
    assert.equal(
      (
        await other.call("/taskboard/assignments/" + job.id, "PUT", {
          ...job,
          crew: [uid],
          leadId: uid,
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await manager.call("/taskboard/assignments/" + job.id, "PUT", {
          ...job,
          crew: [uid],
          leadId: uid,
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await manager.call("/taskboard/assignments/" + job.id, "PUT", {
          ...job,
          crew: [uid],
          leadId: uid,
        })
      ).status,
      409,
    );
    const taskPath="/taskboard/assignments/"+job.id;
    const duty=await manager.call(taskPath+"/duty","POST",{kind:"SET-1",expected:null,member:uid});
    assert.equal(duty.status,200,JSON.stringify(duty));
    assert.equal((await manager.call(taskPath+"/duty","POST",{kind:"SET-2",expected:null,member:uid})).status,422);
    assert.equal((await other.call(taskPath+"/duty","POST",{kind:"TRA",expected:null,member:uid})).status,403);
    const conv=taskPath+"/private/"+uid+"/messages";
    const sent=await crew.call(conv,"POST",{body:"Meet at the south entrance",clientId:crypto.randomUUID()});
    assert.equal(sent.status,200,JSON.stringify(sent));
    const inbox=await manager.call("/taskboard/inbox?q=south");
    assert.equal(inbox.status,200,JSON.stringify(inbox));assert.equal(inbox.d[0].unread,1);
    assert.equal((await manager.call("/taskboard/chat/unread")).d[job.id],1);
    assert.equal((await other.call(conv)).status,403);
    assert.equal((await manager.call(conv+"/read","POST",{through:sent.d.id})).status,200);
    assert.equal((await manager.call("/taskboard/chat/unread")).d[job.id],undefined);
    assert.equal((await crew.call(taskPath+"/messages")).d.messages.length,0);
    assert.equal((await crew.call("/taskboard/clock","POST",{action:"day-start"})).status,200);
    const drive=await crew.call("/taskboard/drive","POST",{destination:job.id});
    assert.equal(drive.status,200,JSON.stringify(drive));
    const coords=[{at:new Date().toISOString(),lat:33.5,lng:-84.1,accuracy:5}];
    assert.equal((await crew.call("/taskboard/drive/"+drive.d.id+"/points","POST",coords)).status,200);
    assert.equal((await other.call("/taskboard/drive/"+drive.d.id+"/points")).d.length,0);
    assert.equal((await manager.call("/taskboard/drive/"+drive.d.id+"/points")).d.length,1);
    assert.equal((await crew.call("/taskboard/clock","POST",{action:"day-finish"})).status,200);
    assert.equal((await crew.call("/taskboard/drive/"+drive.d.id+"/points","POST",coords)).status,409);
    const clockReport=await crew.call("/taskboard/field-clock/"+uid+"?"+new URLSearchParams({start:new Date(Date.now()-86400000).toISOString(),end:new Date(Date.now()+86400000).toISOString()}));
    assert.equal(clockReport.status,200,JSON.stringify(clockReport));
    await pool.query("DELETE FROM legalflow.field_drives WHERE id=$1",[drive.d.id]);
    await pool.query("DELETE FROM legalflow.task_time WHERE id=$1",[drive.d.shift_id]);
    assert.equal((await crew.call("/taskboard/state")).d.jobs.length, 1);
    assert.equal(
      (
        await crew.call("/taskboard/clock", "POST", {
          action: "case-start",
          assignmentId: job.id,
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await crew.call("/taskboard/clock", "POST", {
          action: "case-start",
          assignmentId: job.id,
        })
      ).status,
      409,
    );
    assert.equal(
      (await crew.call("/taskboard/clock", "POST", { action: "break" })).status,
      200,
    );
    let running = (await crew.call("/taskboard/state")).d.times;
    assert.equal(running.filter((t) => t.break_started_at).length, 2);
    assert.equal(
      (await crew.call("/taskboard/clock", "POST", { action: "resume" }))
        .status,
      200,
    );
    assert.equal(
      (await crew.call("/taskboard/clock", "POST", { action: "day-finish" }))
        .status,
      409,
    );
    assert.equal(
      (
        await crew.call("/taskboard/clock", "POST", {
          action: "day-finish",
          confirm: true,
        })
      ).status,
      200,
    );
    let times = (await crew.call("/taskboard/state")).d.times;
    const day = times.find((t) => !t.assignment_id),
      work = times.find((t) => t.assignment_id);
    assert(times.every((t) => t.ended_at && t.status === "Pending"));
    assert.equal(
      (await manager.call("/taskboard/time/" + day.id + "/review", "POST", {}))
        .status,
      409,
    );
    assert.equal(
      (await other.call("/taskboard/time/" + work.id + "/review", "POST", {}))
        .status,
      403,
    );
    assert.equal(
      (await manager.call("/taskboard/time/" + work.id + "/review", "POST", {}))
        .status,
      200,
    );
    assert.equal(
      (await manager.call("/taskboard/time/" + day.id + "/review", "POST", {}))
        .status,
      200,
    );
    assert.equal(
      (
        await crew.call("/taskboard/time/" + day.id, "PATCH", {
          start: day.started_at,
          end: day.ended_at,
          breaks: [],
          reason: "test correction",
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await manager.call("/taskboard/time/" + work.id, "PATCH", {
          start: work.started_at,
          end: work.ended_at,
          breaks: work.breaks,
          reason: "Office verified time",
        })
      ).status,
      200,
    );
    times = (await crew.call("/taskboard/state")).d.times;
    assert(times.every((t) => t.status === "Pending"));
    assert.equal(
      (await manager.call("/taskboard/audit/" + work.id)).d.length,
      2,
    );
    assert.equal(
      (
        await crew.call(
          "/taskboard/assignments/" + job.id + "/update",
          "POST",
          { text: "Work completed", submit: true },
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await other.call(
          "/taskboard/assignments/" + job.id + "/review",
          "POST",
          { accept: true, feedback: "" },
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await manager.call(
          "/taskboard/assignments/" + job.id + "/review",
          "POST",
          { accept: false, feedback: "" },
        )
      ).status,
      422,
    );
    assert.equal(
      (
        await manager.call(
          "/taskboard/assignments/" + job.id + "/review",
          "POST",
          { accept: false, feedback: "More photos needed" },
        )
      ).status,
      200,
    );
    assert.equal(
      (await crew.call("/taskboard/state")).d.jobs[0].reviewState,
      "Changes requested",
    );
    await crew.call("/taskboard/assignments/" + job.id + "/update", "POST", {
      text: "Updated evidence",
      submit: true,
    });
    assert.equal(
      (
        await manager.call(
          "/taskboard/assignments/" + job.id + "/review",
          "POST",
          { accept: true, feedback: "Accepted" },
        )
      ).status,
      200,
    );
    assert.equal(
      (await crew.call("/taskboard/state")).d.jobs[0].status,
      "Completed",
    );
    assert.equal(
      (
        await crew.call("/taskboard/clock", "POST", {
          action: "case-start",
          assignmentId: job.id,
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await crew.call("/taskboard/incidents", "POST", {
          crewId: uid,
          text: "Private report",
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await manager.call("/taskboard/incidents", "POST", {
          crewId: uid,
          text: "Private report",
        })
      ).status,
      200,
    );
    assert.equal((await crew.call("/taskboard/state")).d.incidents.length, 0);
    await pool.query(
      "UPDATE legalflow.cases SET data=data||'{\"serviceDate\":\"2026-12-07\"}' WHERE id='case'",
    );
    assert.equal(
      (await crew.call("/taskboard/state")).d.jobs[0].date,
      "2026-12-07",
    );
    const { issueMobileSession } =
        await import("../src/services/mobile-auth.service.js"),
      { findUser } = await import("../src/models/user.model.js");
    // Fake only the external Dropbox transport. The HTTP upload, PostgreSQL link and stream are real.
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("api.dropboxapi.com/oauth2/token"))
        return new Response(
          JSON.stringify({
            access_token: "local-test-access",
            expires_in: 3600,
          }),
          { headers: { "Content-Type": "application/json" } },
        );
      if (url.includes("content.dropboxapi.com/2/files/upload"))
        return new Response(JSON.stringify({ id: "fake-stored-file" }), {
          headers: { "Content-Type": "application/json" },
        });
      if (url.includes("api.dropboxapi.com/2/files/delete_v2"))
        return new Response("{}", {
          headers: { "Content-Type": "application/json" },
        });
      if (url.includes("content.dropboxapi.com/2/files/download"))
        return new Response("Local test evidence", {
          headers: { "Content-Type": "text/plain" },
        });
      return realFetch(input, init);
    };
    const upload = new FormData();
    upload.append("assignmentId", job.id);
    upload.append(
      "file",
      new Blob(["Local test evidence"], { type: "text/plain" }),
      "evidence.txt",
    );
    const uploaded = await fetch(base + "/taskboard/files", {
      method: "POST",
      headers: {
        Cookie: crew.cookie,
        Origin: "http://localhost:8080",
        "X-CSRF-Token": crew.csrf,
      },
      body: upload,
    });
    assert.equal(uploaded.status, 201, await uploaded.clone().text());
    const fileId = (await uploaded.json()).id;
    const document = (
      await pool.query(
        "SELECT case_id,approval,state FROM legalflow.documents WHERE id=$1",
        [fileId],
      )
    ).rows[0];
    assert.equal(document.case_id, "case");
    assert.equal(document.approval, "pending");
    assert.equal(document.state, "ready");
    const downloaded = await fetch(base + "/taskboard/files/" + fileId, {
      headers: { Cookie: crew.cookie },
    });
    assert.equal(await downloaded.text(), "Local test evidence");
    assert.equal((await other.call("/taskboard/files/" + fileId)).status, 403);
    const retry = await fetch(base + "/taskboard/files", {
      method: "POST",
      headers: {
        Cookie: crew.cookie,
        Origin: "http://localhost:8080",
        "X-CSRF-Token": crew.csrf,
      },
      body: upload,
    });
    assert.equal(retry.status, 200);
    assert.equal((await retry.json()).id, fileId);
    assert.equal(
      (await crew.call("/taskboard/files?assignmentId=" + job.id)).d.total,
      1,
    );
    assert.equal(
      (await owner.call("/documents/" + fileId, "DELETE")).status,
      200,
    );
    assert.equal((await crew.call("/taskboard/files/" + fileId)).status, 404);

    const native = await issueMobileSession(await findUser(uid));
    const r = await fetch(base + "/auth/session", {
      headers: { Authorization: "Bearer " + native.token },
    });
    assert.equal((await r.json()).user.role, "crew");
  } finally {
    globalThis.fetch = realFetch;
    await new Promise((r) => (server ? server.close(r) : r()));
    await pool.end();
    await socket.stop();
    await db.close();
  }
});
