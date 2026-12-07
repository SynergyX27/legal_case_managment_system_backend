import {isSuper,can} from "../services/access.service.js";
import { env } from "../config/env.js";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Router } from "express";
import { randomUUID, createHash } from "node:crypto";
import { z } from "zod";
import multer from "multer";
import { fileTypeFromBuffer } from "file-type";
import { pool, transaction } from "../config/database.js";
import { hashPassword } from "../services/password.service.js";
import { assert } from "../utils/errors.js";
import { activity, notify } from "../models/audit.model.js";
import * as dropbox from "../services/dropbox.service.js";
import {
  access,
  manages,
  office,
  netHours,
  onboardingQuestions,
} from "./policy.js";
export const taskboard = Router();
const id = () => randomUUID(),
  str = z.string().trim().min(1).max(200),
  date = z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine((v) => !isNaN(Date.parse(v)), "Choose a valid date"),
  time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const profileSchema = z.object({
  name: str,
  email: z.string().email(),
  phone: z.string().max(60),
  username: z
    .string()
    .min(3)
    .max(60)
    .regex(/^[a-zA-Z0-9._-]+$/),
  password: z.string().min(10).max(128),
  managerId: str,
  arrangement: z.enum(["Individual", "Own crew lead", "Office crew lead"]),
  area: z.string().max(500),
});
const jobSchema = z.object({
  caseId: str,
  title: str,
  date,
  time,
  minutes: z.number().int().min(1).max(1440),
  status: z.enum([
    "Scheduled",
    "In Progress",
    "Completed",
    "Rescheduled",
    "Cancelled",
  ]),
  followCase: z.boolean(),
  crew: z.array(str).max(100),
  leadId: z.string().max(200),
  instructions: z.string().max(10000),
  checklist: z.array(z.object({ text: str, done: z.boolean() })).max(50),
  workItems: z.array(z.object({
    id: z.string().uuid(),
    kind: z.enum(["unit", "grounds", "other"]),
    unit: z.string().trim().max(100),
    description: z.string().trim().min(1).max(500),
    priceCents: z.number().int().min(0).max(100000000),
  }).refine(item => item.kind !== "unit" || !!item.unit, { message: "Enter a unit number." }))
    .max(50)
    .refine(items => new Set(items.map(item => item.id)).size === items.length, {
      message: "Work item IDs must be unique.",
    }).optional(),
  version: z.number().int().optional(),
});
const scope = (u, alias = "c") =>
  u.role === "owner"
    ? ["TRUE", []]
    : u.role === "manager"
      ? [`${alias}.manager_id=$1`, [u.id]]
      : [
          `EXISTS(SELECT 1 FROM legalflow.task_assignments sa JOIN legalflow.task_crew sc ON sc.assignment_id=sa.id WHERE sa.case_id=${alias}.id AND sc.user_id=$1)`,
          [u.id],
        ];
async function audit(db, u, record, action, before, after) {
  await db.query(
    "INSERT INTO legalflow.task_audit(id,user_id,record_id,action,before_data,after_data) VALUES($1,$2,$3,$4,$5,$6)",
    [
      id(),
      u.id,
      record,
      action,
      JSON.stringify(before ?? null),
      JSON.stringify(after ?? null),
    ],
  );
}
async function assignment(db, u, key, write = false) {
  const row = (
    await db.query(
      "SELECT a.*,c.manager_id,c.data AS case_data,c.number FROM legalflow.task_assignments a JOIN legalflow.cases c ON c.id=a.case_id WHERE a.id=$1 FOR UPDATE OF a",
      [key],
    )
  ).rows[0];
  assert(row, 404, "Assignment not found. Refresh the Task Board.");
  const members = (
    await db.query(
      "SELECT user_id FROM legalflow.task_crew WHERE assignment_id=$1",
      [key],
    )
  ).rows.map((x) => x.user_id);
  access(u, row, members, write);
  return { ...row, crew: members };
}
async function profileAccess(db, u, key, write = false) {
  const row = (
    await db.query("SELECT * FROM legalflow.crew_profiles WHERE user_id=$1", [
      key,
    ])
  ).rows[0];
  assert(row, 404, "Crew profile not found.");
  assert(
    u.role === "owner" || row.manager_id === u.id || (!write && key === u.id),
    403,
    "Only this crew member’s attendance manager or the owner can manage this profile.",
  );
  return row;
}
taskboard.use((req, res, next) => {
  assert(req.user.role!=='owner'||isSuper(req.user),403,'Task Board oversight is restricted to the main owner account. Ask the owner to check your access.');
  assert(req.user.role!=='manager'||can(req.user,'cases.details'),403,'Ask the owner to enable case-detail access before using Task Board.');
  if(req.user.role==='manager' && req.method!=='GET' && !(req.method==='POST' && /^\/assignments\/[^/]+\/messages\/read$/.test(req.path)))assert(can(req.user,'cases.edit'),403,'Your manager account is read-only. Ask the owner to enable case editing before changing Task Board records.');
  assert(
    ["owner", "manager", "crew"].includes(req.user.role),
    403,
    "Task Board access is available to the owner, case managers and assigned crew.",
  );
  next();
});
taskboard.get("/case-search", async (req, res) => {
  assert(office(req.user), 403, "Only the owner and case managers can search for assignments.");
  const lookup = z.object({
    q: z.string().trim().min(1).max(120).optional(),
    caseId: str.optional(),
  }).refine(({ q, caseId }) => Boolean(q) !== Boolean(caseId)).safeParse(req.query);
  assert(lookup.success, 422, "Enter up to 120 characters to search cases.");
  const { q, caseId } = lookup.data;
  const [condition, values] = scope(req.user);
  const parameter = "$" + (values.length + 1);
  const { rows } = await pool.query(
    `SELECT c.id, c.number, c.data->>'tenant' AS tenant,
            coalesce(nullif(btrim(c.data->>'residentAddress'), ''), nullif(btrim(c.data->>'address'), ''), '') AS address, c.data->>'ref' AS ref,
            c.data->>'serviceDate' AS date, c.data->>'serviceTime' AS time
       FROM legalflow.cases c
      WHERE ${condition}
        AND ${caseId ? `c.id = ${parameter}` : `(strpos(lower(coalesce(c.number, '')), ${parameter}) > 0
          OR strpos(lower(coalesce(c.data->>'tenant', '')), ${parameter}) > 0
          OR strpos(lower(coalesce(nullif(btrim(c.data->>'residentAddress'), ''), nullif(btrim(c.data->>'address'), ''), '')), ${parameter}) > 0
          OR strpos(lower(coalesce(c.data->>'ref', '')), ${parameter}) > 0)`}
      ORDER BY (lower(c.number) = ${parameter}) DESC NULLS LAST, c.created_at DESC, c.id
      LIMIT 26`,
    [...values, caseId ?? q.toLowerCase()],
  );
  res.json({ cases: rows.slice(0, 25), hasMore: rows.length > 25 });
});
taskboard.get("/state", async (req, res) => {
  const u = req.user;
  const [cond, values] = scope(u);
  const cases = (
    await pool.query(
      `SELECT c.id,c.number,c.manager_id,c.data FROM legalflow.cases c WHERE ${cond} ORDER BY c.created_at DESC LIMIT 2000`,
      values,
    )
  ).rows;
  const jobs = (
    await pool.query(
      `SELECT a.*,ARRAY(SELECT user_id FROM legalflow.task_crew tc WHERE tc.assignment_id=a.id) AS crew FROM legalflow.task_assignments a JOIN legalflow.cases c ON c.id=a.case_id WHERE ${cond} ${u.role === "crew" ? "AND EXISTS(SELECT 1 FROM legalflow.task_crew tc WHERE tc.assignment_id=a.id AND tc.user_id=$1)" : ""} ORDER BY a.data->>'date',a.data->>'time' LIMIT 2000`,
      values,
    )
  ).rows;
  const loadedCaseIds = new Set(cases.map(c => c.id));
  const missingCaseIds = [...new Set(jobs.map(job => job.case_id))]
    .filter(caseId => !loadedCaseIds.has(caseId));
  if (missingCaseIds.length) {
    const linked = await pool.query(
      `SELECT c.id,c.number,c.manager_id,c.data FROM legalflow.cases c
        WHERE ${cond} AND c.id=ANY(${values.length + 1}::text[])`,
      [...values, missingCaseIds],
    );
    cases.push(...linked.rows);
  }
  const people = (
    await pool.query(
      `SELECT u.id,u.name,u.email,u.phone,u.username,u.status,p.manager_id,p.data FROM legalflow.users u JOIN legalflow.crew_profiles p ON p.user_id=u.id WHERE u.deleted_at IS NULL AND ${u.role === "owner" ? "TRUE" : u.role === "manager" ? "(p.manager_id=$1 OR EXISTS(SELECT 1 FROM legalflow.task_crew tc JOIN legalflow.task_assignments a ON a.id=tc.assignment_id JOIN legalflow.cases c ON c.id=a.case_id WHERE tc.user_id=u.id AND c.manager_id=$1))" : "u.id=$1"} ORDER BY u.name`,
      u.role === "owner" ? [] : [u.id],
    )
  ).rows;
  const jobIds = jobs.map((j) => j.id);
  const times = (
    await pool.query(
      `SELECT t.* FROM legalflow.task_time t WHERE ${u.role === "owner" ? "TRUE" : u.role === "crew" ? "t.user_id=$1" : "(t.assignment_id=ANY($2::text[]) OR EXISTS(SELECT 1 FROM legalflow.crew_profiles p WHERE p.user_id=t.user_id AND p.manager_id=$1))"} ORDER BY t.started_at DESC LIMIT 3000`,
      u.role === "owner" ? [] : u.role === "crew" ? [u.id] : [u.id, jobIds],
    )
  ).rows;
  const updates = (
    await pool.query(
      "SELECT t.*,u.name FROM legalflow.task_updates t JOIN legalflow.users u ON u.id=t.user_id WHERE assignment_id=ANY($1::text[]) ORDER BY at DESC LIMIT 500",
      [jobIds],
    )
  ).rows;
  const files = (
    await pool.query(
      "SELECT id,assignment_id,profile_id,document_id,name,mime,bytes,uploaded_by,at FROM legalflow.task_files WHERE state='ready' AND (assignment_id=ANY($1::text[]) OR profile_id=ANY($2::text[])) ORDER BY at DESC LIMIT 500",
      [
        jobIds,
        people
          .filter(
            (p) => u.role === "owner" || p.manager_id === u.id || p.id === u.id,
          )
          .map((p) => p.id),
      ],
    )
  ).rows;
  const groups = office(u)
    ? (
        await pool.query(
          "SELECT * FROM legalflow.crew_groups WHERE ($1='owner' OR manager_id=$2)",
          [u.role, u.id],
        )
      ).rows
    : [];
  const incidents = office(u)
    ? (
        await pool.query(
          "SELECT i.* FROM legalflow.task_incidents i JOIN legalflow.crew_profiles p ON p.user_id=i.crew_id WHERE ($1='owner' OR p.manager_id=$2) ORDER BY at DESC LIMIT 200",
          [u.role, u.id],
        )
      ).rows
    : [];
  const managers = office(u)
    ? (
        await pool.query(
          "SELECT id,name FROM legalflow.users WHERE role IN ('owner','manager') AND status='Active' AND deleted_at IS NULL",
        )
      ).rows
    : [];
  res.json({
    jobs: jobs.map((j) => ({
      ...j.data,
      ...(u.role === "crew" && j.data.workItems ? {
        workItems: j.data.workItems.map(({ priceCents: _price, ...item }) => item),
      } : {}),
      id: j.id,
      caseId: j.case_id,
      version: j.version,
      crew: j.crew,
    })),
    cases: cases.map((c) => ({
      id: c.id,
      number: c.number,
      managerId: c.manager_id,
      tenant: c.data.tenant,
      ref: c.data.ref,
      community: c.data.community,
      city: c.data.city,
      zip: c.data.zip,
      state: c.data.state,
      county: c.data.county,
      priority: c.data.priority,
      address: c.data.residentAddress?.trim() || c.data.address?.trim() || "",
      date: c.data.serviceDate,
      time: c.data.serviceTime,
    })),
    people: people.map((p) => ({
      ...p,
      data:
        u.role === "owner" || p.manager_id === u.id || p.id === u.id
          ? u.role === "crew"
            ? Object.fromEntries(
                Object.entries(p.data).filter(
                  ([k]) => !["performance", "reviewNote"].includes(k),
                ),
              )
            : p.data
          : { area: p.data.area, arrangement: p.data.arrangement },
    })),
    times: times.map((t) => ({ ...t, hours: netHours(t) })),
    updates,
    files,
    groups,
    incidents,
    managers,
    onboardingQuestions,
    limits: { jobs: 2000, times: 3000, files: 500 },
  });
});
taskboard.post("/crew", async (req, res) => {
  assert(office(req.user), 403, "Only the office can add crew accounts.");
  const v = profileSchema.parse(req.body);
  assert(
    req.user.role === "owner" || v.managerId === req.user.id,
    403,
    "Choose yourself as the attendance manager, or ask the owner to assign another manager.",
  );
  const hash = await hashPassword(v.password);
  const key = id();
  await transaction(async (db) => {
    assert(
      (
        await db.query(
          "SELECT 1 FROM legalflow.users WHERE id=$1 AND role IN ('owner','manager') AND status='Active'",
          [v.managerId],
        )
      ).rowCount,
      422,
      "Select an active attendance manager.",
    );
    await db.query(
      "INSERT INTO legalflow.users(id,name,email,username,password_hash,role,phone,status) VALUES($1,$2,$3,$4,$5,'crew',$6,'Active')",
      [key, v.name, v.email, v.username, hash, v.phone],
    );
    await db.query(
      "INSERT INTO legalflow.crew_profiles(user_id,manager_id,data) VALUES($1,$2,$3)",
      [
        key,
        v.managerId,
        { arrangement: v.arrangement, area: v.area, onboarding: {} },
      ],
    );
    await audit(db, req.user, key, "Crew account created", null, {
      name: v.name,
    });
  });
  res.status(201).json({ id: key });
});
taskboard.patch("/crew/:id", async (req, res) => {
  const v = z
    .object({
      name: str.optional(),
      phone: z.string().max(60).optional(),
      area: z.string().max(500).optional(),
      arrangement: z
        .enum(["Individual", "Own crew lead", "Office crew lead"])
        .optional(),
      onboarding: z.record(z.string().max(3000)).optional(),
      status: z.enum(["Active", "Inactive"]).optional(),
      managerId: str.optional(),
      performance: z.number().min(-20).max(20).optional(),
      reviewNote: z.string().max(3000).optional(),
    })
    .strict()
    .parse(req.body);
  await transaction(async (db) => {
    await db.query("SELECT id FROM legalflow.users WHERE id=$1 FOR UPDATE", [
      req.params.id,
    ]);
    const p = await profileAccess(db, req.user, req.params.id);
    const admin = req.user.role === "owner" || p.manager_id === req.user.id;
    assert(
      admin ||
        Object.keys(v).every((k) =>
          ["phone", "area", "onboarding"].includes(k),
        ),
      403,
      "Only office reviewers can change account status, manager or performance.",
    );
    if (v.managerId) {
      assert(
        req.user.role === "owner",
        403,
        "Ask the owner to change the attendance manager.",
      );
      assert(
        (
          await db.query(
            "SELECT 1 FROM legalflow.users WHERE id=$1 AND role IN ('owner','manager') AND status='Active'",
            [v.managerId],
          )
        ).rowCount,
        422,
        "Choose an active attendance manager.",
      );
    }
    if (v.status === "Inactive")
      assert(
        !(
          await db.query(
            "SELECT 1 FROM legalflow.task_time WHERE user_id=$1 AND ended_at IS NULL",
            [p.user_id],
          )
        ).rowCount,
        409,
        "This member still has an open clock. Ask them to clock out before deactivating the account.",
      );
    const { name, phone, status, managerId, ...data } = v;
    await db.query(
      "UPDATE legalflow.users SET name=COALESCE($2,name),phone=COALESCE($3,phone),status=COALESCE($4,status),updated_at=now() WHERE id=$1",
      [p.user_id, name ?? null, phone ?? null, status ?? null],
    );
    await db.query(
      "UPDATE legalflow.crew_profiles SET manager_id=COALESCE($2,manager_id),data=data||$3::jsonb,updated_at=now() WHERE user_id=$1",
      [p.user_id, managerId ?? null, JSON.stringify(data)],
    );
    await audit(db, req.user, p.user_id, "Crew profile updated", p.data, data);
  });
  res.json({ ok: true });
});
taskboard.post("/groups", async (req, res) => {
  assert(office(req.user), 403, "Only managers can save crew groups.");
  const v = z
    .object({ name: str, members: z.array(str).min(1).max(100), leadId: str })
    .parse(req.body);
  await transaction(async (db) => {
    for (const key of v.members) await profileAccess(db, req.user, key, true);
    assert(
      v.members.includes(v.leadId),
      422,
      "The group lead must be included in the selected members.",
    );
    await db.query(
      "INSERT INTO legalflow.crew_groups(id,name,manager_id,members,lead_id) VALUES($1,$2,$3,$4,$5)",
      [
        id(),
        v.name,
        req.user.id,
        JSON.stringify([...new Set(v.members)]),
        v.leadId,
      ],
    );
  });
  res.json({ ok: true });
});
async function saveJob(req, key) {
  const v = jobSchema.parse(req.body);
  return transaction(async (db) => {
    let old;
    if (key) old = await assignment(db, req.user, key, true);
    const c = (
      await db.query("SELECT * FROM legalflow.cases WHERE id=$1 FOR UPDATE", [
        v.caseId,
      ])
    ).rows[0];
    assert(
      c && manages(req.user, c),
      403,
      "Only the responsible case manager or owner can schedule this case.",
    );
    assert(
      !old || old.case_id === v.caseId,
      422,
      "An existing assignment cannot be moved to a different case. Create a new service instead.",
    );
    if (old && ["Completed", "Cancelled"].includes(v.status))
      assert(
        !(
          await db.query(
            "SELECT 1 FROM legalflow.task_time WHERE assignment_id=$1 AND ended_at IS NULL",
            [key],
          )
        ).rowCount,
        409,
        "A crew timer is still running. Ask the crew to finish case work before closing this service.",
      );
    if (old)
      assert(
        old.version === v.version,
        409,
        "Another user updated this assignment. Refresh before saving again.",
      );
    if (old)
      assert(
        !(
          await db.query(
            "SELECT 1 FROM legalflow.task_time WHERE assignment_id=$1 AND ended_at IS NULL",
            [key],
          )
        ).rowCount ||
          JSON.stringify(old.crew.slice().sort()) ===
            JSON.stringify([...new Set(v.crew)].sort()),
        409,
        "Finish active case timers before changing the assigned crew.",
      );
    for (const member of [...new Set(v.crew)]) {
      assert(
        (
          await db.query(
            "SELECT 1 FROM legalflow.users u JOIN legalflow.crew_profiles p ON p.user_id=u.id WHERE u.id=$1 AND u.status='Active' AND u.deleted_at IS NULL",
            [member],
          )
        ).rowCount,
        422,
        "Select active crew accounts.",
      );
    }
    assert(
      !v.crew.length || v.crew.includes(v.leadId),
      422,
      "Select a lead from the assigned crew.",
    );
    if (v.followCase) {
      assert(
        c.data.serviceDate,
        422,
        "Set the case service date first, or choose an assignment-only date.",
      );
      v.date = c.data.serviceDate;
      v.time = c.data.serviceTime || "09:00";
    }
    const { caseId, crew, version, ...data } = v;
    const target = key || id();
    if (key)
      await db.query(
        "UPDATE legalflow.task_assignments SET data=data||$2::jsonb,version=version+1,updated_at=now() WHERE id=$1",
        [key, JSON.stringify(data)],
      );
    else
      await db.query(
        "INSERT INTO legalflow.task_assignments(id,case_id,data) VALUES($1,$2,$3)",
        [target, caseId, data],
      );
    await db.query("DELETE FROM legalflow.task_crew WHERE assignment_id=$1", [
      target,
    ]);
    for (const m of [...new Set(crew)])
      await db.query(
        "INSERT INTO legalflow.task_crew(assignment_id,user_id) VALUES($1,$2)",
        [target, m],
      );
    await audit(db, req.user, target, "Assignment saved", old?.data, data);
    await activity(
      db,
      req.user,
      caseId,
      "Task Board assignment updated: " + v.title,
    );
    await notify(
      db,
      [...crew, c.manager_id],
      "task_assignment",
      "Assignment updated: " + v.title,
      "/task-board",
    );
    return target;
  });
}
taskboard.post("/assignments", async (req, res) =>
  res.json({ id: await saveJob(req) }),
);
taskboard.put("/assignments/:id", async (req, res) =>
  res.json({ id: await saveJob(req, req.params.id) }),
);
const chatStreams = new Set();
function signalChat(assignment, recipient) {
  for (const { user, response } of chatStreams) {
    if (recipient ? user.id === recipient :
      user.role === "owner" || user.id === assignment.manager_id || assignment.crew.includes(user.id)) {
      if (!response.writableNeedDrain) response.write("event: chat\ndata: 1\n\n");
    }
  }
}

taskboard.get("/chat/events", (req, res) => {
  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "private, no-cache, no-transform",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();
  const stream = { user: req.user, response: res };
  chatStreams.add(stream);
  res.write("event: chat\ndata: 1\n\n");
  const heartbeat = setInterval(() => {
    if (!res.writableNeedDrain) res.write(": heartbeat\n\n");
  }, 15000);
  const reconnect = setTimeout(() => res.end(), 120000);
  res.on("close", () => {
    clearInterval(heartbeat);
    clearTimeout(reconnect);
    chatStreams.delete(stream);
  });
});

taskboard.get("/chat/unread", async (req, res) => {
  const [condition, values] = scope(req.user);
  const user = "$" + (values.length + 1);
  const { rows } = await pool.query(
    `SELECT m.assignment_id AS id, COUNT(*)::int AS count
       FROM legalflow.task_messages m
       JOIN legalflow.task_assignments a ON a.id=m.assignment_id
       JOIN legalflow.cases c ON c.id=a.case_id
       LEFT JOIN legalflow.task_message_reads r ON r.assignment_id=a.id AND r.user_id=${user}
      WHERE ${condition}
        AND m.user_id<>${user} AND m.id>COALESCE(r.last_read_id,0)
        ${req.user.role === "crew" ? "AND EXISTS(SELECT 1 FROM legalflow.task_crew tc WHERE tc.assignment_id=a.id AND tc.user_id=$1)" : ""}
      GROUP BY m.assignment_id`,
    [...values, req.user.id],
  );
  res.set("Cache-Control", "private, no-store").json(Object.fromEntries(rows.map(row => [row.id, row.count])));
});

taskboard.post("/assignments/:id/messages/read", async (req, res) => {
  const { through } = z.object({
    through: z.string().regex(/^[1-9]\d{0,18}$/)
      .refine(value => value.length < 19 || value <= "9223372036854775807"),
  }).parse(req.body);
  await transaction(async db => {
    const a = await assignment(db, req.user, req.params.id);
    await db.query(
      `INSERT INTO legalflow.task_message_reads (assignment_id,user_id,last_read_id)
       SELECT assignment_id,$2,id FROM legalflow.task_messages WHERE assignment_id=$1 AND id=$3::bigint
       ON CONFLICT (assignment_id,user_id) DO UPDATE
       SET last_read_id=GREATEST(task_message_reads.last_read_id,EXCLUDED.last_read_id)`,
      [a.id, req.user.id, through],
    );
  });
  signalChat(null, req.user.id);
  res.json({ ok: true });
});

taskboard.get("/assignments/:id/messages", async (req, res) => {
  const before = z.string().regex(/^[1-9]\d{0,18}$/)
    .refine(value => value.length < 19 || value <= "9223372036854775807")
    .optional().parse(req.query.before);
  const result = await transaction(async db => {
    const a = await assignment(db, req.user, req.params.id);
    const { rows } = await db.query(
      `SELECT m.id::text, m.user_id AS "authorId", u.name AS "authorName",
              m.body, m.sent_at AS "sentAt"
         FROM legalflow.task_messages m JOIN legalflow.users u ON u.id=m.user_id
        WHERE m.assignment_id=$1 AND ($2::bigint IS NULL OR m.id<$2::bigint)
        ORDER BY m.id DESC LIMIT 51`,
      [a.id, before ?? null],
    );
    return { messages: rows.slice(0, 50).reverse(), hasOlder: rows.length > 50 };
  });
  res.set("Cache-Control", "private, no-store").json(result);
});

taskboard.post("/assignments/:id/messages", async (req, res) => {
  const { body, clientId } = z.object({
    body: z.string().trim().min(1).max(4000),
    clientId: z.string().uuid(),
  }).parse(req.body);
  const { message, audience } = await transaction(async db => {
    const a = await assignment(db, req.user, req.params.id);
    const { rows } = await db.query(
      `INSERT INTO legalflow.task_messages (assignment_id,user_id,client_id,body)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (assignment_id,user_id,client_id) DO UPDATE SET client_id=EXCLUDED.client_id
       RETURNING id::text, user_id AS "authorId", body, sent_at AS "sentAt"`,
      [a.id, req.user.id, clientId, body],
    );
    return { message: { ...rows[0], authorName: req.user.name }, audience: a };
  });
  signalChat(audience);
  res.set("Cache-Control", "private, no-store").json(message);
});

taskboard.post("/assignments/:id/update", async (req, res) => {
  const v = z
    .object({
      text: z.string().trim().min(1).max(5000),
      kind: z.enum(["office note", "progress update", "completion note"]).optional(),
      eta: time.optional(),
      checklist: z
        .array(z.object({ text: str, done: z.boolean() }))
        .max(50)
        .optional(),
      submit: z.boolean().optional(),
    })
    .parse(req.body);
  await transaction(async (db) => {
    const a = await assignment(db, req.user, req.params.id);
    const changes = {};
    if (v.eta) {
      changes.eta = v.eta;
      changes.etaBy = req.user.id;
    }
    if (v.checklist) {
      assert(
        v.checklist.length === (a.data.checklist || []).length &&
          v.checklist.every((x, i) => x.text === a.data.checklist[i].text),
        409,
        "The checklist changed. Refresh this assignment before updating it.",
      );
      changes.checklist = v.checklist;
    }
    if (v.submit) {
      assert(
        !["Completed", "Cancelled"].includes(a.data.status),
        409,
        "This service is already completed or cancelled. Ask the manager to reopen it.",
      );
      assert(
        !(
          await db.query(
            "SELECT 1 FROM legalflow.task_time WHERE assignment_id=$1 AND ended_at IS NULL",
            [a.id],
          )
        ).rowCount,
        409,
        "Finish the active case timer before submitting completed work.",
      );
      changes.reviewState = "Pending review";
    }
    if (!v.kind || Object.keys(changes).length) {
      await db.query(
        "UPDATE legalflow.task_assignments SET data=data||$2::jsonb,version=version+1,updated_at=now() WHERE id=$1",
        [a.id, JSON.stringify(changes)],
      );
    }
    const kind = v.kind ?? "crew update";
    await db.query(
      "INSERT INTO legalflow.task_updates(id,assignment_id,user_id,text,kind) VALUES($1,$2,$3,$4,$5)",
      [id(), a.id, req.user.id, v.text, kind],
    );
    await activity(db, req.user, a.case_id, v.text, kind);
    await notify(
      db,
      [a.manager_id, ...a.crew],
      "task_update",
      v.text.slice(0, 200),
      "/task-board",
    );
  });
  res.json({ ok: true });
});
taskboard.post("/assignments/:id/review", async (req, res) => {
  const v = z
    .object({ accept: z.boolean(), feedback: z.string().max(5000) })
    .parse(req.body);
  assert(
    v.accept || v.feedback.trim(),
    422,
    "Explain what the crew needs to change.",
  );
  await transaction(async (db) => {
    const a = await assignment(db, req.user, req.params.id, true);
    assert(
      a.data.reviewState === "Pending review",
      409,
      "This submission has already been reviewed. Refresh the assignment.",
    );
    const next = {
      reviewState: v.accept ? "Accepted" : "Changes requested",
      reviewFeedback: v.feedback,
      ...(v.accept ? { status: "Completed" } : {}),
    };
    await db.query(
      "UPDATE legalflow.task_assignments SET data=data||$2::jsonb,version=version+1 WHERE id=$1",
      [a.id, JSON.stringify(next)],
    );
    await audit(db, req.user, a.id, "Service review", a.data, next);
    await activity(
      db,
      req.user,
      a.case_id,
      (v.accept ? "Crew work accepted. " : "Changes requested: ") + v.feedback,
    );
    await notify(
      db,
      a.crew,
      "task_review",
      v.accept ? "Your work was accepted." : "Changes requested: " + v.feedback,
      "/task-board",
    );
  });
  res.json({ ok: true });
});
// Serialise every clock operation for one worker across web/mobile/API instances.
taskboard.post("/clock", async (req, res) => {
  const v = z
    .object({
      action: z.enum([
        "day-start",
        "case-start",
        "break",
        "resume",
        "case-finish",
        "day-finish",
      ]),
      assignmentId: str.optional(),
      confirm: z.boolean().optional(),
    })
    .parse(req.body);
  assert(
    req.user.role === "crew",
    403,
    "Only crew members can operate their own work clocks.",
  );
  await transaction(async (db) => {
    const worker = (
      await db.query(
        "SELECT status FROM legalflow.users WHERE id=$1 FOR UPDATE",
        [req.user.id],
      )
    ).rows[0];
    assert(
      worker?.status === "Active",
      403,
      "This crew account has been deactivated. Contact the office.",
    );
    const now = (
      await db.query("SELECT clock_timestamp() AS t")
    ).rows[0].t.toISOString();
    const rows = (
      await db.query(
        "SELECT * FROM legalflow.task_time WHERE user_id=$1 AND ended_at IS NULL FOR UPDATE",
        [req.user.id],
      )
    ).rows;
    let day = rows.find((t) => !t.assignment_id),
      job = rows.find((t) => t.assignment_id);
    const create = async (assignmentId) =>
      db.query(
        "INSERT INTO legalflow.task_time(id,user_id,assignment_id,started_at) VALUES($1,$2,$3,$4)",
        [id(), req.user.id, assignmentId, now],
      );
    const close = async (t) => {
      const breaks = [...t.breaks];
      if (t.break_started_at)
        breaks.push({
          start: new Date(t.break_started_at).toISOString(),
          end: now,
        });
      await db.query(
        "UPDATE legalflow.task_time SET ended_at=$2,breaks=$3,break_started_at=NULL,status='Pending' WHERE id=$1",
        [t.id, now, JSON.stringify(breaks)],
      );
    };
    if (v.action === "day-start") {
      assert(
        !day,
        409,
        "Your day clock is already running. Refresh the timer.",
      );
      await create(null);
    }
    if (v.action === "case-start") {
      assert(
        v.assignmentId,
        422,
        "Choose an assignment before starting case time.",
      );
      const a = await assignment(db, req.user, v.assignmentId);
      assert(
        a.crew.includes(req.user.id),
        403,
        "You must be assigned to this service to start its timer.",
      );
      assert(
        a.data.reviewState !== "Pending review",
        409,
        "This work is awaiting manager review. Wait for feedback before restarting its timer.",
      );
      assert(
        !["Completed", "Cancelled"].includes(a.data.status),
        409,
        "The service is closed. Ask the case manager to reopen it before recording time.",
      );
      assert(
        !job,
        409,
        "Another case timer is running. Finish it before starting a new case.",
      );
      assert(
        !day?.break_started_at,
        409,
        "Resume your working day before starting case work.",
      );
      if (!day) await create(null);
      await create(a.id);
    }
    if (["break", "resume"].includes(v.action)) {
      assert(day, 409, "Clock in before recording a break.");
      for (const t of [day, job].filter(Boolean)) {
        if (v.action === "break") {
          assert(!t.break_started_at, 409, "Your break is already running.");
          await db.query(
            "UPDATE legalflow.task_time SET break_started_at=$2 WHERE id=$1",
            [t.id, now],
          );
        } else {
          assert(
            t.break_started_at,
            409,
            "No break is running. Refresh the timers.",
          );
          await db.query(
            "UPDATE legalflow.task_time SET breaks=$2,break_started_at=NULL WHERE id=$1",
            [
              t.id,
              JSON.stringify([
                ...t.breaks,
                { start: new Date(t.break_started_at).toISOString(), end: now },
              ]),
            ],
          );
        }
      }
    }
    if (v.action === "case-finish") {
      assert(job, 409, "No case timer is running.");
      await close(job);
    }
    if (v.action === "day-finish") {
      assert(day, 409, "Your day clock is already closed.");
      assert(
        !job || v.confirm,
        409,
        "A case timer is still running. Confirm Finish case and clock out to close both clocks.",
      );
      if (job) await close(job);
      await close(day);
    }
    await audit(db, req.user, req.user.id, "Clock: " + v.action, null, {
      at: now,
      assignmentId: v.assignmentId,
    });
  });
  res.json({ ok: true });
});
taskboard.post("/time/:id/review", async (req, res) => {
  await transaction(async (db) => {
    let t = (
      await db.query("SELECT * FROM legalflow.task_time WHERE id=$1", [
        req.params.id,
      ])
    ).rows[0];
    assert(t, 404, "Time record not found.");
    await db.query("SELECT id FROM legalflow.users WHERE id=$1 FOR UPDATE", [
      t.user_id,
    ]);
    t = (
      await db.query(
        "SELECT * FROM legalflow.task_time WHERE id=$1 FOR UPDATE",
        [t.id],
      )
    ).rows[0];
    if (t.assignment_id) await assignment(db, req.user, t.assignment_id, true);
    else await profileAccess(db, req.user, t.user_id, true);
    assert(
      t.ended_at,
      409,
      "This clock is still running. Ask the member to clock out first.",
    );
    assert(
      t.status !== "Approved",
      409,
      "These hours have already been approved. Refresh the report.",
    );
    if (!t.assignment_id) {
      const cases = (
        await db.query(
          "SELECT * FROM legalflow.task_time WHERE user_id=$1 AND assignment_id IS NOT NULL AND started_at<$3 AND COALESCE(ended_at,now())>$2 ORDER BY started_at",
          [t.user_id, t.started_at, t.ended_at],
        )
      ).rows;
      assert(
        cases.every((c) => c.status === "Approved"),
        409,
        "Some case hours still need their case manager’s approval. Review Case hours first, then approve this day.",
      );
      assert(
        cases.every(
          (c) => c.started_at >= t.started_at && c.ended_at <= t.ended_at,
        ),
        409,
        "Case time falls outside this day. Correct the clock boundaries before approving.",
      );
      assert(
        cases.every((c, i) => !i || cases[i - 1].ended_at <= c.started_at),
        409,
        "Case time entries overlap. Correct the overlapping entries before approval.",
      );
      assert(
        cases.reduce((sum, c) => sum + netHours(c), 0) <= netHours(t) + 0.0001,
        409,
        "Case hours exceed the day’s working hours. Check break times and correct the records.",
      );
      const overlap = await db.query(
        "SELECT 1 FROM legalflow.task_time WHERE user_id=$1 AND assignment_id IS NULL AND id<>$4 AND started_at<$3 AND COALESCE(ended_at,now())>$2",
        [t.user_id, t.started_at, t.ended_at, t.id],
      );
      assert(
        !overlap.rowCount,
        409,
        "Two attendance records overlap. Correct them before approval.",
      );
    }
    await db.query(
      "UPDATE legalflow.task_time SET status='Approved',reviewed_by=$2,reviewed_at=now() WHERE id=$1",
      [t.id, req.user.id],
    );
    await audit(db, req.user, t.id, "Time approved", t, { status: "Approved" });
  });
  res.json({ ok: true });
});
taskboard.patch("/time/:id", async (req, res) => {
  const v = z
    .object({
      start: z.string().datetime(),
      end: z.string().datetime(),
      breaks: z
        .array(
          z.object({
            start: z.string().datetime(),
            end: z.string().datetime(),
          }),
        )
        .max(50),
      reason: z.string().trim().min(3).max(1000),
    })
    .parse(req.body);
  assert(
    Date.parse(v.end) > Date.parse(v.start),
    422,
    "Finish time must be later than start time.",
  );
  const intervals = v.breaks
    .slice()
    .sort((a, b) => a.start.localeCompare(b.start));
  assert(
    intervals.every(
      (b, i) =>
        b.start >= v.start &&
        b.end <= v.end &&
        b.start < b.end &&
        (!i || intervals[i - 1].end <= b.start),
    ),
    422,
    "Breaks must be inside the shift and must not overlap.",
  );
  await transaction(async (db) => {
    let t = (
      await db.query("SELECT * FROM legalflow.task_time WHERE id=$1", [
        req.params.id,
      ])
    ).rows[0];
    assert(t, 404, "Time record not found.");
    await db.query("SELECT id FROM legalflow.users WHERE id=$1 FOR UPDATE", [
      t.user_id,
    ]);
    t = (
      await db.query(
        "SELECT * FROM legalflow.task_time WHERE id=$1 FOR UPDATE",
        [t.id],
      )
    ).rows[0];
    if (t.assignment_id) await assignment(db, req.user, t.assignment_id, true);
    else await profileAccess(db, req.user, t.user_id, true);
    assert(t.ended_at, 409, "Finish the running timer before correcting it.");
    await db.query(
      "UPDATE legalflow.task_time SET started_at=$2,ended_at=$3,breaks=$4,status='Pending',reviewed_by=NULL,reviewed_at=NULL WHERE id=$1",
      [t.id, v.start, v.end, JSON.stringify(intervals)],
    );
    if (t.assignment_id)
      await db.query(
        "UPDATE legalflow.task_time SET status='Pending',reviewed_by=NULL,reviewed_at=NULL WHERE user_id=$1 AND assignment_id IS NULL AND (started_at<$3 AND ended_at>$2 OR started_at<$5 AND ended_at>$4)",
        [t.user_id, t.started_at, t.ended_at, v.start, v.end],
      );
    await audit(db, req.user, t.id, "Correction: " + v.reason, t, v);
  });
  res.json({ ok: true });
});
taskboard.post("/incidents", async (req, res) => {
  const v = z
    .object({ crewId: str, text: z.string().trim().min(3).max(10000) })
    .parse(req.body);
  await transaction(async (db) => {
    await profileAccess(db, req.user, v.crewId, true);
    await db.query(
      "INSERT INTO legalflow.task_incidents(id,crew_id,created_by,text) VALUES($1,$2,$3,$4)",
      [id(), v.crewId, req.user.id, v.text],
    );
    await audit(db, req.user, v.crewId, "Incident recorded", null, {
      text: v.text,
    });
  });
  res.json({ ok: true });
});
taskboard.get("/audit/:id", async (req, res) => {
  const record = req.params.id;
  await transaction(async (db) => {
    let t = (
      await db.query("SELECT * FROM legalflow.task_time WHERE id=$1", [record])
    ).rows[0];
    if (t) {
      if (t.assignment_id)
        await assignment(db, req.user, t.assignment_id, true);
      else await profileAccess(db, req.user, t.user_id, true);
    } else await profileAccess(db, req.user, record, true);
    const rows = (
      await db.query(
        "SELECT a.*,u.name FROM legalflow.task_audit a JOIN legalflow.users u ON u.id=a.user_id WHERE record_id=$1 ORDER BY at DESC LIMIT 100",
        [record],
      )
    ).rows;
    res.json(rows);
  });
});
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 1 },
});
const allowed = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/heic",
  "image/heif",
  "image/avif",
  "application/pdf",
  "video/mp4",
  "video/quicktime",
  "audio/mpeg",
  "audio/mp4",
  "audio/wav",
  "audio/aac",
  "audio/ogg",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "text/plain",
  "text/csv",
]);
taskboard.post("/files", upload.single("file"), async (req, res) => {
  assert(req.file, 422, "Choose a file to upload.");
  const v = z
    .object({ assignmentId: str.optional(), profileId: str.optional() })
    .refine(
      (x) => !!x.assignmentId !== !!x.profileId,
      "Choose an assignment or crew profile.",
    )
    .parse(req.body);
  const sniff = await fileTypeFromBuffer(req.file.buffer).catch(() => null);
  let mime = sniff?.mime;
  if (
    !sniff &&
    /\.(txt|csv)$/i.test(req.file.originalname) &&
    !req.file.buffer.includes(0)
  )
    mime = /\.csv$/i.test(req.file.originalname) ? "text/csv" : "text/plain";
  assert(
    allowed.has(mime),
    422,
    "Choose an image, PDF, MP4/MOV, MP3/M4A/WAV/AAC/OGG, Word, Excel, TXT or CSV file (up to 25 MB).",
  );
  let key = id(),
    path = "",
    caseId = null,
    complete = false;
  const hash = createHash("sha256").update(req.file.buffer).digest("hex");
  await transaction(async (db) => {
    if (v.assignmentId) {
      const a = await assignment(db, req.user, v.assignmentId);
      caseId = a.case_id;
    } else await profileAccess(db, req.user, v.profileId);
    await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
      (v.assignmentId || v.profileId) + ":" + hash,
    ]);
    const existing = (
      await db.query(
        "SELECT * FROM legalflow.task_files WHERE (assignment_id=$1 OR profile_id=$2) AND upload_hash=$3 AND state<>'deleted' FOR UPDATE",
        [v.assignmentId || null, v.profileId || null, hash],
      )
    ).rows[0];
    if (existing) {
      key = existing.id;
      path = existing.dropbox_path;
      complete = existing.state === "ready";
      return;
    }
    path =
      env.DROPBOX_ROOT.replace(/\/$/, "") +
      "/taskboard/" +
      key +
      "/" +
      req.file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 180);
    await db.query(
      "INSERT INTO legalflow.task_files(id,assignment_id,profile_id,name,mime,bytes,dropbox_path,upload_hash,uploaded_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [
        key,
        v.assignmentId || null,
        v.profileId || null,
        req.file.originalname.slice(0, 240),
        mime,
        req.file.size,
        path,
        hash,
        req.user.id,
      ],
    );
  });
  if (complete) return res.json({ id: key, alreadyUploaded: true });
  // This path is reserved by the server for these exact bytes, so interrupted uploads are safely resumable.
  await dropbox.uploadReservedFile(path, req.file.buffer);
  await transaction(async (db) => {
    const reserved = (
      await db.query(
        "SELECT * FROM legalflow.task_files WHERE id=$1 FOR UPDATE",
        [key],
      )
    ).rows[0];
    if (reserved.state === "ready") return;
    if (v.assignmentId) await assignment(db, req.user, v.assignmentId);
    else await profileAccess(db, req.user, v.profileId);
    if (caseId) {
      await db.query(
        "INSERT INTO legalflow.documents(id,case_id,name,mime,bytes,kind,dropbox_path,uploaded_by,state,approval) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'ready','pending')",
        [
          key,
          caseId,
          req.file.originalname.slice(0, 240),
          mime,
          req.file.size,
          mime.startsWith("image/")
            ? "image"
            : mime.startsWith("video/")
              ? "video"
              : "other",
          path,
          req.user.id,
        ],
      );
      await activity(
        db,
        req.user,
        caseId,
        "Crew evidence uploaded: " + req.file.originalname,
      );
      const a = await assignment(db, req.user, v.assignmentId);
      await notify(
        db,
        [a.manager_id],
        "task_evidence",
        "New crew evidence awaits review.",
        "/task-board",
      );
    }
    await db.query(
      "UPDATE legalflow.task_files SET state='ready',document_id=$2 WHERE id=$1",
      [key, caseId ? key : null],
    );
  });
  res.status(201).json({ id: key });
});
taskboard.get("/files/:id", async (req, res) => {
  const f = (
    await pool.query(
      "SELECT * FROM legalflow.task_files WHERE id=$1 AND state='ready'",
      [req.params.id],
    )
  ).rows[0];
  assert(f, 404, "File not found.");
  await transaction(async (db) => {
    if (f.assignment_id) await assignment(db, req.user, f.assignment_id);
    else await profileAccess(db, req.user, f.profile_id);
  });
  const data = await dropbox.downloadFile(f.dropbox_path);
  res.setHeader("Content-Type", f.mime);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`,
  );
  await pipeline(Readable.fromWeb(data), res);
});
// Assignment/profile galleries are fetched on demand, not limited by the dashboard snapshot.
taskboard.get("/files", async (req, res) => {
  const v = z
    .object({
      assignmentId: str.optional(),
      profileId: str.optional(),
      offset: z.coerce.number().int().min(0).max(100000).default(0),
    })
    .refine((v) => !!v.assignmentId !== !!v.profileId)
    .parse(req.query);
  await transaction(async (db) => {
    if (v.assignmentId) await assignment(db, req.user, v.assignmentId);
    else await profileAccess(db, req.user, v.profileId);
    const column = v.assignmentId ? "assignment_id" : "profile_id",
      key = v.assignmentId || v.profileId;
    const count = (
      await db.query(
        `SELECT count(*)::int AS total FROM legalflow.task_files WHERE ${column}=$1 AND state='ready'`,
        [key],
      )
    ).rows[0].total;
    const rows = (
      await db.query(
        `SELECT id,assignment_id,profile_id,name,mime,bytes,at FROM legalflow.task_files WHERE ${column}=$1 AND state='ready' ORDER BY at DESC,id DESC LIMIT 60 OFFSET $2`,
        [key, v.offset],
      )
    ).rows;
    res.json({
      files: rows,
      total: count,
      nextOffset:
        v.offset + rows.length < count ? v.offset + rows.length : null,
    });
  });
});
