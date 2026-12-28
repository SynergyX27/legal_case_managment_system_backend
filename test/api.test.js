import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
// A disposable PostgreSQL engine: never uses the deployment database or seeds runtime data.
test("HTTP API, PostgreSQL persistence and access isolation", async (t) => {
  const db = await PGlite.create();
  const socket = new PGLiteSocketServer({ db, host: "127.0.0.1", port: 0 });
  await socket.start();
  const address = socket.getServerConn ? socket.getServerConn() : null;
  // The server exposes its listening address through getAddress on recent releases.
  const port =
    socket.getServer?.()?.address()?.port ??
    socket.server?.address()?.port ??
    socket.port;
  assert(port, "PGlite socket port is available");
  Object.assign(process.env, {
    NODE_ENV: "test",
    DATABASE_URL: `postgresql://test:test@127.0.0.1:${port}/test`,
    DB_SSL_MODE: "disable",
    DB_POOL_MAX: "1",
    SESSION_SECRET:
      "local-integration-only-0123456789-abcdefghijklmnopqrstuvwxyz",
    APP_ENCRYPTION_KEY: "a".repeat(64),
    APP_ORIGIN: "http://localhost:8080",
    DROPBOX_APP_KEY: "test-app",
    DROPBOX_APP_SECRET: "test-secret",
    DROPBOX_REFRESH_TOKEN: "",
    DROPBOX_REDIRECT_URI:
      "http://localhost:8080/api/integrations/dropbox/callback",
    MAX_FILE_MB: "1",
  });
  const { pool } = await import("../src/config/database.js");
  const { migrate } = await import("../scripts/migrate.js");
  const { createApp } = await import("../src/app.js");
  const { createUserRecord } =
    await import("../src/controllers/auth.controller.js");
  let server;
  try {
    await migrate();
    await migrate();
    const { readFile } = await import("node:fs/promises");
    const sqlUpdate = await readFile(
      new URL("../scripts/sql/permissions-update.sql", import.meta.url),
      "utf8",
    );
    await pool.query(sqlUpdate);
    await pool.query(sqlUpdate);
    server = createApp().listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const root = `http://127.0.0.1:${server.address().port}/api`;
    class Client {
      cookie = "";
      csrf = "";
      async request(
        path,
        {
          method = "GET",
          body,
          token = true,
          origin = "http://localhost:8080",
          headers = {},
        } = {},
      ) {
        const form = body instanceof FormData;
        const r = await fetch(root + path, {
          method,
          headers: {
            ...(this.cookie ? { Cookie: this.cookie } : {}),
            Origin: origin,
            ...(body && !form ? { "Content-Type": "application/json" } : {}),
            ...(token && this.csrf ? { "X-CSRF-Token": this.csrf } : {}),
            ...headers,
          },
          body:
            body === undefined ? undefined : form ? body : JSON.stringify(body),
          redirect: "manual",
        });
        const cookie = r.headers.get("set-cookie");
        if (cookie) this.cookie = cookie.split(";")[0];
        const v = await r.json().catch(() => null);
        if (v?.csrfToken) this.csrf = v.csrfToken;
        return { status: r.status, data: v, headers: r.headers };
      }
      async login(identity, password = "Test-password-12345") {
        await this.request("/auth/session");
        const login=await this.request("/auth/login", {
          method: "POST",
          body: { identity, password },
        });
        if(login.status===200){
          const terms=(await this.request("/moderation/terms")).data;
          assert.equal((await this.request("/moderation/terms",{method:"POST",body:{version:terms.version,accepted:true}})).status,200);
        }
        return login;
      }
    }
    const ownerUser = await createUserRecord(
      {
        name: "Test Owner",
        email: "owner@test.invalid",
        username: "owner",
        password: "Test-password-12345",
        role: "owner",
      },
      { role: "owner", id: null },
    );
    const owner = new Client();
    assert.equal((await owner.login("owner")).status, 200);
    const anonymous = new Client();
    assert.equal((await anonymous.request("/workspace")).status, 401);
    assert.equal(
      (
        await owner.request("/users", {
          method: "POST",
          body: {},
          token: false,
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await owner.request("/users", {
          method: "POST",
          body: {},
          origin: "https://evil.invalid",
        })
      ).status,
      403,
    );
    async function addUser(username, role, managerId) {
      const r = await owner.request("/users", {
        method: "POST",
        body: {
          name: username,
          email: `${username}@test.invalid`,
          username,
          password: "Test-password-12345",
          role,
          address: "Customer address",
          managerId,
        },
      });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      return r.data.id;
    }
    const managerId = await addUser("manager", "manager"),
      staffId = await addUser("staff", "staff", managerId),
      strangerId = await addUser("stranger", "staff", managerId);
    const customerId = await addUser("customer", "customer");
    const customer = new Client();
    assert.equal((await customer.login("customer")).status, 200);
    const customerWorkspace = (await customer.request("/workspace")).data;
    const clientId = customerWorkspace.users.find(
      (u) => u.id === customerId,
    ).clientId;
    assert(clientId);
    assert.equal(customerWorkspace.clients.length, 1);
    assert.equal(customerWorkspace.cases.length, 0);
    assert(!JSON.stringify(customerWorkspace).includes("password_hash"));
    const registered = new Client();
    await registered.request("/auth/session");
    const signup = await registered.request("/auth/register", {
      method: "POST",
      body: {
        name: "Registered Customer",
        email: "registered@test.invalid",
        username: "registered",
        password: "Test-password-12345",
        role: "owner",
        clientId,
      },
    });
    assert.equal(signup.status, 201);
    const signupTerms=(await registered.request("/moderation/terms")).data;
    assert.equal((await registered.request("/moderation/terms",{method:"POST",body:{version:signupTerms.version,accepted:true}})).status,200);
    assert.equal(signup.data.user.role, "customer");
    assert.notEqual(signup.data.user.clientId, clientId);
    assert.equal((await owner.request("/workspace")).data.clients.length, 2);
    const caseId = randomUUID();
    const data = {
      id: caseId,
      number: "TEST-CASE-001",
      title: "Test case",
      clientId,
      residentName: "Tenant",
      type: "Eviction Notice",
      status: "Pending",
      priority: "Medium",
      managerId,
      staffId,
      notes: "Internal only",
    };
    assert.equal(
      (
        await customer.request(`/cases/${caseId}`, {
          method: "PUT",
          body: data,
        })
      ).status,
      403,
    );
    assert.equal(
      (await owner.request(`/cases/${caseId}`, { method: "PUT", body: data }))
        .status,
      200,
    );
    let w = (await owner.request("/workspace")).data;
    let c = w.cases.find((c) => c.id === caseId);
    assert.equal(c.notes, "Internal only");
    assert.equal(
      (await customer.request("/workspace")).data.cases[0].notes,
      "",
    );
    assert.equal((await registered.request("/workspace")).data.cases.length, 0);
    const stale = { ...c, status: "Active" };
    assert.equal(
      (await owner.request(`/cases/${caseId}`, { method: "PUT", body: stale }))
        .status,
      200,
    );
    assert.equal(
      (await owner.request(`/cases/${caseId}`, { method: "PUT", body: stale }))
        .status,
      409,
    );
    const staff = new Client();
    await staff.login("staff");
    assert.equal((await staff.request("/workspace")).data.cases.length, 1);
    const stranger = new Client();
    await stranger.login("stranger");
    assert.equal((await stranger.request("/workspace")).data.cases.length, 0);
    const comment = await staff.request(`/cases/${caseId}/comments`, {
      method: "POST",
      body: { text: "Visited the property" },
    });
    assert.equal(comment.status, 200);
    assert.equal(
      (await customer.request("/workspace")).data.cases[0].comments.length,
      0,
    );
    const invoiceBase = {
      caseId,
      clientId,
      date: "2026-11-01",
      dueDate: "2026-12-01",
      lines: [{ description: "Service fee", qty: 1, price: 100 }],
      taxRate: 10,
      status: "Sent",
    };
    const inv1 = randomUUID(),
      inv2 = randomUUID();
    assert.equal(
      (
        await owner.request(`/invoices/${inv1}`, {
          method: "PUT",
          body: { ...invoiceBase, id: inv1 },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await owner.request(`/invoices/${inv2}`, {
          method: "PUT",
          body: { ...invoiceBase, id: inv2, status: "Draft" },
        })
      ).status,
      200,
    );
    w = (await owner.request("/workspace")).data;
    assert.equal(w.invoices.length, 2);
    assert.notEqual(w.invoices[0].number, w.invoices[1].number);
    assert.equal(
      (await customer.request("/workspace")).data.invoices.length,
      1,
    );
    assert.equal(
      (await registered.request("/workspace")).data.invoices.length,
      0,
    );
    assert.equal(
      (
        await staff.request(`/invoices/${inv1}`, {
          method: "PUT",
          body: { ...invoiceBase, id: inv1 },
        })
      ).status,
      403,
    );

    assert.equal(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM legalflow.email_outbox WHERE event_key=$1",
          [`case.created:${caseId}`],
        )
      ).rows[0].n,
      1,
      "Case edits do not resend the opened email",
    );
    assert.equal(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM legalflow.email_outbox WHERE event_key=$1",
          [`invoice.issued:${inv1}`],
        )
      ).rows[0].n,
      1,
      "Sent invoices queue a client email",
    );
    assert.equal(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM legalflow.email_outbox WHERE event_key=$1",
          [`invoice.issued:${inv2}`],
        )
      ).rows[0].n,
      0,
      "Draft invoices never queue a client email",
    );
    assert.equal((await staff.request("/email/status")).status, 403);
    assert.equal((await customer.request("/email/status")).status, 403);
    assert.equal(
      (await staff.request("/email/retry", { method: "POST" })).status,
      403,
    );
    assert.equal((await owner.request("/email/status")).status, 200);
    const draftInvoice = w.invoices.find((i) => i.id === inv2);
    assert.equal(
      (
        await owner.request(`/invoices/${inv2}`, {
          method: "PUT",
          body: { ...draftInvoice, status: "Paid" },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await owner.request(`/invoices/${inv2}`, {
          method: "PUT",
          body: { ...draftInvoice, status: "Sent" },
        })
      ).status,
      409,
    );
    assert.equal(
      (await customer.request("/workspace")).data.invoices.length,
      2,
    );
    assert.equal(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM legalflow.email_outbox WHERE event_key=$1",
          [`invoice.paid:${inv2}`],
        )
      ).rows[0].n,
      4,
      "Manual payment notifies client, owner, assigned manager and staff",
    );

    assert.equal(
      (await owner.request(`/cases/${caseId}`, { method: "DELETE" })).status,
      409,
    );
    const deniedChat = await customer.request("/conversations", {
      method: "POST",
      body: { otherId: strangerId },
    });
    assert.equal(deniedChat.status, 403);
    const chat = await customer.request("/conversations", {
      method: "POST",
      body: { otherId: staffId },
    });
    assert.equal(chat.status, 200);
    const chatId = chat.data.id;
    assert.equal(
      (
        await customer.request("/conversations", {
          method: "POST",
          body: { otherId: staffId },
        })
      ).data.id,
      chatId,
    );
    assert.equal(
      (
        await registered.request(`/conversations/${chatId}/messages`, {
          method: "POST",
          body: { text: "Unauthorized" },
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await customer.request(`/conversations/${chatId}/messages`, {
          method: "POST",
          body: { text: "Hello team" },
        })
      ).status,
      201,
    );
    w = (await staff.request("/workspace")).data;
    assert.equal(w.conversations[0].messages[0].text, "Hello team");
    const last = w.conversations[0].messages[0].id;
    assert.equal(
      (
        await staff.request(`/conversations/${chatId}/read`, {
          method: "POST",
          body: { lastMessageId: last },
        })
      ).status,
      200,
    );
    assert.equal(
      (await staff.request("/workspace")).data.chatRead[`${staffId}:${chatId}`],
      last,
    );
    assert.equal((await customer.request("/integrations/dropbox")).status, 403);
    const oauth = await owner.request("/integrations/dropbox/connect", {
      method: "POST",
    });
    assert.equal(oauth.status, 200);
    const url = new URL(oauth.data.url);
    assert.equal(url.searchParams.get("token_access_type"), "offline");
    assert(!url.searchParams.has("client_secret"));
    assert.equal(
      (
        await owner.request(
          "/integrations/dropbox/callback?state=wrong&code=unused",
        )
      ).status,
      403,
    );
    const form = new FormData();
    form.append("caseId", caseId);
    form.append(
      "file",
      new Blob(["%PDF-1.7\n%%EOF"], { type: "application/pdf" }),
      "test.pdf",
    );
    assert.equal(
      (await owner.request("/documents", { method: "POST", body: form }))
        .status,
      503,
    );
    assert.equal(
      (await pool.query("SELECT count(*)::int AS n FROM legalflow.documents"))
        .rows[0].n,
      0,
    );
    // Provider contract tests use an isolated HTTP stub, never a production storage account.
    const nativeFetch = globalThis.fetch;
    const remoteFiles = new Map();
    globalThis.fetch = async (input, options) => {
      const url = String(input);
      if (!url.includes("dropboxapi.com")) return nativeFetch(input, options);
      if (url.endsWith("/oauth2/token"))
        return new Response(
          JSON.stringify({
            access_token: "test-access",
            refresh_token: "test-refresh",
            expires_in: 14400,
          }),
          { status: 200 },
        );
      const path = options?.headers?.["Dropbox-API-Arg"]
        ? JSON.parse(options.headers["Dropbox-API-Arg"]).path
        : JSON.parse(options.body || "{}").path;
      if (url.endsWith("/files/upload")) {
        remoteFiles.set(path, Buffer.from(options.body));
        return Response.json({ id: "test-provider-id", path_lower: path });
      }
      if (url.endsWith("/files/download"))
        return new Response(remoteFiles.get(path) || null, {
          status: remoteFiles.has(path) ? 200 : 409,
        });
      if (url.endsWith("/files/delete_v2")) {
        remoteFiles.delete(path);
        return Response.json({ metadata: {} });
      }
      throw new Error("Unexpected Dropbox API request");
    };
    try {
      const { saveGrant } = await import("../src/services/dropbox.service.js");
      await saveGrant("test-authorization-code");
      const encrypted = (
        await pool.query(
          "SELECT value FROM legalflow.settings WHERE key='dropbox_oauth'",
        )
      ).rows[0].value;
      assert(!encrypted.includes("test-refresh"));
      const uploadId = randomUUID();
      const uploaded = await owner.request("/documents", {
        method: "POST",
        body: form,
        headers: { "X-Upload-Id": uploadId },
      });
      assert.equal(uploaded.status, 201, JSON.stringify(uploaded.data));
      assert.equal(uploaded.data.id, uploadId);
      assert.equal(remoteFiles.size, 1);
      assert.equal(
        (
          await owner.request("/documents", {
            method: "POST",
            body: form,
            headers: { "X-Upload-Id": uploadId },
          })
        ).status,
        200,
      );
      assert.equal(remoteFiles.size, 1);
      assert.equal((await customer.request(`/documents/${uploadId}/content`)).status,404);
      assert.equal(uploaded.data.approval,'pending');
      assert.equal((await owner.request('/file-manager/files',{method:'PATCH',body:{action:'approve',files:[{id:uploadId,updatedAt:uploaded.data.updatedAt}]}})).status,200);
      const download = await nativeFetch(
        root + `/documents/${uploadId}/content`,
        { headers: { Cookie: customer.cookie } },
      );
      assert.equal(download.status, 200);
      assert.equal(await download.text(), "%PDF-1.7\n%%EOF");
      assert.equal(
        (await registered.request(`/documents/${uploadId}/content`)).status,
        404,
      );
      const companyForm = new FormData();
      companyForm.append(
        "file",
        new Blob(["%PDF-1.7\n%%EOF"], { type: "application/pdf" }),
        "company.pdf",
      );
      const companyDoc = await owner.request("/documents", {
        method: "POST",
        body: companyForm,
      });
      assert.equal(companyDoc.status, 201);
      assert.equal(
        (await customer.request(`/documents/${companyDoc.data.id}/content`))
          .status,
        403,
      );
      assert.equal(
        (
          await staff.request(`/documents/${companyDoc.data.id}`, {
            method: "DELETE",
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await owner.request(`/documents/${companyDoc.data.id}`, {
            method: "DELETE",
          })
        ).status,
        200,
      );
      assert.equal(
        (await staff.request(`/documents/${uploadId}`, { method: "DELETE" }))
          .status,
        200,
      );
      assert.equal(remoteFiles.size, 0);
      assert.equal(
        (await owner.request("/workspace")).data.companyDocuments.length,
        0,
      );
      const unsafe = new FormData();
      unsafe.append(
        "file",
        new Blob(["<script>alert(1)</script>"], { type: "image/png" }),
        "fake.png",
      );
      assert.equal(
        (await owner.request("/documents", { method: "POST", body: unsafe }))
          .status,
        422,
      );
    } finally {
      globalThis.fetch = nativeFetch;
    }
    const pref = {
      savedViews: [
        {
          id: "custom-view",
          name: "Test view",
          filters: {
            status: ["Active"],
            clientId: "",
            staffId: "",
            type: "",
            dateFrom: "",
            dateTo: "",
            search: "",
          },
        },
      ],
    };
    assert.equal(
      (await owner.request("/preferences", { method: "PATCH", body: pref }))
        .status,
      200,
    );
    assert.equal(
      (await owner.request("/workspace")).data.savedViews[0].name,
      "Test view",
    );
    assert.equal(
      (await customer.request("/workspace")).data.savedViews.length,
      0,
    );
    const eventId = randomUUID();
    assert.equal(
      (
        await staff.request(`/events/${eventId}`, {
          method: "PUT",
          body: {
            id: eventId,
            title: "Visit",
            date: "2026-11-15",
            time: "09:00",
            staffId,
          },
        })
      ).status,
      200,
    );
    assert.equal(
      (await stranger.request(`/events/${eventId}`, { method: "DELETE" }))
        .status,
      403,
    );
    const newSession = new Client();
    assert.equal((await newSession.login("customer@test.invalid")).status, 200);
    assert.equal((await newSession.request("/workspace")).data.cases.length, 1);

    // New role controls are enforced on the API, not only on buttons.
    const rules = async (role, patch) => {
      const value = (
        await owner.request("/workspace")
      ).data.rolePermissions.find((r) => r.role === role);
      return owner.request(`/permissions/${role}`, {
        method: "PUT",
        body: { ...value, permissions: { ...value.permissions, ...patch } },
      });
    };
    const rulesValue = (
      await owner.request("/workspace")
    ).data.rolePermissions.find((r) => r.role === "staff");
    assert.equal(
      (
        await staff.request("/permissions/staff", {
          method: "PUT",
          body: rulesValue,
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await customer.request("/permissions/staff", {
          method: "PUT",
          body: rulesValue,
        })
      ).status,
      403,
    );
    const staffCaseId = randomUUID();
    const staffCase = {
      ...data,
      id: staffCaseId,
      number: "STAFF-CREATED",
      staffId: strangerId,
      managerId: "forged-manager",
    };
    assert.equal(
      (
        await staff.request(`/cases/${staffCaseId}`, {
          method: "PUT",
          body: staffCase,
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await rules("staff", {
          "cases.create": true,
          "cases.edit": false,
          "invoices.create": true,
          "invoices.edit": false,
          "invoices.delete": false,
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await staff.request(`/cases/${staffCaseId}`, {
          method: "PUT",
          body: staffCase,
        })
      ).status,
      200,
    );
    let owned = (await owner.request("/workspace")).data;
    let createdCase = owned.cases.find((c) => c.id === staffCaseId);
    assert.equal(
      createdCase.staffId,
      staffId,
      "Staff cannot forge the responsible staff member",
    );
    assert.equal(
      createdCase.managerId,
      managerId,
      "Staff manager is assigned by the server",
    );
    assert.equal(
      (
        await staff.request(`/cases/${staffCaseId}`, {
          method: "PUT",
          body: { ...createdCase, title: "Denied edit" },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await owner.request(`/cases/${randomUUID()}`, {
          method: "PUT",
          body: { ...data, number: "MISSING-TEAM", staffId: "", managerId: "" },
        })
      ).status,
      422,
    );
    assert.equal((await rules("staff", { "cases.edit": true })).status, 200);
    assert.equal(
      (
        await staff.request(`/cases/${staffCaseId}`, {
          method: "PUT",
          body: { ...createdCase, title: "Allowed edit" },
        })
      ).status,
      200,
    );
    const permissionInvoiceId = randomUUID();
    assert.equal(
      (
        await staff.request(`/invoices/${permissionInvoiceId}`, {
          method: "PUT",
          body: { ...invoiceBase, caseId: staffCaseId },
        })
      ).status,
      200,
    );
    let staffView = (await staff.request("/workspace")).data;
    const createdInvoice = staffView.invoices.find(
      (i) => i.id === permissionInvoiceId,
    );
    assert(createdInvoice, "Invoice creator can view invoices");
    assert.equal(
      (
        await staff.request(`/invoices/${permissionInvoiceId}`, {
          method: "PUT",
          body: { ...createdInvoice, status: "Overdue" },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await staff.request(`/invoices/${permissionInvoiceId}`, {
          method: "DELETE",
          body: { updatedAt: createdInvoice.updatedAt },
        })
      ).status,
      403,
    );
    assert.equal(
      (await rules("staff", { "invoices.delete": true })).status,
      200,
    );
    // Active attempts prevent deletion; expired history survives soft deletion.
    const attemptId = randomUUID();
    await pool.query(
      "INSERT INTO legalflow.invoice_payments(id,invoice_id,user_id,amount_cents,currency,status,checkout_parameters) VALUES($1,$2,$3,100,'usd','creating','{}')",
      [attemptId, permissionInvoiceId, customerId],
    );
    assert.equal(
      (
        await staff.request(`/invoices/${permissionInvoiceId}`, {
          method: "DELETE",
          body: { updatedAt: createdInvoice.updatedAt },
        })
      ).status,
      409,
    );
    await pool.query(
      "UPDATE legalflow.invoice_payments SET status='expired' WHERE id=$1",
      [attemptId],
    );
    assert.equal(
      (
        await customer.request(`/invoices/${permissionInvoiceId}`, {
          method: "DELETE",
          body: { updatedAt: createdInvoice.updatedAt },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await staff.request(`/invoices/${permissionInvoiceId}`, {
          method: "DELETE",
          body: { updatedAt: createdInvoice.updatedAt },
        })
      ).status,
      200,
    );
    assert(
      !(await owner.request("/workspace")).data.invoices.some(
        (i) => i.id === permissionInvoiceId,
      ),
    );
    assert(
      !(await customer.request("/workspace")).data.invoices.some(
        (i) => i.id === permissionInvoiceId,
      ),
    );
    assert.equal(
      (
        await pool.query(
          "SELECT 1 FROM legalflow.invoice_payments WHERE id=$1",
          [attemptId],
        )
      ).rowCount,
      1,
    );
    assert.equal(
      (
        await owner.request(`/invoices/${permissionInvoiceId}`, {
          method: "PUT",
          body: createdInvoice,
        })
      ).status,
      409,
      "Deleted invoices cannot be resurrected",
    );
    owned = (await owner.request("/workspace")).data;
    const paidInvoice = owned.invoices.find((i) => i.id === inv2);
    assert.equal(
      (
        await owner.request(`/invoices/${inv2}`, {
          method: "DELETE",
          body: { updatedAt: paidInvoice.updatedAt },
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await owner.request(`/invoices/${inv2}`, {
          method: "PUT",
          body: { ...paidInvoice, status: "Sent" },
        })
      ).status,
      409,
      "Paid invoices cannot be reverted to bypass deletion protection",
    );
    // Individual deny takes precedence over role allow.
    let staffUser = owned.users.find((u) => u.id === staffId);
    assert.equal(
      (
        await owner.request(`/users/${staffId}/access`, {
          method: "PATCH",
          body: {
            role: "staff",
            status: "Active",
            managerId,
            permissions: { "cases.create": false },
            updatedAt: staffUser.updatedAt,
          },
        })
      ).status,
      200,
    );
    await staff.login("staff");
    assert.equal(
      (
        await staff.request(`/cases/${randomUUID()}`, {
          method: "PUT",
          body: { ...staffCase, number: "INDIVIDUAL-DENY" },
        })
      ).status,
      403,
    );
    assert.equal((await rules("staff", { "cases.create": false })).status, 200);
    owned = (await owner.request("/workspace")).data;
    staffUser = owned.users.find((u) => u.id === staffId);
    assert.equal(
      (
        await owner.request(`/users/${staffId}/access`, {
          method: "PATCH",
          body: {
            role: "staff",
            status: "Active",
            managerId,
            permissions: { "cases.create": true },
            updatedAt: staffUser.updatedAt,
          },
        })
      ).status,
      200,
    );
    await staff.login("staff");
    assert.equal(
      (
        await staff.request(`/cases/${randomUUID()}`, {
          method: "PUT",
          body: { ...staffCase, number: "INDIVIDUAL-ALLOW" },
        })
      ).status,
      200,
    );
    // Moving a staff member updates all their cases and manager visibility.
    const manager2 = await addUser("manager2", "manager");
    owned = (await owner.request("/workspace")).data;
    staffUser = owned.users.find((u) => u.id === staffId);
    assert.equal(
      (
        await owner.request(`/users/${staffId}/access`, {
          method: "PATCH",
          body: {
            role: "staff",
            status: "Active",
            managerId: manager2,
            updatedAt: staffUser.updatedAt,
          },
        })
      ).status,
      200,
    );
    owned = (await owner.request("/workspace")).data;
    assert(
      owned.cases
        .filter((c) => c.staffId === staffId)
        .every((c) => c.managerId === manager2),
    );
    const secondManager = new Client();
    await secondManager.login("manager2");
    assert(
      (await secondManager.request("/workspace")).data.cases.some(
        (c) => c.id === caseId,
      ),
    );
    const managerUser = owned.users.find((u) => u.id === manager2);
    assert.equal(
      (
        await owner.request(`/users/${manager2}/access`, {
          method: "PATCH",
          body: {
            role: "manager",
            status: "Inactive",
            updatedAt: managerUser.updatedAt,
          },
        })
      ).status,
      409,
      "Cannot deactivate a manager who still has staff or cases",
    );
    assert.equal(
      (
        await owner.request(`/users/${staffId}/access`, {
          method: "PATCH",
          body: {
            role: "staff",
            status: "Active",
            managerId,
            updatedAt: staffUser.updatedAt,
          },
        })
      ).status,
      409,
      "Stale team changes are rejected",
    );
    assert.equal(
      (
        await owner.request(`/users/${customerId}/access`, {
          method: "PATCH",
          body: {
            role: "customer",
            status: "Inactive",
            updatedAt: (await owner.request("/workspace")).data.users.find(
              (u) => u.id === customerId,
            ).updatedAt,
          },
        })
      ).status,
      200,
    );
    assert.equal((await customer.request("/workspace")).status, 401);
    assert.equal((await newSession.request("/workspace")).status, 401);
    {
      // Client-requested import uses the current team and commits all rows atomically.
      const importCustomer = await addUser("importcustomer", "customer");
      const importClientId = (
        await owner.request("/workspace")
      ).data.users.find((u) => u.id === importCustomer).clientId;
      const form = new FormData();
      form.append(
        "file",
        new Blob([
          "Case Number,Tenant,Money Owed,Apartment Community\r\nIMPORT-001,Tenant A,1250.50,Southland Hills\r\nIMPORT-002,Tenant B,500,Southland Hills",
        ]),
        "cases.csv",
      );
      form.append(
        "defaults",
        JSON.stringify({ clientId: importClientId, staffId }),
      );
      const preview = await owner.request("/cases/import/preview", {
        method: "POST",
        body: form,
      });
      assert.equal(preview.status, 200, JSON.stringify(preview.data));
      assert.equal(preview.data.valid, 2);
      const batch = {
        batchId: "test-import-batch",
        cases: preview.data.results.map((r) => r.case),
      };
      assert.equal(
        (
          await owner.request("/cases/import/commit", {
            method: "POST",
            body: batch,
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await owner.request("/cases/import/commit", {
            method: "POST",
            body: batch,
          })
        ).status,
        200,
        "Retry reuses the committed import",
      );
      assert.equal(
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM legalflow.cases WHERE number LIKE 'IMPORT-%'",
          )
        ).rows[0].n,
        2,
      );
      const failingBatch = {
        batchId: "test-failed-batch",
        cases: batch.cases.map((c, i) => ({
          ...c,
          id: "rollback-" + i,
          number: i === 0 ? "ROLLBACK-NEW" : "IMPORT-001",
        })),
      };
      assert.equal(
        (
          await owner.request("/cases/import/commit", {
            method: "POST",
            body: failingBatch,
          })
        ).status,
        409,
      );
      assert.equal(
        (
          await pool.query(
            "SELECT 1 FROM legalflow.cases WHERE number='ROLLBACK-NEW'",
          )
        ).rowCount,
        0,
      );
      const imported = (await owner.request("/workspace")).data.cases.find(
        (c) => c.number === "IMPORT-001",
      );
      const olderPayload = { ...imported, status: "Completed" };
      delete olderPayload.moneyOwed;
      delete olderPayload.community;
      assert.equal(
        (
          await owner.request("/cases/" + imported.id, {
            method: "PUT",
            body: olderPayload,
          })
        ).status,
        200,
      );
      const preserved = (await owner.request("/workspace")).data.cases.find(
        (c) => c.id === imported.id,
      );
      assert.equal(
        preserved.moneyOwed,
        1250.5,
        "Older mobile clients preserve the new balance",
      );
      assert.equal(preserved.community, "Southland Hills");
      const importClient = new Client();
      await importClient.login("importcustomer");
      assert.equal(
        (
          await importClient.request("/cases/import/commit", {
            method: "POST",
            body: batch,
          })
        ).status,
        403,
      );
      assert.equal(
        (await importClient.request("/workspace")).data.cases.length,
        2,
      );
      const largeFile = new FormData();
      largeFile.append(
        "file",
        new Blob([
          "Case Number,Tenant,Money Owed,Apartment Community\r\n" +
            Array.from(
              { length: 101 },
              (_, i) =>
                "BULK-" + i + ",Tenant " + i + ",1000,Westbrook Station",
            ).join("\r\n"),
        ]),
        "large.csv",
      );
      largeFile.append(
        "defaults",
        JSON.stringify({ clientId: importClientId, staffId }),
      );
      const largePreview = await owner.request("/cases/import/preview", {
        method: "POST",
        body: largeFile,
      });
      assert.equal(largePreview.data.valid, 101);
      assert.equal(
        (
          await owner.request("/cases/import/commit", {
            method: "POST",
            body: {
              batchId: "large-batch",
              cases: largePreview.data.results.map((r) => r.case),
            },
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM legalflow.cases WHERE number LIKE 'BULK-%'",
          )
        ).rows[0].n,
        101,
      );
      const portfolioPrefs = {
        savedViews: [
          {
            id: "southland-view",
            name: "Southland Hills",
            filters: {
              status: [],
              clientId: "",
              staffId: "",
              type: "",
              dateFrom: "",
              dateTo: "",
              search: "",
              community: "Southland Hills",
              county: "",
              city: "",
              state: "",
              neighborhood: "",
              plaintiff: "",
            },
          },
        ],
        tablePrefs: {
          visible: ["number", "moneyOwed"],
          order: [],
          widths: {},
          pageSize: 10,
          statusTiles: ["All cases", "Rescheduled", "Completed"],
        },
      };
      assert.equal(
        (
          await owner.request("/preferences", {
            method: "PATCH",
            body: portfolioPrefs,
          })
        ).status,
        200,
      );
      const preferences = (await owner.request("/workspace")).data;
      assert.equal(
        preferences.savedViews[0].filters.community,
        "Southland Hills",
      );
      assert.deepEqual(preferences.tablePrefs.statusTiles, [
        "All cases",
        "Rescheduled",
        "Completed",
      ]);
      const oldVersion = preserved.updatedAt;
      assert.equal(
        (
          await owner.request("/cases/bulk", {
            method: "PATCH",
            body: {
              cases: [{ id: preserved.id, updatedAt: oldVersion }],
              patch: { status: "Vacated" },
            },
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await owner.request("/cases/bulk", {
            method: "PATCH",
            body: {
              cases: [{ id: preserved.id, updatedAt: oldVersion }],
              patch: { status: "Skipped" },
            },
          })
        ).status,
        409,
        "Stale bulk changes are rejected",
      );
      const { env } = await import("../src/config/env.js");
      const oldSmtp = env.SMTP_ENABLED;
      env.SMTP_ENABLED = true;
      try {
        const email = await importClient.request("/reports/cases/email", {
          method: "POST",
          body: {
            to: "report@test.invalid",
            filters: portfolioPrefs.savedViews[0].filters,
            statuses: ["All cases", "Vacated"],
          },
        });
        assert.equal(email.status, 200, JSON.stringify(email.data));
        assert.equal(email.data.count, 2);
        const message = (
          await pool.query(
            "SELECT html_body FROM legalflow.email_outbox WHERE to_email='report@test.invalid'",
          )
        ).rows[0].html_body;
        assert(
          message.includes("IMPORT-001") && message.includes("IMPORT-002"),
        );
        assert(message.includes("All cases: 2"));
        assert(!message.includes("<script>"));
      } finally {
        env.SMTP_ENABLED = oldSmtp;
      }
    }
    {
      const currentCase = (await owner.request("/workspace")).data.cases.find(
        (c) => c.number === "BULK-0",
      );
      assert.equal(
        (
          await owner.request("/cases/" + currentCase.id, {
            method: "PUT",
            body: { ...currentCase, moneyOwed: 15000 },
          })
        ).status,
        200,
      );
      const invoiceId = "balance-test-" + randomUUID();
      const record = {
        id: invoiceId,
        caseId: currentCase.id,
        clientId: currentCase.clientId,
        date: "2026-11-21",
        dueDate: "2026-12-21",
        lines: [
          { description: "Partial case settlement", qty: 1, price: 2000 },
        ],
        taxRate: 0,
        status: "Sent",
      };
      assert.equal(
        (
          await owner.request("/invoices/" + invoiceId, {
            method: "PUT",
            body: record,
          })
        ).status,
        200,
      );
      let state = (await owner.request("/workspace")).data;
      assert.equal(
        state.cases.find((c) => c.id === currentCase.id).balanceOwed,
        15000,
        "Sending an invoice does not count as payment",
      );
      const issued = state.invoices.find((i) => i.id === invoiceId);
      assert.equal(
        (
          await owner.request("/invoices/" + invoiceId, {
            method: "PUT",
            body: { ...issued, status: "Paid" },
          })
        ).status,
        200,
      );
      state = (await owner.request("/workspace")).data;
      const balance = state.cases.find((c) => c.id === currentCase.id);
      assert.equal(balance.balanceOwed, 13000);
      assert.equal(
        balance.moneyOwed,
        15000,
        "The imported amount remains available for reference",
      );
      assert.equal(balance.paidInvoiceTotal, 2000);
      assert.equal(
        (
          await owner.request("/invoices/" + invoiceId, {
            method: "PUT",
            body: { ...issued, status: "Paid" },
          })
        ).status,
        409,
      );
      assert.equal(
        (await owner.request("/workspace")).data.cases.find(
          (c) => c.id === currentCase.id,
        ).balanceOwed,
        13000,
      );
      const secondInvoice = {
        ...record,
        id: "balance-second-" + randomUUID(),
        status: "Paid",
        lines: [{ description: "Second settlement", qty: 1, price: 1000 }],
      };
      assert.equal(
        (
          await owner.request("/invoices/" + secondInvoice.id, {
            method: "PUT",
            body: secondInvoice,
          })
        ).status,
        200,
      );
      assert.equal(
        (await owner.request("/workspace")).data.cases.find(
          (c) => c.id === currentCase.id,
        ).balanceOwed,
        12000,
      );
      const worker = new Client();
      await worker.login("staff");
      assert.equal(
        (await worker.request("/workspace")).data.cases.find(
          (c) => c.id === currentCase.id,
        ).balanceOwed,
        12000,
        "Balance calculation does not depend on access to invoice details",
      );
    }
    {
      const scheduled = (await owner.request("/workspace")).data.cases.find(
        (c) => c.number === "BULK-1",
      );
      const caseNumber = "LF-TEST-20261121-039";
      assert.equal(
        (
          await owner.request("/cases/" + scheduled.id, {
            method: "PUT",
            body: {
              ...scheduled,
              number: caseNumber,
              moneyOwed: 1500,
              status: "Scheduled",
            },
          })
        ).status,
        200,
      );
      const paidInvoice = {
        id: "report-paid-" + randomUUID(),
        caseId: scheduled.id,
        clientId: scheduled.clientId,
        date: "2026-11-21",
        dueDate: "2026-12-21",
        lines: [{ description: "Recorded payment", qty: 1, price: 1000 }],
        taxRate: 0,
        status: "Paid",
      };
      assert.equal(
        (
          await owner.request("/invoices/" + paidInvoice.id, {
            method: "PUT",
            body: paidInvoice,
          })
        ).status,
        200,
      );
      const customer = new Client();
      await customer.login("importcustomer");
      const pageCase = (await customer.request("/workspace")).data.cases.find(
        (c) => c.id === scheduled.id,
      );
      assert.equal(pageCase.moneyOwed, 1500);
      assert.equal(pageCase.paidInvoiceTotal, 1000);
      assert.equal(pageCase.balanceOwed, 500);
      const { env } = await import("../src/config/env.js");
      const enabled = env.SMTP_ENABLED;
      env.SMTP_ENABLED = true;
      try {
        for (const [viewer, recipient] of [
          [owner, "owner-report@test.invalid"],
          [customer, "customer-report@test.invalid"],
        ]) {
          const result = await viewer.request("/reports/cases/email", {
            method: "POST",
            body: {
              to: recipient,
              filters: {
                status: [],
                clientId: "",
                staffId: "",
                type: "",
                dateFrom: "",
                dateTo: "",
                search: caseNumber,
              },
              statuses: ["All cases", "Scheduled"],
            },
          });
          assert.equal(result.status, 200, JSON.stringify(result.data));
          assert.equal(result.data.count, 1);
          const queued = (
            await pool.query(
              "SELECT html_body FROM legalflow.email_outbox WHERE to_email=$1",
              [recipient],
            )
          ).rows[0].html_body;
          assert.match(queued, /<th>Original amount<\/th>/);
          assert.match(queued, /<th>Paid amount<\/th>/);
          assert.match(queued, /<th>Owed amount<\/th>/);
          assert.match(
            queued,
            /<td>\$1,500\.00<\/td><td>\$1,000\.00<\/td><td>\$500\.00<\/td>/,
          );
        }
      } finally {
        env.SMTP_ENABLED = enabled;
      }
    }

    {
      const id = randomUUID();
      const e2Customer = new Client();
      assert.equal((await e2Customer.login("importcustomer")).status, 200);
      const currentStaff = (
        await pool.query("SELECT * FROM legalflow.users WHERE id=$1", [staffId])
      ).rows[0];
      const input = {
        ...data,
        managerId: currentStaff.manager_id,
        id,
        number: "E2-NEW",
        state: "Georgia",
        attorney: "Attorney One",
        propertyType: "APT",
        unit: "DD300",
        squareFeet: 1821,
        monthlyRent: 1500,
        lastPaymentDate: "2026-04-18",
        visRI: "Repair railing",
        moneyOwed: 10000,
      };
      const createdE2 = await owner.request("/cases/" + id, {
        method: "PUT",
        body: input,
      });
      assert.equal(createdE2.status, 200, JSON.stringify(createdE2.data));
      const first = (await owner.request("/workspace")).data.cases.find(
        (c) => c.id === id,
      );
      assert.match(first.refId, /^GA\d{2}-\d{5,}$/);
      assert.equal(first.state, "GA");
      assert.equal(first.monthlyRent, 1500);
      assert.equal(
        (
          await owner.request("/cases/" + id, {
            method: "PUT",
            body: { ...first, state: "AL", refId: "OVERRIDE" },
          })
        ).status,
        200,
      );
      const edited = (await owner.request("/workspace")).data.cases.find(
        (c) => c.id === id,
      );
      assert.equal(
        edited.refId,
        first.refId,
        "Reference is immutable, including client-forged values",
      );
      assert.equal(edited.lastPaymentDate, "2026-04-18");
      const denied = await e2Customer.request("/company/profile", {
        method: "PATCH",
        body: { companyName: "Forbidden" },
      });
      assert.equal(denied.status, 403);
      const profile = await owner.request("/company/profile");
      const update = await owner.request("/company/profile", {
        method: "PATCH",
        body: {
          ...profile.data,
          companyName: "E2 Company",
          coverText: "Prepared for {community}.",
        },
      });
      assert.equal(update.status, 200);
      assert.equal(
        (await e2Customer.request("/company/profile")).data.companyName,
        "E2 Company",
      );
      assert.equal(
        (
          await owner.request("/company/profile", {
            method: "PATCH",
            body: { logoDocumentId: "not-a-document" },
          })
        ).status,
        422,
      );
      const { singleCasePdf } =
        await import("../src/services/single-case-report.service.js");
      const user = (await import("../src/models/user.model.js")).findUser;
      const ownerRow = await user(
        (await owner.request("/auth/session")).data.user.id,
      );
      const report = await singleCasePdf(ownerRow, id);
      assert.equal(report.buffer.subarray(0, 5).toString(), "%PDF-");
      assert(report.buffer.length > 10000);
      const enabledEmail = (await import("../src/config/env.js")).env
        .SMTP_ENABLED;
      (await import("../src/config/env.js")).env.SMTP_ENABLED = true;
      try {
        const mailed = await owner.request("/cases/" + id + "/report/email", {
          method: "POST",
          body: { to: "e2-report@test.invalid" },
        });
        assert.equal(mailed.status, 200, JSON.stringify(mailed.data));
        const queued = (
          await pool.query(
            "SELECT attachments FROM legalflow.email_outbox WHERE to_email='e2-report@test.invalid'",
          )
        ).rows[0];
        assert.equal(queued.attachments[0].contentType, "application/pdf");
        assert.equal(
          Buffer.from(queued.attachments[0].content, "base64")
            .subarray(0, 5)
            .toString(),
          "%PDF-",
        );
      } finally {
        (await import("../src/config/env.js")).env.SMTP_ENABLED = enabledEmail;
      }

      await (
        await import("node:fs/promises")
      ).writeFile("/tmp/legalflow-e2-check.pdf", report.buffer);
      await assert.rejects(
        () =>
          singleCasePdf(
            { ...ownerRow, role: "customer", client_id: "another-client" },
            id,
          ),
        /Case not found/,
      );
      const { env } = await import("../src/config/env.js");
      const key = env.GOOGLE_MAPS_API_KEY,
        originalFetch = globalThis.fetch;
      env.GOOGLE_MAPS_API_KEY = "test-private-key";
      let calls = 0;
      globalThis.fetch = async (url, options) => {
        if (String(url).startsWith("https://places.googleapis.com/")) {
          calls++;
          assert.equal(options.headers["X-Goog-Api-Key"], "test-private-key");
          return new Response(
            JSON.stringify(
              String(url).includes("autocomplete")
                ? {
                    suggestions: [
                      {
                        placePrediction: {
                          placeId: "place_123",
                          text: { text: "357 Generation Road" },
                        },
                      },
                    ],
                  }
                : {
                    addressComponents: [
                      { longText: "357", types: ["street_number"] },
                      { longText: "Generation Road", types: ["route"] },
                      {
                        longText: "Georgia",
                        shortText: "GA",
                        types: ["administrative_area_level_1"],
                      },
                      { longText: "DD300", types: ["subpremise"] },
                    ],
                  },
            ),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return originalFetch(url, options);
      };
      try {
        const token = randomUUID();
        const suggestion = await owner.request("/addresses/suggest", {
          method: "POST",
          body: { input: "357 Gen", sessionToken: token },
        });
        assert.equal(suggestion.status, 200);
        assert.equal(suggestion.data.suggestions[0].placeId, "place_123");
        const details = await owner.request("/addresses/details", {
          method: "POST",
          body: { placeId: "place_123", sessionToken: token },
        });
        assert.equal(details.data.state, "GA");
        assert.equal(details.data.unit, "DD300");
        assert.equal(details.data.residentAddress, "357 Generation Road");
        assert.equal(
          (await e2Customer.request("/addresses/config")).status,
          403,
        );
        assert.equal(calls, 2);
      } finally {
        globalThis.fetch = originalFetch;
        env.GOOGLE_MAPS_API_KEY = key;
      }
    }
    console.log(
      "Verified authentication, permissions, persistence, cases, multi-invoice billing, chat, notifications, preferences and OAuth setup",
    );
  } finally {
    if (server) await new Promise((r) => server.close(r));
    await pool.end();
    await socket.stop();
    await db.close();
  }
});
