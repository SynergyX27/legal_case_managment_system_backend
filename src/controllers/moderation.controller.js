import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as dropbox from "../services/dropbox.service.js";
import { notify } from "../models/audit.model.js";
import { Router } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { pool, transaction } from "../config/database.js";
import { assert } from "../utils/errors.js";
import { can, canMessage, isSuper } from "../services/access.service.js";
import { findUser } from "../models/user.model.js";
import { contacts, officeMembers } from "../taskboard/office-chat.js";
import { allowed as propertyAccess } from "../taskboard/private-chat.js";
import { authorizeConversation } from "./chat.controller.js";
import {
  termsStatus,
  acceptTerms,
  pairLock,
} from "../services/moderation.service.js";

export const moderationRouter = Router();
const id = z.string().trim().min(1).max(200);
const source = z.object({ kind: z.enum(["message", "property_message"]), id });
const reason = z.enum([
  "harassment",
  "hate",
  "threat",
  "sexual",
  "spam",
  "privacy",
  "other",
]);
const reviewer = (u) =>
  !!u && ["owner", "manager"].includes(u.role) && can(u, "moderation.manage");
const requireReviewer = (u) =>
  assert(reviewer(u), 403, "Content moderation permission required.");
const taskAccess = (u) =>
  ["owner", "manager", "crew"].includes(u.role) &&
  (u.role !== "manager" ||
    can(u, "cases.details") ||
    can(u, "taskboard.create") ||
    can(u, "taskboard.edit")) &&
  (u.role !== "owner" ||
    isSuper(u) ||
    can(u, "taskboard.create") ||
    can(u, "taskboard.edit") ||
    ["crew.create", "crew.edit", "crew.delete"].some((k) => can(u, k)));

async function canOfficeContact(db, u, target) {
  if (u.role === "crew")
    return (await contacts(db, u)).some((p) => p.id === target);
  if (["owner", "manager"].includes(u.role) && taskAccess(u))
    return (await officeMembers(db, u, target)).some((p) => p.id === target);
  return false;
}
async function contact(db, u, target) {
  assert(target !== u.id, 422, "Choose another user.");
  const other = await findUser(target, db);
  if (!other) return false;
  if (await canOfficeContact(db, u, target)) return true;
  if (u.role === "crew" || other.role === "crew") {
    if (!taskAccess(u)) return false;
    // Property contact pairs: assigned case manager ↔ member; assigned lead ↔ granted member.
    return !!(
      await db.query(
        `SELECT 1 FROM legalflow.task_assignments a LEFT JOIN legalflow.cases c ON c.id=a.case_id
   JOIN legalflow.task_crew tc ON tc.assignment_id=a.id
   WHERE (tc.user_id=$1 AND coalesce(c.manager_id,a.standalone_manager_id)=$2)
    OR (tc.user_id=$2 AND coalesce(c.manager_id,a.standalone_manager_id)=$1)
    OR (tc.user_id=$2 AND a.data->>'leadId'=$1 AND a.data->'chatGrants'->($1::text) ? $2 AND EXISTS(SELECT 1 FROM legalflow.task_crew lc WHERE lc.assignment_id=a.id AND lc.user_id=$1))
    OR (tc.user_id=$1 AND a.data->>'leadId'=$2 AND a.data->'chatGrants'->($2::text) ? $1 AND EXISTS(SELECT 1 FROM legalflow.task_crew lc WHERE lc.assignment_id=a.id AND lc.user_id=$2))
   LIMIT 1`,
        [u.id, target],
      )
    ).rowCount;
  }
  const cases = (
    await db.query(
      "SELECT client_id,staff_id,manager_id,workspace_id,data FROM legalflow.cases WHERE client_id=$1 OR client_id=$2",
      [u.client_id, other.client_id],
    )
  ).rows;
  return canMessage(u, other, cases);
}
async function readEvidence(db, u, s, { allowBlocked = false } = {}) {
  let m;
  if (s.kind === "message") {
    m = (
      await db.query(
        `SELECT m.id,m.user_id,m.conversation_id AS context,m.text AS body,m.at,m.moderated_at,
   (SELECT json_build_object('name',f.name,'mime',f.mime,'bytes',f.bytes) FROM legalflow.office_message_attachments f WHERE f.message_id=m.id) AS attachment
   FROM legalflow.messages m JOIN legalflow.conversation_members cm ON cm.conversation_id=m.conversation_id AND cm.user_id=$2 WHERE m.id=$1`,
        [s.id, u.id],
      )
    ).rows[0];
    assert(m, 404, "Message not found.");
    const other = (
      await db.query(
        "SELECT user_id FROM legalflow.conversation_members WHERE conversation_id=$1 AND user_id<>$2",
        [m.context, u.id],
      )
    ).rows;
    assert(other.length === 1, 404, "Message not found.");
    if (!(await canOfficeContact(db, u, other[0].user_id))) {
      // The direct-message path applies the same current conversation authorization.
      await authorizeConversation({ user: u, params: { id: m.context } }, db);
    }
  } else {
    assert(/^[1-9]\d{0,17}$/.test(s.id), 422, "Invalid property message.");
    m = (
      await db.query(
        `SELECT m.id::text,m.user_id,m.assignment_id AS context,m.member_id,m.body,m.sent_at AS at,m.moderated_at,
   (SELECT json_build_object('name',f.name,'mime',f.mime,'bytes',f.bytes) FROM legalflow.task_message_attachments f WHERE f.message_id=m.id) AS attachment
   FROM legalflow.task_messages m WHERE m.id=$1::bigint AND m.member_id IS NOT NULL`,
        [s.id],
      )
    ).rows[0];
    assert(m && taskAccess(u), 404, "Message not found.");
    await propertyAccess(db, {
      user: u,
      params: { id: m.context, member: m.member_id },
    });
  }
  assert(m.user_id !== u.id, 422, "You cannot report your own message.");
  // A user can report a previously seen message after blocking its sender, but
  // never read its contents through this API. Evidence is restricted to reviewers.
  if (!allowBlocked)
    assert(!m.moderated_at, 404, "Message is no longer available.");
  return m;
}
async function validateTarget(db, u, target, s) {
  assert(target !== u.id, 422, "Choose another user.");
  if (s) {
    const m = await readEvidence(db, u, s, { allowBlocked: true });
    assert(
      m.user_id === target,
      403,
      "This user is not the author of the selected message.",
    );
    return;
  }
  assert(
    await contact(db, u, target),
    403,
    "This user is not an available contact.",
  );
}
moderationRouter.get("/terms", async (req, res) =>
  res.json(await termsStatus(pool, req.user.id)),
);
moderationRouter.post("/terms", async (req, res) => {
  const v = z
    .object({ version: id, accepted: z.literal(true) })
    .parse(req.body);
  await acceptTerms(pool, req.user.id, v.version);
  res.json(await termsStatus(pool, req.user.id));
});
moderationRouter.get("/blocks", async (req, res) => {
  const { rows } = await pool.query(
    `SELECT b.blocked_id AS id,u.name,b.created_at AS "createdAt" FROM legalflow.content_user_blocks b
 JOIN legalflow.users u ON u.id=b.blocked_id WHERE b.blocker_id=$1 ORDER BY b.created_at DESC`,
    [req.user.id],
  );
  res.json(rows);
});
moderationRouter.post("/blocks", async (req, res) => {
  const v = z.object({ userId: id, source: source.optional() }).parse(req.body);
  await transaction(async (db) => {
    await validateTarget(db, req.user, v.userId, v.source);
    await pairLock(db, req.user.id, v.userId);
    await db.query(
      "INSERT INTO legalflow.content_user_blocks(blocker_id,blocked_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
      [req.user.id, v.userId],
    );
  });
  res.status(201).json({ ok: true });
});
moderationRouter.delete("/blocks/:id", async (req, res) => {
  await transaction(async (db) => {
    const target = id.parse(req.params.id);
    await pairLock(db, req.user.id, target);
    await db.query(
      "DELETE FROM legalflow.content_user_blocks WHERE blocker_id=$1 AND blocked_id=$2",
      [req.user.id, target],
    );
  });
  res.json({ ok: true });
});
moderationRouter.get("/reports/mine", async (req, res) => {
  const { rows } = await pool.query(
    "SELECT id,kind,reason,status,created_at FROM legalflow.content_reports WHERE reporter_id=$1 ORDER BY created_at DESC LIMIT 100",
    [req.user.id],
  );
  res.json(rows);
});
moderationRouter.post("/reports", async (req, res) => {
  const v = z
    .object({
      kind: z.enum(["user", "message", "property_message"]),
      targetId: id,
      source: source.optional(),
      reason,
      details: z.string().trim().max(2000).default(""),
    })
    .parse(req.body);
  assert(
    v.reason !== "other" || v.details.length > 0,
    422,
    "Explain why you are reporting this content.",
  );
  const report = await transaction(async (db) => {
    // Serialize reports by reporter to prevent duplicate/open-report and rate-limit races.
    await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
      "content-report:" + req.user.id,
    ]);
    let target = v.targetId,
      context = null,
      evidence = {};
    if (v.kind === "user") {
      await validateTarget(db, req.user, target, v.source);
    } else {
      const msg = await readEvidence(
        db,
        req.user,
        { kind: v.kind, id: v.targetId },
        { allowBlocked: true },
      );
      target = msg.user_id;
      context = msg.context;
      evidence = {
        body: msg.body,
        at: msg.at,
        attachment: msg.attachment,
        memberId: msg.member_id,
      };
    }
    const duplicate = (
      await db.query(
        "SELECT id,status FROM legalflow.content_reports WHERE reporter_id=$1 AND kind=$2 AND content_id=$3 AND status IN ('pending','in_review')",
        [req.user.id, v.kind, v.targetId],
      )
    ).rows[0];
    if (duplicate) return duplicate;
    const {
      rows: [{ count }],
    } = await db.query(
      "SELECT count(*)::int AS count FROM legalflow.content_reports WHERE reporter_id=$1 AND created_at>now()-interval '1 day'",
      [req.user.id],
    );
    assert(
      count < 30,
      429,
      "You have reached the daily reporting limit. Contact your office for urgent assistance.",
    );
    const rid = randomUUID();
    await db.query(
      "INSERT INTO legalflow.content_reports(id,reporter_id,reported_user_id,kind,content_id,context_id,reason,details,evidence) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [
        rid,
        req.user.id,
        target,
        v.kind,
        v.targetId,
        context,
        v.reason,
        v.details,
        JSON.stringify(evidence),
      ],
    );
    await db.query(
      "INSERT INTO legalflow.content_report_events(report_id,actor_id,status) VALUES($1,$2,'pending')",
      [rid, req.user.id],
    );
    const candidates = (
      await db.query(
        "SELECT id FROM legalflow.users WHERE role IN ('owner','manager') AND status='Active' AND deleted_at IS NULL AND id<>$1 AND id<>$2",
        [req.user.id, target],
      )
    ).rows;
    const recipients = [];
    for (const candidate of candidates) {
      if (reviewer(await findUser(candidate.id, db)))
        recipients.push(candidate.id);
    }
    await notify(
      db,
      recipients,
      "content_report",
      "A confidential content report is awaiting review.",
      "/settings?section=safety",
    );
    return { id: rid, status: "pending" };
  });
  res.status(201).json(report);
});
moderationRouter.get("/reports", async (req, res) => {
  requireReviewer(req.user);
  const status = z
    .enum(["all", "pending", "in_review", "resolved", "dismissed"])
    .default("pending")
    .parse(req.query.status);
  const limit = z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .default(50)
    .parse(req.query.limit);
  const offset = z.coerce
    .number()
    .int()
    .min(0)
    .max(100000)
    .default(0)
    .parse(req.query.offset);
  const { rows } = await pool.query(
    `SELECT r.*,a.name AS reporter_name,b.name AS reported_name,c.name AS reviewer_name,
 (SELECT coalesce(json_agg(json_build_object('status',e.status,'action',e.action,'note',e.note,'at',e.created_at,'actor',u.name) ORDER BY e.id),'[]'::json) FROM legalflow.content_report_events e JOIN legalflow.users u ON u.id=e.actor_id WHERE e.report_id=r.id) AS history
 FROM legalflow.content_reports r JOIN legalflow.users a ON a.id=r.reporter_id JOIN legalflow.users b ON b.id=r.reported_user_id LEFT JOIN legalflow.users c ON c.id=r.reviewer_id
 WHERE ($1='all' OR r.status=$1) AND r.reported_user_id<>$4 AND r.reporter_id<>$4 ORDER BY r.created_at DESC,r.id DESC LIMIT $2 OFFSET $3`,
    [status, limit + 1, offset, req.user.id],
  );
  res.json({ items: rows.slice(0, limit), hasMore: rows.length > limit });
});
moderationRouter.get("/reports/:id/attachment", async (req, res) => {
  requireReviewer(req.user);
  const rid = z.string().uuid().parse(req.params.id);
  const report = (
    await pool.query(
      "SELECT * FROM legalflow.content_reports WHERE id=$1 AND reported_user_id<>$2 AND reporter_id<>$2",
      [rid, req.user.id],
    )
  ).rows[0];
  assert(
    report && report.kind !== "user" && report.evidence?.attachment,
    404,
    "Reported attachment not found.",
  );
  const f =
    report.kind === "message"
      ? (
          await pool.query(
            "SELECT * FROM legalflow.office_message_attachments WHERE message_id=$1",
            [report.content_id],
          )
        ).rows[0]
      : (
          await pool.query(
            "SELECT * FROM legalflow.task_message_attachments WHERE message_id=$1::bigint",
            [report.content_id],
          )
        ).rows[0];
  assert(f, 404, "Reported attachment no longer available.");
  const stream = await dropbox.downloadFile(f.dropbox_path);
  res.setHeader("Content-Type", f.mime);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader(
    "Content-Disposition",
    "attachment; filename*=UTF-8''" + encodeURIComponent(f.name),
  );
  await pipeline(Readable.fromWeb(stream), res);
});
moderationRouter.patch("/reports/:id", async (req, res) => {
  requireReviewer(req.user);
  const rid = z.string().uuid().parse(req.params.id);
  const v = z
    .object({
      status: z.enum(["in_review", "resolved", "dismissed"]),
      action: z.enum(["none", "hide_message"]).default("none"),
      note: z.string().trim().min(3).max(2000),
    })
    .parse(req.body);
  await transaction(async (db) => {
    const r = (
      await db.query(
        "SELECT * FROM legalflow.content_reports WHERE id=$1 FOR UPDATE",
        [rid],
      )
    ).rows[0];
    assert(r, 404, "Report not found.");
    assert(
      !["resolved", "dismissed"].includes(r.status),
      409,
      "This report has already been closed.",
    );
    assert(
      r.reported_user_id !== req.user.id && r.reporter_id !== req.user.id,
      403,
      "You cannot moderate a report you filed or a report about yourself.",
    );
    assert(
      v.action === "none" || (v.status === "resolved" && r.kind !== "user"),
      422,
      "Message removal is available when resolving a message report.",
    );
    if (v.action === "hide_message") {
      const table = r.kind === "message" ? "messages" : "task_messages";
      await db.query(
        `UPDATE legalflow.${table} SET moderated_at=coalesce(moderated_at,now()) WHERE id::text=$1 AND user_id=$2`,
        [r.content_id, r.reported_user_id],
      );
    }
    await db.query(
      "UPDATE legalflow.content_reports SET status=$2,action=$3,reviewer_id=$4,review_note=$5,reviewed_at=now() WHERE id=$1",
      [rid, v.status, v.action, req.user.id, v.note],
    );
    await db.query(
      "INSERT INTO legalflow.content_report_events(report_id,actor_id,status,action,note) VALUES($1,$2,$3,$4,$5)",
      [rid, req.user.id, v.status, v.action, v.note],
    );
  });
  res.json({ ok: true });
});
