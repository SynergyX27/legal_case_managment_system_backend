import { randomUUID, randomBytes } from "node:crypto";
import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { pool, transaction } from "../config/database.js";
import { findIdentity, findUser } from "../models/user.model.js";
import { verifyPassword } from "../services/password.service.js";
import { isSuper } from "../services/access.service.js";
import { authThrottle } from "../middleware/auth.js";
import { assert } from "../utils/errors.js";
import { audit } from "../models/audit.model.js";

const password = z.string().min(1).max(128);
const confirmed = z.literal(true);
const dummy = "scrypt$00000000000000000000000000000000$" + "00".repeat(64);
const limiter = rateLimit({
  windowMs: 15 * 60000,
  limit: 10,
  standardHeaders: "draft-8",
  legacyHeaders: false,
});
const selfLimit = rateLimit({
  windowMs: 15 * 60000,
  limit: 15,
  standardHeaders: "draft-8",
  legacyHeaders: false,
});
const owner = (u) =>
  assert(
    isSuper(u) && u.status === "Active",
    403,
    "Super Admin access required",
  );

async function enqueue(user, verified, expectedHash = null) {
  return transaction(async (db) => {
    const current = (
      await db.query("SELECT * FROM legalflow.users WHERE id=$1 FOR UPDATE", [
        user.id,
      ])
    ).rows[0];
    assert(
      current &&
        !current.account_erased_at &&
        (!verified || current.password_hash === expectedHash),
      409,
      "Account changed. Try again.",
    );
    const existing = (
      await db.query(
        "SELECT * FROM legalflow.account_deletion_requests WHERE user_id=$1 AND status='pending' FOR UPDATE",
        [user.id],
      )
    ).rows[0];
    if (existing) {
      if (verified && !existing.verified_at)
        await db.query(
          "UPDATE legalflow.account_deletion_requests SET verified_at=now(),verification_method='password' WHERE id=$1",
          [existing.id],
        );
      return existing.id;
    }
    const id = randomUUID();
    await db.query(
      "INSERT INTO legalflow.account_deletion_requests(id,user_id,verified_at,verification_method) VALUES($1,$2,CASE WHEN $3 THEN now() END,CASE WHEN $3 THEN 'password' END)",
      [id, user.id, verified],
    );
    await db.query(
      "INSERT INTO legalflow.notifications(id,user_id,kind,text,link) SELECT $1||id,id,'account_deletion','A new account deletion request needs review.','/settings?section=deletion' FROM legalflow.users WHERE role='owner' AND (role_profile IS NULL OR role_profile='super_admin') AND status='Active' AND deleted_at IS NULL",
      [id],
    );
    return id;
  });
}
const policyKey = "account_deletion_retention_policy";
async function getPolicy() {
  return (
    (
      await pool.query("SELECT value FROM legalflow.settings WHERE key=$1", [
        policyKey,
      ])
    ).rows[0]?.value || ""
  );
}
export const publicDeletionRouter = Router();
publicDeletionRouter.get("/policy", async (req, res) =>
  res.json({ retention: await getPolicy() }),
);
// These public endpoints authenticate the action, not a browser session. No
// account identifiers or secrets are returned by the manual fallback.
publicDeletionRouter.post(
  "/request",
  limiter,
  authThrottle(8),
  async (req, res) => {
    const v = z
      .object({
        identity: z.string().trim().min(1).max(254),
        password,
        confirm: confirmed,
      })
      .parse(req.body);
    const user = await findIdentity(v.identity);
    const valid = await verifyPassword(
      v.password,
      user?.password_hash || dummy,
    );
    assert(
      valid && user && !user.account_erased_at,
      400,
      "Email, username or password is incorrect.",
    );
    const id = await enqueue(user, true, user.password_hash);
    res.status(202).json({ id, status: "pending" });
  },
);
publicDeletionRouter.post(
  "/help",
  limiter,
  authThrottle(5),
  async (req, res) => {
    const v = z
      .object({ email: z.string().trim().email().max(254), confirm: confirmed })
      .parse(req.body);
    const user = (
      await pool.query(
        "SELECT id FROM legalflow.users WHERE lower(email)=lower($1) AND account_erased_at IS NULL",
        [v.email],
      )
    ).rows[0];
    if (user) await enqueue(user, false);
    res.status(202).json({ ok: true });
  },
);

export const accountDeletionRouter = Router();
accountDeletionRouter.get("/me", async (req, res) => {
  const record = (
    await pool.query(
      "SELECT id,status,requested_at,reviewed_at FROM legalflow.account_deletion_requests WHERE user_id=$1 ORDER BY requested_at DESC LIMIT 1",
      [req.user.id],
    )
  ).rows[0];
  res.json({ request: record || null });
});
accountDeletionRouter.post("/me", selfLimit, async (req, res) => {
  const v = z.object({ password, confirm: confirmed }).parse(req.body);
  const u = await findUser(req.user.id);
  assert(
    u && (await verifyPassword(v.password, u.password_hash)),
    400,
    "Current password is incorrect.",
  );
  const id = await enqueue(u, true, u.password_hash);
  res.status(202).json({ id, status: "pending" });
});
accountDeletionRouter.get("/admin/policy", async (req, res) => {
  owner(req.user);
  res.json({ retention: await getPolicy() });
});
accountDeletionRouter.put("/admin/policy", async (req, res) => {
  owner(req.user);
  const { retention } = z
    .object({ retention: z.string().trim().min(40).max(6000) })
    .parse(req.body);
  await transaction(async (db) => {
    await db.query(
      "INSERT INTO legalflow.settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      [policyKey, retention],
    );
    await audit(db, req.user, "account.deletion.policy_updated", policyKey);
  });
  res.json({ ok: true });
});
accountDeletionRouter.get("/admin", async (req, res) => {
  owner(req.user);
  const status = z
    .enum(["pending", "completed", "closed"])
    .default("pending")
    .parse(req.query.status);
  const rows = (
    await pool.query(
      `SELECT r.id,r.user_id,r.status,r.requested_at,r.verified_at,r.verification_method,r.reviewed_at,r.retention_note,r.retention_review_on,r.cleanup_note,r.close_reason,
     u.name,u.email,u.role,u.status AS account_status
     FROM legalflow.account_deletion_requests r JOIN legalflow.users u ON u.id=r.user_id
     WHERE r.status=$1 ORDER BY r.requested_at DESC LIMIT 200`,
      [status],
    )
  ).rows;
  res.json({ requests: rows });
});

accountDeletionRouter.get("/admin/:id/profile-files", async (req, res) => {
  owner(req.user);
  const id = z.string().uuid().parse(req.params.id);
  const r = (
    await pool.query(
      "SELECT user_id FROM legalflow.account_deletion_requests WHERE id=$1 AND status='pending'",
      [id],
    )
  ).rows[0];
  assert(r, 404, "Pending deletion request not found.");
  const files = (
    await pool.query(
      "SELECT id,name,dropbox_path,state FROM legalflow.task_files WHERE profile_id=$1 AND document_id IS NULL ORDER BY at DESC",
      [r.user_id],
    )
  ).rows;
  res.json({ files });
});
const details = z.object({
  action: z.enum(["complete", "close"]),
  verificationNote: z.string().trim().max(1000).default(""),
  cleanupNote: z.string().trim().max(3000).default(""),
  retentionNote: z.string().trim().max(3000).default(""),
  retentionReviewOn: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  externalCleanup: z.boolean().default(false),
  retainedRecords: z.boolean().default(false),
  profileFileIds: z.array(z.string().max(200)).max(10000).default([]),
  closeReason: z.string().trim().max(1000).default(""),
  confirmation: z.string().max(20).default(""),
});

// Only direct personal data is erased automatically. The operator must first
// review shared and external records (including free text, file copies and
// backups). Keep the anonymous FK anchor so other people's case/history survives.
async function erase(db, u, profileFileIds) {
  const id = u.id;
  const checks = [
    [
      "SELECT 1 FROM legalflow.users WHERE manager_id=$1 AND deleted_at IS NULL",
      "Reassign this manager's staff first.",
    ],
    [
      "SELECT 1 FROM legalflow.crew_profiles p JOIN legalflow.users x ON x.id=p.user_id WHERE p.manager_id=$1 AND x.deleted_at IS NULL",
      "Reassign this manager's crew first.",
    ],
    [
      "SELECT 1 FROM legalflow.crew_groups WHERE manager_id=$1",
      "Reassign this manager's crew groups first.",
    ],
    [
      "SELECT 1 FROM legalflow.cases WHERE staff_id=$1 OR manager_id=$1 OR COALESCE(data->'teamMemberIds','[]'::jsonb) ? $1",
      "Reassign this person's cases first.",
    ],
    [
      "SELECT 1 FROM legalflow.task_assignments a WHERE COALESCE(a.data->>'status','') NOT IN ('Completed','Cancelled','Canceled') AND (a.standalone_manager_id=$1 OR a.data->>'leadId'=$1 OR EXISTS(SELECT 1 FROM legalflow.task_crew c WHERE c.assignment_id=a.id AND c.user_id=$1))",
      "Reassign unfinished service assignments first.",
    ],
    [
      "SELECT 1 FROM legalflow.task_time WHERE user_id=$1 AND (ended_at IS NULL OR status IN ('Running','Pending'))",
      "Finish and review pending attendance and active time records first.",
    ],
    [
      "SELECT 1 FROM legalflow.field_drives WHERE user_id=$1 AND ended_at IS NULL",
      "Close active drives first.",
    ],
    [
      "SELECT 1 FROM legalflow.studio_signers s JOIN legalflow.studio_envelopes e ON e.id=s.envelope_id WHERE (s.user_id=$1 OR lower(s.email)=lower((SELECT email FROM legalflow.users WHERE id=$1))) AND e.status='pending'",
      "Resolve pending agreements for this recipient first.",
    ],
  ];
  for (const [sql, message] of checks)
    assert(!(await db.query(sql, [id])).rowCount, 409, message);
  if (isSuper(u) && u.status === "Active")
    assert(
      (
        await db.query(
          "SELECT 1 FROM legalflow.users WHERE role='owner' AND (role_profile IS NULL OR role_profile='super_admin') AND status='Active' AND deleted_at IS NULL AND id<>$1",
          [id],
        )
      ).rowCount,
      409,
      "Keep at least one active Super Admin.",
    );
  const actualFiles = (
    await db.query(
      "SELECT id,state FROM legalflow.task_files WHERE profile_id=$1 AND document_id IS NULL FOR UPDATE",
      [id],
    )
  ).rows;
  assert(
    !actualFiles.some((f) => f.state === "uploading"),
    409,
    "A profile upload is still in progress.",
  );
  assert(
    JSON.stringify(actualFiles.map((f) => f.id).sort()) ===
      JSON.stringify([...profileFileIds].sort()),
    409,
    "Profile files changed. Reopen this request and review the updated storage inventory.",
  );
  // Sessions cascade to devices, push jobs and native OAuth states.
  await db.query("DELETE FROM legalflow.sessions WHERE sess->>'userId'=$1", [
    id,
  ]);
  const direct = [
    ["mobile_sessions", "user_id"],
    ["push_devices", "user_id"],
    ["push_outbox", "user_id"],
    ["user_avatars", "user_id"],
    ["preferences", "user_id"],
    ["notifications", "user_id"],
    ["workspace_members", "user_id"],
    ["conversation_members", "user_id"],
    ["email_reads", "user_id"],
    ["task_message_reads", "user_id"],
    ["content_user_blocks", "blocker_id=$1 OR blocked_id"],
    ["content_terms_acceptances", "user_id"],
    ["crew_availability", "member"],
    ["availability_requests", "member"],
    ["crew_onboarding_documents", "member"],
    ["crew_onboarding", "member"],
    ["field_location_access", "member=$1 OR viewer"],
    ["field_reads", "member_id=$1 OR reader"],
    ["security_visit_candidates", "member"],
    ["security_visits", "member"],
    ["field_site_points", "user_id"],
    ["shift_location_sessions", "member"],
    ["travel_policies", "member"],
    ["ppi_member_settings", "member"],
    ["crew_standing", "member"],
    ["ppi_invitations", "member"],
  ];
  for (const [table, column] of direct)
    await db.query(`DELETE FROM legalflow.${table} WHERE ${column}=$1`, [id]);
  await db.query(
    "DELETE FROM legalflow.field_positions WHERE drive_id IN (SELECT id FROM legalflow.field_drives WHERE user_id=$1)",
    [id],
  );
  await db.query(
    "DELETE FROM legalflow.shift_positions WHERE shift_id IN (SELECT id FROM legalflow.task_time WHERE user_id=$1)",
    [id],
  );
  await db.query("DELETE FROM legalflow.travel_etas WHERE member=$1", [id]);
  await db.query(
    "UPDATE legalflow.crew_groups SET members=members-$1,lead_id=CASE WHEN lead_id=$1 THEN NULL ELSE lead_id END WHERE members ? $1 OR lead_id=$1",
    [id],
  );
  // Keep finalized payroll/time/PPI history and the user FK; profile JSON itself
  // is not necessary for these immutable records (including vehicle/contact fields).
  await db.query("DELETE FROM legalflow.crew_profiles WHERE user_id=$1", [id]);
  await db.query(
    "UPDATE legalflow.signing_requests SET expires_at=now(),recipient_email=$2,token_hash=$3||id WHERE (recipient_user_id=$1 OR lower(recipient_email)=lower((SELECT email FROM legalflow.users WHERE id=$1))) AND status<>'completed'",
    [
      id,
      "deleted-" + randomUUID() + "@invalid.invalid",
      randomBytes(32).toString("hex"),
    ],
  );
  // Discard queued account-specific mail to the original address. Shared sent
  // correspondence is reviewed separately; no email is sent to the erased login.
  await db.query(
    "DELETE FROM legalflow.email_outbox WHERE lower(to_email)=lower($1) AND state IN ('pending','failed','sent') AND NOT EXISTS(SELECT 1 FROM legalflow.email_messages m WHERE m.outbox_id=email_outbox.id)",
    [u.email],
  );
  await db.query(
    "UPDATE legalflow.studio_mail_jobs SET state='skipped' WHERE state='pending' AND signer_id IN (SELECT id FROM legalflow.studio_signers WHERE user_id=$1 OR lower(email)=lower((SELECT email FROM legalflow.users WHERE id=$1)))",
    [id],
  );
  await db.query(
    "UPDATE legalflow.studio_signers SET next_reminder_at=NULL,notification_token_hash=NULL WHERE user_id=$1 OR lower(email)=lower((SELECT email FROM legalflow.users WHERE id=$1))",
    [id],
  );
  // Remove only the person's login reference from a shared customer record.
  if (u.client_id) {
    await db.query(
      "UPDATE legalflow.clients SET data=data-'primaryUserId' WHERE id=$1 AND data->>'primaryUserId'=$2",
      [u.client_id, id],
    );
    await db.query(
      `UPDATE legalflow.clients c SET data=jsonb_build_object('id',c.id,'name','Deleted account','company','Deleted account','status','Inactive','accountId','company','deleted',true)
      WHERE c.id=$1 AND NOT EXISTS (SELECT 1 FROM legalflow.users x WHERE x.client_id=c.id AND x.id<>$2 AND x.deleted_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM legalflow.cases x WHERE x.client_id=c.id)
      AND NOT EXISTS (SELECT 1 FROM legalflow.invoices x WHERE x.client_id=c.id)
      AND NOT EXISTS (SELECT 1 FROM legalflow.service_invoices x WHERE x.client_id=c.id)
      AND NOT EXISTS (SELECT 1 FROM legalflow.workspaces x WHERE x.client_id=c.id)
      AND NOT EXISTS (SELECT 1 FROM legalflow.task_assignments x WHERE x.standalone_client_id=c.id)
      AND NOT EXISTS (SELECT 1 FROM legalflow.studio_envelopes x WHERE x.client_id=c.id)
      AND NOT EXISTS (SELECT 1 FROM legalflow.studio_workspaces x WHERE x.client_id=c.id)`,
      [u.client_id, id],
    );
  }
  // The owner must remove profile-only Dropbox uploads using the inventory
  // before attesting to external cleanup. Remove their now-unneeded metadata.
  // Retain shared assignment evidence and document links for separate review.
  await db.query(
    "DELETE FROM legalflow.task_files WHERE profile_id=$1 AND document_id IS NULL",
    [id],
  );
  await db.query(
    "UPDATE legalflow.field_rates SET vehicle='' WHERE member=$1",
    [id],
  );
  const alias = "deleted-" + randomUUID();
  await db.query(
    `UPDATE legalflow.users SET name='Deleted account',email=$2,username=$3,password_hash=$4,phone='',title='',permissions='{}',avatar_version=NULL,
     manager_id=NULL,last_login=NULL,status='Inactive',deleted_at=COALESCE(deleted_at,now()),account_erased_at=now(),updated_at=now() WHERE id=$1`,
    [
      id,
      alias + "@invalid.invalid",
      alias,
      "erased$" + randomBytes(32).toString("hex"),
    ],
  );
}

accountDeletionRouter.post("/admin/:id", async (req, res) => {
  owner(req.user);
  const id = z.string().uuid().parse(req.params.id),
    v = details.parse(req.body);
  await transaction(async (db) => {
    await db.query(
      "SELECT pg_advisory_xact_lock(hashtext('legalflow-user-access'))",
    );
    const actor = await findUser(req.user.id, db);
    owner(actor || {});
    const r = (
      await db.query(
        "SELECT * FROM legalflow.account_deletion_requests WHERE id=$1 FOR UPDATE",
        [id],
      )
    ).rows[0];
    assert(r && r.status === "pending", 409, "Request is no longer pending.");
    assert(
      r.user_id !== actor.id,
      409,
      "Another Super Admin must review your own request.",
    );
    const u = (
      await db.query("SELECT * FROM legalflow.users WHERE id=$1 FOR UPDATE", [
        r.user_id,
      ])
    ).rows[0];
    assert(u && !u.account_erased_at, 409, "Account is already erased.");
    if (v.action === "close") {
      assert(
        v.closeReason.length >= 10,
        422,
        "Enter why the request is being closed without deletion.",
      );
      await db.query(
        "UPDATE legalflow.account_deletion_requests SET status='closed',reviewed_at=now(),reviewer_id=$2,close_reason=$3 WHERE id=$1",
        [id, actor.id, v.closeReason],
      );
      await audit(db, actor, "account.deletion.closed", id);
      return;
    }
    assert(
      r.verified_at || v.verificationNote.length >= 15,
      422,
      "Verify ownership independently and record the method before deletion.",
    );
    assert(
      v.confirmation === "DELETE" &&
        v.externalCleanup &&
        v.cleanupNote.length >= 20,
      422,
      "Confirm the personal-data and external-provider review before permanent deletion.",
    );
    if (v.retainedRecords) {
      const date = v.retentionReviewOn;
      assert(
        v.retentionNote.length >= 20 &&
          date &&
          Number.isFinite(Date.parse(date)) &&
          new Date(date).toISOString().slice(0, 10) === date &&
          date >= new Date().toISOString().slice(0, 10),
        422,
        "Document retained data, reason, retention deadline and review date.",
      );
    }
    await erase(db, u, v.profileFileIds);
    await db.query(
      `UPDATE legalflow.account_deletion_requests SET status='completed',reviewed_at=now(),reviewer_id=$2,verified_at=COALESCE(verified_at,now()),verification_method=COALESCE(verification_method,'manual'),
      verification_note=$3,cleanup_note=$4,retention_note=$5,retention_review_on=$6 WHERE id=$1`,
      [
        id,
        actor.id,
        r.verified_at ? null : v.verificationNote,
        v.cleanupNote,
        v.retainedRecords ? v.retentionNote : null,
        v.retainedRecords ? v.retentionReviewOn : null,
      ],
    );
    await audit(db, actor, "account.deletion.completed", id);
  });
  res.json({ ok: true });
});
