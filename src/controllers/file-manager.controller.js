import {agreementVisibility,canReadCaseAgreements} from "../services/studio-agreement.service.js";
import { caseFileAccess, collectionInCase } from "../services/crew-case-files.js";
import {
  collectionAccess,
  fileEditAccess,
} from "../services/file-role-access.js";
import { can, permit } from "../services/access.service.js";
import { syncReviewAlerts } from "../services/file-review-alerts.service.js";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { pool, transaction } from "../config/database.js";
import { accessibleCase } from "../models/case.model.js";
import { caseScope, owner } from "../services/access.service.js";
import { assert } from "../utils/errors.js";
import { audit, activity } from "../models/audit.model.js";
import { documentView } from "../models/workspace.model.js";
const page = z.object({
  q: z.string().max(150).default(""),
  pageSize: z.coerce
    .number()
    .refine((n) => [40, 50].includes(n))
    .default(50),
  offset: z.coerce.number().int().min(0).max(100000).default(0),
});
export async function folders(req, res) {
  const v = page.parse(req.query),
    scope = caseScope(req.user),
    n = scope.values.length;
  const args = [...scope.values, v.q, req.user.role === "customer", v.offset,canReadCaseAgreements(req.user),req.user.id];
  const rows = (
    await pool.query(
      `SELECT c.id,c.number,c.data->>'residentName' AS tenant,c.data->>'residentAddress' AS address,c.data->>'community' AS community,(SELECT count(*)::int FROM legalflow.documents d WHERE d.case_id=c.id AND d.state='ready' AND (NOT $${n + 2}::boolean OR d.approval='approved') AND ${agreementVisibility('d','$'+(n+4),'$'+(n+5))}) AS files FROM legalflow.cases c WHERE (${scope.sql}) AND strpos(lower(concat_ws(' ',c.number,c.data->>'refId',c.data->>'residentName',c.data->>'residentAddress',c.data->>'community')),lower($${n + 1}))>0 ORDER BY c.created_at DESC,c.id LIMIT 31 OFFSET $${n + 3}`,
      args,
    )
  ).rows;
  res.json({ folders: rows.slice(0, 30), hasMore: rows.length > 30 });
}
export async function collections(req, res) {
  const c = await caseFileAccess(req.user, req.params.id, pool);
  const rows = (
    await pool.query(
      `SELECT f.*,(SELECT count(*)::int FROM legalflow.documents d WHERE d.case_id=$1 AND d.collection_id=f.id AND d.state='ready' AND ($2::boolean OR d.approval='approved' OR d.uploaded_by=$3) AND ${agreementVisibility('d','$4','$5')}) AS files,(SELECT count(*)::int FROM legalflow.documents d WHERE d.case_id=$1 AND d.collection_id=f.id AND d.state='ready' AND d.approval='pending' AND ($2::boolean OR d.uploaded_by=$3)) AS pending FROM legalflow.file_collections f WHERE f.case_id IS NULL OR f.case_id=$1 ORDER BY f.section,f.position,f.name`,
      [c.id, !["customer","crew"].includes(req.user.role), req.user.role === "crew" ? req.user.id : "",canReadCaseAgreements(req.user),req.user.id],
    )
  ).rows;
  res.json({
    case: {
      id: c.id,
      number: c.number,
      tenant: c.data.residentName,
      address: c.data.residentAddress,
    },
    collections: rows.filter(
      (f) =>
        (!f.studio_agreements || canReadCaseAgreements(req.user) || f.files>0) &&
        (req.user.role === "crew" || !req.user.role_profile ||
        can(req.user, "files.legal") ||
        f.section === "visuals"),
    ),
  });
}
export async function files(req, res) {
  await caseFileAccess(req.user, req.params.id, pool);
  const v = page
    .extend({
      kind: z
        .enum(["", "image", "video", "audio", "pdf", "word", "excel", "other"])
        .default(""),
      collectionId: z.string().max(150).default(""),
      approval: z.enum(["", "pending", "approved", "rejected"]).default(""),
    })
    .parse(req.query);
  const rows = (
    await pool.query(
      `SELECT d.*,u.name AS uploader FROM legalflow.documents d JOIN legalflow.users u ON u.id=d.uploaded_by WHERE d.case_id=$1 AND d.state='ready' AND ($2='' OR d.collection_id=$2) AND ($3::boolean OR d.approval='approved' OR d.uploaded_by=$10) AND strpos(lower(d.name),lower($4))>0 AND ($5='' OR d.approval=$5) AND ($7='' OR d.kind=$7) AND ($8::boolean OR EXISTS (SELECT 1 FROM legalflow.file_collections f WHERE f.id=d.collection_id AND f.section='visuals')) AND ${agreementVisibility('d','$11','$12')} ORDER BY d.created_at DESC,d.id LIMIT $9 OFFSET $6`,
      [
        req.params.id,
        v.collectionId,
        !["customer","crew"].includes(req.user.role),
        v.q,
        v.approval,
        v.offset,
        v.kind,
        req.user.role === "crew" || !req.user.role_profile || can(req.user, "files.legal"),
        v.pageSize + 1,
        req.user.role === "crew" ? req.user.id : "",canReadCaseAgreements(req.user),req.user.id,
      ],
    )
  ).rows;
  res.json({
    files: rows.slice(0, v.pageSize).map(documentView),
    hasMore: rows.length > v.pageSize,
  });
}
export async function saveCollection(req, res) {
  owner(req.user);
  const v = z
    .object({
      name: z.string().trim().min(1).max(100),
      section: z.enum(["docs", "visuals"]),
    })
    .parse(req.body);
  const id =
    req.params.id === "new"
      ? randomUUID()
      : z.string().min(1).max(150).parse(req.params.id);
  await transaction(async (db) => {
    if (req.params.id !== "new") {
      const existing = (await db.query("SELECT case_id FROM legalflow.file_collections WHERE id=$1",[id])).rows[0];
      assert(!existing?.case_id,403,"Case collections cannot be changed globally");
    }
    await db.query(
      "INSERT INTO legalflow.file_collections(id,name,section) VALUES($1,$2,$3) ON CONFLICT(id) DO UPDATE SET name=$2,section=$3,updated_at=now()",
      [id, v.name, v.section],
    );
    await audit(db, req.user, "file.collection.saved", id);
  });
  res.json({ ok: true, id });
}
export async function removeCollection(req, res) {
  owner(req.user);
  await transaction(async (db) => {
    const f = (
      await db.query(
        "SELECT * FROM legalflow.file_collections WHERE id=$1 FOR UPDATE",
        [req.params.id],
      )
    ).rows[0];
    assert(f, 404, "Collection not found");
    assert(!f.case_id,403,"Case collections cannot be deleted globally");
    assert(
      !f.code && !["general-docs", "other-visuals"].includes(f.id),
      409,
      "Keep default and VIS-linked collections; rename them instead",
    );
    assert(
      !(
        await db.query(
          "SELECT 1 FROM legalflow.documents WHERE collection_id=$1 LIMIT 1",
          [f.id],
        )
      ).rowCount,
      409,
      "Move or delete all files from this collection first",
    );
    await db.query("DELETE FROM legalflow.file_collections WHERE id=$1", [
      f.id,
    ]);
    await audit(db, req.user, "file.collection.deleted", f.id);
  });
  res.json({ ok: true });
}
export async function updateFiles(req, res) {
  const v = z
    .object({
      files: z
        .array(
          z.object({
            id: z.string().min(1).max(150),
            updatedAt: z.string().datetime(),
          }),
        )
        .min(1)
        .max(100),
      action: z.enum(["rename", "move", "approve", "reject"]),
      name: z.string().trim().min(1).max(240).optional(),
      collectionId: z.string().max(150).optional(),
    })
    .parse(req.body);
  assert(
    new Set(v.files.map((f) => f.id)).size === v.files.length,
    422,
    "Select each file only once",
  );
  assert(
    v.action !== "rename" ||
      (v.files.length === 1 && v.name && !/[\x00-\x1f\x7f/\\]/.test(v.name)),
    422,
    "Enter a valid filename for one file",
  );
  await transaction(async (db) => {
    const reviewGroups = [];
    if (v.action === "move")
      assert(
        v.collectionId &&
          (
            await db.query(
              "SELECT 1 FROM legalflow.file_collections WHERE id=$1",
              [v.collectionId],
            )
          ).rowCount,
        422,
        "Choose a collection",
      );
    for (const file of [...v.files].sort((a, b) => a.id.localeCompare(b.id))) {
      const d = (
        await db.query(
          "SELECT * FROM legalflow.documents WHERE id=$1 FOR UPDATE",
          [file.id],
        )
      ).rows[0];
      assert(d?.case_id && d.state === "ready", 404, "Case file not found");
      await accessibleCase(req.user, d.case_id, db, { write: true });
      assert(!d.studio_envelope_id&&!d.automation_item_id,409,"Completed agreements are read-only.");
      assert(
        new Date(file.updatedAt).getTime() === d.updated_at.getTime(),
        409,
        "A file changed. Refresh the folder before trying again",
      );
      if (v.action === "move") {const destination=await collectionInCase(db,v.collectionId,d.case_id);assert(!destination.studio_agreements,409,"Agreements are filed automatically after signing.");}
      await collectionAccess(req.user, d.collection_id, db);
      if (v.action === "move")
        await collectionAccess(req.user, v.collectionId, db);
      const review = ["approve", "reject"].includes(v.action);
      permit(req.user, review ? "files.approve" : "files.edit");
      if (!review) fileEditAccess(req.user, d);
      if (review)
        assert(
          can(req.user, "files.approve"),
          403,
          "Only the owner and assigned managers can review files",
        );
      let name = v.action === "rename" ? v.name : d.name;
      if (v.action === "rename") {
        const ext = d.name.match(/\.[a-zA-Z0-9]+$/)?.[0];
        const requested = name.match(/\.[a-zA-Z0-9]+$/)?.[0];
        assert(
          !ext || !requested || requested.toLowerCase() === ext.toLowerCase(),
          422,
          "Keep the original file extension",
        );
        if (ext && !requested) name += ext;
      }
      const collection = v.action === "move" ? v.collectionId : d.collection_id;
      if (!review && name === d.name && collection === d.collection_id)
        continue;
      await db.query(
        "UPDATE legalflow.documents SET name=$2,collection_id=$3,approval=$4,reviewed_by=$5,reviewed_at=CASE WHEN $5::text IS NULL THEN NULL ELSE now() END,updated_at=now() WHERE id=$1",
        [
          d.id,
          name,
          collection,
          review
            ? v.action === "approve"
              ? "approved"
              : "rejected"
            : "pending",
          review ? req.user.id : null,
        ],
      );
      reviewGroups.push(
        { caseId: d.case_id, collectionId: d.collection_id },
        { caseId: d.case_id, collectionId: collection },
      );
      await audit(db, req.user, "file." + v.action, d.id);
      await activity(
        db,
        req.user,
        d.case_id,
        `${v.action}: ${name}`,
        "attachment",
      );
    }
    await syncReviewAlerts(db, reviewGroups, {
      bump: !["approve", "reject"].includes(v.action),
    });
  });
  res.json({ ok: true, count: v.files.length });
}

export async function reviewQueue(req, res) {
  assert(
    can(req.user, "files.approve"),
    403,
    "Only owners and assigned managers can review files",
  );
  const v = page.parse(req.query),
    scope = caseScope(req.user);
  const rows = (
    await pool.query(
      `SELECT c.id AS case_id,c.number,f.id AS collection_id,f.name AS collection_name,count(*)::int AS files,sum(count(*)) OVER() AS total_files,count(*) OVER() AS total_groups FROM legalflow.documents d JOIN legalflow.cases c ON c.id=d.case_id JOIN legalflow.file_collections f ON f.id=d.collection_id WHERE (${scope.sql}) AND d.state='ready' AND d.approval='pending' GROUP BY c.id,c.number,f.id,f.name ORDER BY max(d.updated_at) DESC,c.id,f.id LIMIT 20 OFFSET $${scope.values.length + 1}`,
      [...scope.values, v.offset],
    )
  ).rows;
  res.json({
    totalFiles: Number(rows[0]?.total_files || 0),
    totalGroups: Number(rows[0]?.total_groups || 0),
    groups: rows.map((r) => ({
      caseId: r.case_id,
      caseNumber: r.number,
      collectionId: r.collection_id,
      collectionName: r.collection_name,
      files: r.files,
    })),
    hasMore: v.offset + rows.length < Number(rows[0]?.total_groups || 0),
  });
}

export async function crewFolders(req,res) {
  const v=page.parse(req.query);
  assert(req.user.role==="crew",403,"Crew access required");
  const rows=(await pool.query(`SELECT c.id,c.number,c.data->>'residentName' AS tenant,c.data->>'residentAddress' AS address
   FROM legalflow.cases c WHERE EXISTS (SELECT 1 FROM legalflow.task_assignments a
   JOIN legalflow.task_crew tc ON tc.assignment_id=a.id WHERE a.case_id=c.id AND tc.user_id=$1
   AND a.data->>'status' IS DISTINCT FROM 'Cancelled')
   AND strpos(lower(concat_ws(' ',c.number,c.data->>'residentName',c.data->>'residentAddress')),lower($2))>0
   ORDER BY c.created_at DESC,c.id LIMIT 31 OFFSET $3`,[req.user.id,v.q,v.offset])).rows;
  res.json({folders:rows.slice(0,30),hasMore:rows.length>30});
}
export async function crewCollection(req,res) {
  const v=z.object({name:z.string().trim().min(1).max(100),section:z.enum(["docs","visuals"])}).parse(req.body);
  assert(req.user.role==="crew",403,"Crew access required");
  const id=randomUUID();
  await transaction(async db=>{
    await caseFileAccess(req.user,req.params.id,db);
    if(v.name.toLowerCase()==="agreements"&&v.section==="docs")assert(!(await db.query("SELECT 1 FROM legalflow.file_collections WHERE case_id=$1 AND studio_agreements",[req.params.id])).rowCount,409,"This case already has an automatic Agreements folder.");
    await db.query("INSERT INTO legalflow.file_collections(id,name,section,case_id,position) VALUES($1,$2,$3,$4,100)",[id,v.name,v.section,req.params.id]);
    await audit(db,req.user,"file.collection.created",id);
  });
  res.status(201).json({ok:true,id});
}
