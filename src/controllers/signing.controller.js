import { randomBytes, randomUUID, createHash } from "node:crypto";
import { z } from "zod";
import { pool, transaction } from "../config/database.js";
import { env } from "../config/env.js";
import { owner, permit } from "../services/access.service.js";
import { smtpTransport, safeMailError } from "../services/email.service.js";
import { digest, signingFields, signaturePng, completePdf } from "../services/signing-pdf.service.js";
import { assert } from "../utils/errors.js";
import { audit } from "../models/audit.model.js";

const email = z.string().trim().email().max(254).transform(s => s.toLowerCase());
const completion = z.object({ name: z.string().trim().min(2).max(120),
  consent: z.literal(true), signature: z.string().max(850000) }).strict();
const hashToken = token => createHash("sha256").update(token).digest("hex");
function office(u) { owner(u); permit(u, "company.manage"); }
const publicInfo = row => ({ id: row.id, title: row.title, status: row.status,
  recipientEmail: row.recipient_email, expiresAt: row.expires_at,
  createdAt: row.created_at, completedAt: row.completed_at, signerName: row.signer_name });
const columns = "id,title,status,recipient_email,expires_at,created_at,completed_at,signer_name";
function disposition(title) {
  const safe = title.replace(/[^a-zA-Z0-9 _.-]/g, "_").slice(0,100) || "Document";
  return 'attachment; filename="' + safe.replace(/\.pdf$/i,"") + '.pdf"';
}
function tokenFrom(req) {
  const token = req.get("X-Signing-Token") || "";
  assert(/^[a-f0-9]{64}$/.test(token), 404, "Signing link not found.");
  return hashToken(token);
}
async function byToken(req, db = pool, lock = false) {
  const row = (await db.query("SELECT * FROM legalflow.signing_requests WHERE token_hash=$1" +
    (lock ? " FOR UPDATE" : ""), [tokenFrom(req)])).rows[0];
  assert(row, 404, "Signing link not found.");
  assert(new Date(row.expires_at).getTime() > Date.now(), 410, "This signing link has expired. Ask the office for a new request.");
  assert(["pending","completed"].includes(row.status), 404, "Signing link is unavailable.");
  return row;
}
async function byAccount(req, db = pool, lock = false) {
  const row = (await db.query("SELECT * FROM legalflow.signing_requests WHERE id=$1 AND recipient_user_id=$2" +
    (lock ? " FOR UPDATE" : ""), [req.params.id, req.user.id])).rows[0];
  assert(row && ["pending","completed"].includes(row.status), 404, "Signing request not found.");
  assert(row.status === "completed" || new Date(row.expires_at).getTime() > Date.now(), 410, "This request has expired.");
  return row;
}
export async function sendRequest(req, res) {
  office(req.user);
  assert(env.SMTP_ENABLED, 503, "Enable SMTP email delivery before sending signing requests.");
  const data = z.object({ email, title: z.string().trim().min(1).max(120).refine(s => !/[\x00-\x1f\x7f]/.test(s), "Invalid title") }).strict().parse(req.body);
  assert(req.file?.buffer?.length, 422, "Provide a PDF.");
  const source = req.file.buffer;
  await signingFields(source);
  const matches = (await pool.query("SELECT id FROM legalflow.users WHERE lower(email)=$1 AND status='Active' AND deleted_at IS NULL AND role IN ('customer','crew') LIMIT 2", [data.email])).rows;
  const recipient = matches.length === 1 ? matches[0].id : null;
  const id = randomUUID(), token = randomBytes(32).toString("hex");
  const url = new URL("/sign-document", env.APP_ORIGIN);
  url.hash = token;
  await transaction(async db => {
    await db.query(`INSERT INTO legalflow.signing_requests
      (id,created_by,recipient_user_id,recipient_email,title,token_hash,status,source_pdf,source_hash,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,'sending',$7,$8,now()+interval '7 days')`,
      [id,req.user.id,recipient,data.email,data.title,hashToken(token),source,digest(source)]);
    await audit(db,req.user,"signing.request.created",id);
  });
  const escape = s => s.replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
  try {
    const result = await smtpTransport().sendMail({
      from: { name: env.MAIL_FROM_NAME, address: env.MAIL_FROM }, to: data.email,
      subject: "Signature requested: " + data.title,
      text: "You have been invited to sign " + data.title + ".\n\nOpen this private link to review and sign:\n" + url.href +
        "\n\nThis link expires in 7 days. Do not forward it.",
      html: '<p>You have been invited to sign <strong>' + escape(data.title) + '</strong>.</p><p><a href="' +
        escape(url.href) + '">Review and sign document</a></p><p>This private link expires in 7 days. Do not forward it.</p>',
      disableFileAccess: true, disableUrlAccess: true,
    });
    if (result.rejected?.length || !result.accepted?.length) throw new Error("Recipient rejected");
  } catch (error) {
    await pool.query("UPDATE legalflow.signing_requests SET status='failed' WHERE id=$1", [id]);
    console.error("Signing email failed", safeMailError(error));
    assert(false, 502, "Email delivery was not confirmed. Check SMTP before sending another request.");
  }
  await pool.query("UPDATE legalflow.signing_requests SET status='pending' WHERE id=$1", [id]);
  res.status(201).json({ id, status: "pending" });
}
async function view(row, res) {
  const info = await signingFields(row.source_pdf);
  res.json({ ...publicInfo(row), ...info });
}
function pdf(row, res, completed) {
  const bytes = completed ? row.completed_pdf : row.source_pdf;
  assert(bytes, 404, "PDF not available.");
  res.type("application/pdf").set("Content-Disposition", disposition(row.title + (completed ? " - signed" : ""))).send(bytes);
}
async function finish(req, res, lookup) {
  const data = completion.parse(req.body);
  const png = signaturePng(data.signature);
  await transaction(async db => {
    const row = await lookup(req, db, true);
    assert(row.status === "pending", 409, "This document has already been signed.");
    const completed = await completePdf(row.source_pdf, png);
    await db.query(`UPDATE legalflow.signing_requests SET status='completed',completed_pdf=$2,
      completed_hash=$3,signer_name=$4,consent_at=now(),completed_at=now() WHERE id=$1`,
      [row.id,Buffer.from(completed),digest(completed),data.name]);
    await audit(db,req.user || null,"signing.request.completed",row.id);
  });
  res.json({ ok: true });
}
export const publicView = async (req,res) => view(await byToken(req),res);
export const publicPdf = async (req,res) => { const row=await byToken(req); pdf(row,res,row.status==="completed"); };
export const publicComplete = (req,res) => finish(req,res,byToken);
export const accountView = async (req,res) => view(await byAccount(req),res);
export const accountPdf = async (req,res) => { const row=await byAccount(req); pdf(row,res,row.status==="completed"); };
export const accountComplete = (req,res) => finish(req,res,byAccount);
export async function inbox(req,res) {
  const rows=(await pool.query(`SELECT ${columns} FROM legalflow.signing_requests
    WHERE recipient_user_id=$1 ORDER BY created_at DESC LIMIT 100`,[req.user.id])).rows;
  res.json({ requests: rows.map(publicInfo) });
}
export async function sent(req,res) {
  office(req.user);
  const rows=(await pool.query(`SELECT ${columns} FROM legalflow.signing_requests
    WHERE created_by=$1 ORDER BY created_at DESC LIMIT 100`,[req.user.id])).rows;
  res.json({ requests: rows.map(publicInfo) });
}
export async function sentPdf(req,res) {
  office(req.user);
  const row=(await pool.query("SELECT * FROM legalflow.signing_requests WHERE id=$1 AND created_by=$2",
    [req.params.id,req.user.id])).rows[0];
  assert(row && row.status==="completed",404,"Completed document not found.");
  pdf(row,res,true);
}
export function publicOrigin(req,res,next) {
  if (req.method !== "GET") assert(req.get("Origin") === new URL(env.APP_ORIGIN).origin,
    403,"Request origin is not allowed.");
  next();
}
