import {requireCaseAgreementAccess,readCompletedAgreement} from "../services/studio-agreement.service.js";
import { caseFileAccess, collectionInCase } from "../services/crew-case-files.js";
import { createThumbnailCache } from "../services/thumbnail-cache.js";
import {
  collectionAccess,
  fileEditAccess,
} from "../services/file-role-access.js";
import { permit, can } from "../services/access.service.js";
import { syncReviewAlerts } from "../services/file-review-alerts.service.js";
import {
  randomUUID,
  randomBytes,
  timingSafeEqual,
  createHash,
} from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileTypeFromBuffer } from "file-type";
import { pool, transaction } from "../config/database.js";
import { env } from "../config/env.js";
import { assert } from "../utils/errors.js";
import { id as idSchema } from "../validators/schemas.js";
import { owner } from "../services/access.service.js";
import { accessibleCase } from "../models/case.model.js";
import { audit, activity } from "../models/audit.model.js";
import { documentView } from "../models/workspace.model.js";
import * as dropbox from "../services/dropbox.service.js";
export async function authorizeDocument(u, id, write = false, db = pool) {
  const d = (
    await db.query("SELECT * FROM legalflow.documents WHERE id=$1", [id])
  ).rows[0];
  assert(d, 404, "Document not found");
  if (d.case_id) await caseFileAccess(u, d.case_id, db, { write });
  else {
    owner(u);
    permit(u, "company.manage");
  }
  assert(
    u.role !== "customer" || d.approval === "approved",
    404,
    "Document not found",
  );
  if (d.case_id) {
    if(d.automation_item_id)assert(!write,409,"Generated document is read-only.");
    if (d.studio_envelope_id){await requireCaseAgreementAccess(db,u,d);assert(!write,409,"Completed agreements are read-only.");}
    if (u.role === "crew") assert(!write && (d.approval === "approved" || d.uploaded_by === u.id),404,"Document not found");
    await collectionAccess(u, d.collection_id, db);
    if (write) fileEditAccess(u, d);
  }
  return d;
}
const kindPlaceholder = (mime) =>
  mime?.startsWith("image/")
    ? "image"
    : mime?.startsWith("video/")
      ? "video"
      : "other";
const allowed = new Set([
  "application/pdf",
  "audio/mpeg",
  "audio/wav",
  "audio/mp4",
  "audio/aac",
  "audio/ogg",
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/heic",
  "image/heif",
  "video/mp4",
  "video/quicktime",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/msword",
  "application/vnd.ms-excel",
  "text/plain",
  "text/csv",
]);
async function accessibleUpload(user, caseId, db) {
  if (caseId) await caseFileAccess(user, caseId, db, { write: true });
  else owner(user);
}
export async function upload(req, res) {
  assert(req.file, 422, "Choose a file");
  assert(
    !req.headers["x-upload-user"] ||
      req.headers["x-upload-user"] === req.user.id,
    403,
    "This pending upload belongs to another signed-in account",
  );
  const caseId = req.body.caseId || null;
  const companyFolderId = req.body.companyFolderId
    ? idSchema.parse(req.body.companyFolderId)
    : null;
  assert(
    !caseId || !companyFolderId,
    422,
    "A case file cannot be placed in a company folder",
  );
  if (caseId) await caseFileAccess(req.user, caseId, pool, { write: true });
  else {
    owner(req.user);
    permit(req.user, "company.manage");
  }
  const sniff = await fileTypeFromBuffer(req.file.buffer).catch(() => null);
  const ext = req.file.originalname.split(".").at(-1)?.toLowerCase();
  let mime = sniff?.mime;
  // Normalize signature-derived audio aliases; never trust the browser MIME alone.
  const audioAliases = {
    "audio/x-m4a": "audio/mp4",
    "audio/x-wav": "audio/wav",
    "audio/vnd.wave": "audio/wav",
    "audio/x-aac": "audio/aac",
    "audio/opus": "audio/ogg",
    "application/ogg": "audio/ogg",
  };
  mime = audioAliases[mime] || mime;
  if (!sniff && ["txt", "csv"].includes(ext) && !req.file.buffer.includes(0))
    mime = ext === "csv" ? "text/csv" : "text/plain";
  // Legacy Office files share a compound-container signature. The download is always an attachment.
  if (sniff?.mime === "application/x-cfb" && ["doc", "xls"].includes(ext))
    mime = ext === "doc" ? "application/msword" : "application/vnd.ms-excel";
  assert(
    allowed.has(mime),
    422,
    "Supported files: PDF, images, MP4/MOV, MP3/WAV/M4A/AAC/OGG audio, Word, Excel, PowerPoint, TXT and CSV",
  );
  const collectionId = caseId
    ? req.body.collectionId ||
      (["image", "video"].includes(kindPlaceholder(mime))
        ? "other-visuals"
        : "general-docs")
    : null;
  const storageStatus = await dropbox.connectionStatus();
  assert(
    storageStatus.connected,
    503,
    "The owner must connect Dropbox in Settings before uploading documents",
  );
  const name =
    req.file.originalname.replace(/[\x00-\x1f\x7f/\\]/g, "_").slice(0, 240) ||
    "document";
  const id = idSchema.parse(req.headers["x-upload-id"] || randomUUID());
  const uploadHash = createHash("sha256").update(req.file.buffer).digest("hex");
  const existing = (
    await pool.query(
      "SELECT d.*,u.name AS uploader FROM legalflow.documents d JOIN legalflow.users u ON u.id=d.uploaded_by WHERE d.id=$1",
      [id],
    )
  ).rows[0];
  if (existing) {
    assert(!existing.studio_envelope_id&&!existing.automation_item_id,409,"Completed agreements are read-only.");
    assert(
      existing.uploaded_by === req.user.id &&
        existing.case_id === caseId &&
        (existing.collection_id || null) === collectionId &&
        (existing.company_folder_id || null) === companyFolderId &&
        (!existing.upload_hash || existing.upload_hash === uploadHash),
      409,
      "Upload identifier already used",
    );
    assert(
      ["ready", "uploading"].includes(existing.state),
      409,
      "This upload is awaiting repair. Ask the owner to reconcile documents before retrying",
    );
    if (existing.case_id)
      await collectionAccess(req.user, existing.collection_id, pool);
    if (existing.state === "ready") return res.json(documentView(existing));
  }
  if (collectionId) {const collection=await collectionInCase(pool, collectionId, caseId);assert(!collection.studio_agreements,409,"Agreements are filed automatically after signing.");}
  if (collectionId)
    assert(
      (
        await pool.query(
          "SELECT 1 FROM legalflow.file_collections WHERE id=$1",
          [collectionId],
        )
      ).rowCount,
      422,
      "Choose a valid file collection",
    );
  if (caseId) await collectionAccess(req.user, collectionId, pool);
  let replacement = null;
  if (req.body.replaceId) {
    assert(req.user.role !== "crew",403,"Crew cannot replace case files");
    permit(req.user, "files.edit");
    replacement = await authorizeDocument(req.user, req.body.replaceId, true);
    assert(
      caseId && replacement.case_id === caseId && replacement.state === "ready",
      422,
      "Replace a file in the same case",
    );
    assert(
      req.body.updatedAt &&
        new Date(req.body.updatedAt).getTime() ===
          replacement.updated_at.getTime(),
      409,
      "The original file changed. Refresh before replacing it",
    );
  }
  const path = `${env.DROPBOX_ROOT}/${caseId ? "cases/" + caseId : "company"}/${id}`;
  const kind = mime.startsWith("audio/")
    ? "audio"
    : mime.startsWith("image/")
      ? "image"
      : mime.startsWith("video/")
        ? "video"
        : mime === "application/pdf"
          ? "pdf"
          : mime.includes("word")
            ? "word"
            : mime.includes("sheet") || mime.includes("excel")
              ? "excel"
              : "other";
  await transaction(async (db) => {
    if (!caseId) {
      await db.query(
        "SELECT pg_advisory_xact_lock(hashtext('legalflow-company-folders'))",
      );
      if (companyFolderId)
        assert(
          (
            await db.query(
              "SELECT 1 FROM legalflow.company_folders WHERE id=$1 FOR KEY SHARE",
              [companyFolderId],
            )
          ).rowCount,
          422,
          "Company folder no longer exists. Refresh before uploading",
        );
    }
    // A durable reservation lets the repair script reconcile an interrupted remote upload.
    await db.query(
      "INSERT INTO legalflow.documents(id,case_id,name,mime,bytes,kind,dropbox_path,uploaded_by,state,collection_id,approval,upload_hash,company_folder_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'uploading',$9,$10,$11,$12) ON CONFLICT(id) DO NOTHING",
      [
        id,
        caseId,
        name,
        mime,
        req.file.size,
        kind,
        path,
        req.user.id,
        collectionId,
        caseId ? "pending" : "approved",
        uploadHash,
        companyFolderId,
      ],
    );
  });
  const reserved = (
    await pool.query("SELECT * FROM legalflow.documents WHERE id=$1", [id])
  ).rows[0];
  assert(
    reserved?.uploaded_by === req.user.id &&
      reserved.case_id === caseId &&
      (reserved.company_folder_id || null) === companyFolderId &&
      reserved.upload_hash === uploadHash &&
      ["uploading", "ready"].includes(reserved.state),
    409,
    "Upload identifier already used",
  );
  if (reserved.state === "ready") return res.json(documentView(reserved));
  assert(
    (
      await pool.query(
        "UPDATE legalflow.documents SET updated_at=now() WHERE id=$1 AND state='uploading' RETURNING id",
        [id],
      )
    ).rowCount,
    409,
    "Upload changed; retry the queued file",
  );
  await dropbox.uploadReservedFile(path, req.file.buffer);
  await transaction(async (db) => {
    await accessibleUpload(req.user, caseId, db);
    const uploadRow = (
      await db.query(
        "SELECT state FROM legalflow.documents WHERE id=$1 FOR UPDATE",
        [id],
      )
    ).rows[0];
    if (uploadRow?.state === "ready") return;
    assert(
      uploadRow?.state === "uploading",
      409,
      "Upload was removed. Refresh the folder",
    );
    if (replacement) {
      const old = (
        await db.query(
          "SELECT * FROM legalflow.documents WHERE id=$1 FOR UPDATE",
          [replacement.id],
        )
      ).rows[0];
      assert(
        old?.state === "ready" &&
          old.updated_at.getTime() === replacement.updated_at.getTime(),
        409,
        "Original file changed while uploading; refresh the folder",
      );
      await db.query(
        "UPDATE legalflow.documents SET state='deleting',approval='pending',updated_at=now() WHERE id=$1",
        [replacement.id],
      );
    }
    await db.query("UPDATE legalflow.documents SET state='ready' WHERE id=$1", [
      id,
    ]);
    await audit(db, req.user, "document.uploaded", id);
    if (caseId)
      await activity(db, req.user, caseId, `Uploaded ${name}`, "attachment");
    await syncReviewAlerts(
      db,
      [
        { caseId, collectionId },
        ...(replacement
          ? [
              {
                caseId: replacement.case_id,
                collectionId: replacement.collection_id,
              },
            ]
          : []),
      ],
      { bump: true },
    );
  });
  if (replacement) {
    try {
      await dropbox.removeFile(replacement.dropbox_path);
      await pool.query(
        "DELETE FROM legalflow.documents WHERE id=$1 AND state='deleting'",
        [replacement.id],
      );
    } catch {
      /* repair queue retains the old file for retry */
    }
  }
  const d = (
    await pool.query(
      "SELECT d.*,u.name AS uploader FROM legalflow.documents d JOIN legalflow.users u ON d.uploaded_by=u.id WHERE d.id=$1",
      [id],
    )
  ).rows[0];
  res.status(201).json(documentView(d));
}
const cachedThumbnail = createThumbnailCache();
export async function thumbnail(req, res) {
  const d = await authorizeDocument(req.user, req.params.id);
  assert(d.state === "ready", 404, "Document not found");
  res.setHeader("Cache-Control", "private, no-cache");
  res.setHeader("Vary", "Cookie, Authorization");
  if (!d.mime?.startsWith("image/")) return res.status(204).end();
  // Immutable storage path + version prevents renamed/replaced files sharing stale previews.
  const key = `${d.id}:${d.dropbox_path}:${new Date(d.updated_at).toISOString()}`;
  const bytes = await cachedThumbnail(key, () =>
    dropbox.thumbnailFile(d.dropbox_path),
  );
  if (!bytes) return res.status(204).end();
  const etag = '"' + createHash("sha256").update(bytes).digest("hex") + '"';
  res.setHeader("ETag", etag);
  if (req.headers["if-none-match"] === etag) return res.status(304).end();
  res.setHeader("Content-Type", "image/jpeg");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.send(bytes);
}
export async function content(req, res) {
  const d = await authorizeDocument(req.user, req.params.id);
  assert(d.state === "ready", 409, "This document is not available");
  const range = req.headers.range;
  assert(!range || /^bytes=\d*-\d*$/.test(range), 416, "Unsupported range");
  if(d.studio_envelope_id||d.automation_item_id){
    const buffer=d.automation_item_id?(await pool.query("SELECT pdf FROM legalflow.automation_items WHERE id=$1 AND status='approved'",[d.automation_item_id])).rows[0]?.pdf:(await readCompletedAgreement(pool,d.studio_envelope_id)).working_pdf;
    assert(buffer,404,"Document unavailable");
    let start=0,end=buffer.length-1;
    if(range){
      const [a,b]=range.slice(6).split("-");
      if(!a&&!b)return res.status(416).set("Content-Range","bytes */"+buffer.length).end();
      if(!a){const suffix=Number(b);start=Math.max(0,buffer.length-suffix);}
      else {start=Number(a);if(b)end=Math.min(end,Number(b));}
      if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||start>end||start>=buffer.length)return res.status(416).set("Content-Range","bytes */"+buffer.length).end();
      res.status(206).set("Content-Range",`bytes ${start}-${end}/${buffer.length}`);
    }
    res.set("Accept-Ranges","bytes").set("Content-Type","application/pdf").set("Content-Length",String(end-start+1))
      .set("Content-Disposition",`${req.query.download==="1"?"attachment":"inline"}; filename="agreement.pdf"; filename*=UTF-8''${encodeURIComponent(d.name).replace(/['()]/g,c=>"%"+c.charCodeAt(0).toString(16))}`)
      .set("Content-Security-Policy","default-src 'none'; sandbox").set("Cache-Control","private, no-store").set("X-Content-Type-Options","nosniff");
    return res.end(buffer.subarray(start,end+1));
  }
  const remote = await dropbox.downloadResponse(d.dropbox_path, range);
  if (remote.status === 416) {
    res.status(416).set("Content-Range", `bytes */${d.bytes}`).end();
    return;
  }
  const stream = remote.body;
  res.status(remote.status === 206 ? 206 : 200);
  res.setHeader("Accept-Ranges", "bytes");
  if (remote.headers.get("content-range"))
    res.setHeader("Content-Range", remote.headers.get("content-range"));
  const inline =
    req.query.download !== "1" &&
    [
      "application/pdf",
      "audio/mpeg",
      "audio/wav",
      "audio/mp4",
      "audio/aac",
      "audio/ogg",
      "image/jpeg",
      "image/png",
      "image/gif",
      "image/webp",
      "image/avif",
      "video/mp4",
      "video/quicktime",
    ].includes(d.mime);
  res.setHeader("Content-Type", d.mime);
  res.setHeader(
    "Content-Length",
    remote.headers.get("content-length") || d.bytes,
  );
  res.setHeader(
    "Content-Disposition",
    `${inline ? "inline" : "attachment"}; filename="document"; filename*=UTF-8''${encodeURIComponent(d.name).replace(/['()]/g, (c) => "%" + c.charCodeAt(0).toString(16))}`,
  );
  res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
  res.setHeader("Cache-Control", "private, no-store");
  await pipeline(Readable.fromWeb(stream), res);
}
export async function remove(req, res) {
  const d = await transaction(async (db) => {
    await db.query(
      "SELECT id FROM legalflow.documents WHERE id=$1 FOR UPDATE",
      [req.params.id],
    );
    const row = await authorizeDocument(req.user, req.params.id, true, db);
    assert(row.state === "ready", 409, "File is currently being changed");
    assert(
      !req.body?.updatedAt ||
        new Date(req.body.updatedAt).getTime() === row.updated_at.getTime(),
      409,
      "The file changed. Refresh before deleting it",
    );
    await db.query(
      "UPDATE legalflow.documents SET state='deleting',updated_at=now() WHERE id=$1",
      [row.id],
    );
    await syncReviewAlerts(db, [
      { caseId: row.case_id, collectionId: row.collection_id },
    ]);
    return row;
  });
  try {
    await dropbox.removeFile(d.dropbox_path);
  } catch (e) {
    await transaction(async (db) => {
      await db.query(
        "UPDATE legalflow.documents SET state='ready' WHERE id=$1 AND state='deleting'",
        [d.id],
      );
      await syncReviewAlerts(
        db,
        [{ caseId: d.case_id, collectionId: d.collection_id }],
        { bump: true },
      );
    });
    throw e;
  }
  await transaction(async (db) => {
    await db.query("DELETE FROM legalflow.documents WHERE id=$1", [d.id]);
    await audit(db, req.user, "document.deleted", d.id);
    if (d.case_id)
      await activity(
        db,
        req.user,
        d.case_id,
        `Deleted ${d.name}`,
        "attachment",
      );
  });
  res.json({ ok: true });
}
export async function status(req, res) {
  owner(req.user);
  res.json(await dropbox.connectionStatus());
}
export async function connect(req, res) {
  owner(req.user);
  assert(
    env.DROPBOX_APP_KEY && env.DROPBOX_APP_SECRET,
    503,
    "Configure Dropbox app credentials first",
  );
  req.session.dropboxState = {
    value: randomBytes(32).toString("hex"),
    expires: Date.now() + 10 * 60000,
  };
  await new Promise((resolve, reject) =>
    req.session.save((e) => (e ? reject(e) : resolve())),
  );
  const url = new URL("https://www.dropbox.com/oauth2/authorize");
  for (const [k, v] of Object.entries({
    client_id: env.DROPBOX_APP_KEY,
    response_type: "code",
    redirect_uri: env.DROPBOX_REDIRECT_URI,
    token_access_type: "offline",
    state: req.session.dropboxState.value,
    scope: "files.content.write files.content.read files.metadata.read",
  }))
    url.searchParams.set(k, v);
  res.json({ url: url.toString() });
}
export async function callback(req, res) {
  owner(req.user);
  const state = req.session.dropboxState;
  delete req.session.dropboxState;
  const sent = Buffer.from(String(req.query.state || ""));
  const expected = Buffer.from(state?.value || "");
  assert(
    state &&
      state.expires > Date.now() &&
      sent.length === expected.length &&
      timingSafeEqual(sent, expected),
    403,
    "Dropbox connection expired. Start again in Settings",
  );
  assert(
    !req.query.error && typeof req.query.code === "string",
    422,
    "Dropbox access was not approved",
  );
  await dropbox.saveGrant(req.query.code);
  await audit(pool, req.user, "dropbox.connected", null);
  res.redirect(`${env.APP_ORIGIN}/settings?dropbox=connected`);
}
