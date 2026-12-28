import { pool } from "../config/database.js";
import { assert } from "../utils/errors.js";

// Change the version when the terms materially change. Acceptance is never inferred.
export const termsVersion = "2026-12-29.1";
export const termsSections = [
  {
    title: "Acceptable use",
    body: "RELMM is a private business and case-management platform. Use it only for authorized work and communicate respectfully. You are responsible for information, messages, documents, photos and other content you submit.",
  },
  {
    title: "Prohibited content and behavior",
    body: "Do not submit or distribute harassment, bullying, hate or discriminatory abuse, threats or encouragement of violence, sexually explicit or exploitative material (including any child sexual abuse material), spam, fraud, impersonation, malicious software or other unlawful content. Do not share private or confidential information, images or case records without lawful authorization. Do not misuse accounts, signing links or access permissions.",
  },
  {
    title: "Report, block and moderation",
    body: "Report inappropriate messages or users using the in-app safety controls. You can block and unblock users; blocking prevents direct messaging between the accounts and hides their messages from each other. Reports are confidential to authorized moderation staff, who may investigate, restrict access, hide unacceptable messages, remove content or deactivate accounts where appropriate. Do not abuse the reporting system or retaliate against reporters.",
  },
  {
    title: "Privacy and work records",
    body: "Only upload information necessary for authorized work. Respect the privacy and rights of customers, crew and other persons. Moderation records may be retained for investigation and accountability. Blocking does not remove required business records, assignments, attendance, or official workflow notifications. If you do not accept these terms, you may read existing records and use non-content work functions, but may not send messages or upload shared content.",
  },
];
export async function termsStatus(db, userId) {
  const accepted = (
    await db.query(
      "SELECT accepted_at FROM legalflow.content_terms_acceptances WHERE user_id=$1 AND version=$2",
      [userId, termsVersion],
    )
  ).rows[0];
  return {
    version: termsVersion,
    sections: termsSections,
    accepted: !!accepted,
    acceptedAt: accepted?.accepted_at ?? null,
  };
}
export async function acceptTerms(db, userId, version) {
  assert(
    version === termsVersion,
    409,
    "The Terms of Use have changed. Read and accept the current version.",
  );
  await db.query(
    "INSERT INTO legalflow.content_terms_acceptances(user_id,version) VALUES($1,$2) ON CONFLICT DO NOTHING",
    [userId, version],
  );
}
export async function requireTerms(db, userId) {
  assert(
    (
      await db.query(
        "SELECT 1 FROM legalflow.content_terms_acceptances WHERE user_id=$1 AND version=$2",
        [userId, termsVersion],
      )
    ).rowCount,
    428,
    "Accept the current Terms of Use before sending messages or uploading content.",
  );
}
export async function termsGuard(req, res, next) {
  if (req.method !== "POST" && req.method !== "PUT" && req.method !== "PATCH")
    return next();
  const p = req.path;
  // Authentication, clock, driving, reviewing, reporting and normal case operations are not gated.
  const content =
    /^\/conversations\/[^/]+\/messages$/.test(p) ||
    /^\/taskboard\/(office-crew|office-inbox)\/[^/]+\/(messages|attachment)$/.test(
      p,
    ) ||
    /^\/taskboard\/assignments\/[^/]+\/(?:private\/[^/]+\/messages(?:\/attachment)?|messages|update)$/.test(
      p,
    ) ||
    /^\/cases\/[^/]+\/comments$/.test(p) ||
    [
      "/email/send",
      "/documents",
      "/company-files",
      "/taskboard/files",
      "/profile/avatar",
      "/signing/send",
      "/document-studio/send",
      "/document-studio/templates",
    ].includes(p) ||
    /^\/document-studio\/workspaces\/[^/]+\/files$/.test(p);
  if (content) await requireTerms(pool, req.user.id);
  next();
}
export async function pairLock(db, a, b) {
  if (a === b) return;
  await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
    "content-pair:" + JSON.stringify([a, b].sort()),
  ]);
}
export async function assertNotBlocked(db, a, b) {
  if (!b || a === b) return;
  await pairLock(db, a, b);
  assert(
    !(
      await db.query(
        "SELECT legalflow.content_pair_blocked($1,$2) AS blocked",
        [a, b],
      )
    ).rows[0].blocked,
    403,
    "Messaging is unavailable because one of these accounts has blocked the other.",
  );
}
