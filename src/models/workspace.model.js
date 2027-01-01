import {agreementVisibility,canReadCaseAgreements} from "../services/studio-agreement.service.js";
import { redactCase } from "../services/role-data.js";
import { findUser } from "./user.model.js";
import { withCaseBalances } from "../services/case-balance.service.js";
import { pool } from "../config/database.js";
import { publicUser } from "./user.model.js";
import { caseScope, canMessage, can } from "../services/access.service.js";
export async function workspace(u) {
 if(u.role==='crew') return {accounts:[{id:'company',name:'LegalFlow'}],users:[publicUser(u)],clients:[],cases:[],invoices:[],events:[],activities:[],comments:[],documents:[],attachments:[],conversations:[],messages:[],customFields:[],preferences:{},rolePermissions:[],savedViews:[],chatRead:{},companyDocuments:[],notifications:(await pool.query('SELECT id,kind,text,link,read,at FROM legalflow.notifications WHERE user_id=$1 ORDER BY at DESC LIMIT 100',[u.id])).rows};
  const scope = caseScope(u);
  const rawCases = await withCaseBalances(
    pool,
    (
      await pool.query(
        `SELECT c.*,(SELECT count(*)::int FROM legalflow.documents d WHERE d.case_id=c.id AND d.state='ready' ${u.role === "customer" ? "AND d.approval='approved'" : ""} AND ${agreementVisibility("d","$"+(scope.values.length+1),"$"+(scope.values.length+2))}) AS attachment_count FROM legalflow.cases c WHERE ${scope.sql} ORDER BY created_at DESC`,
        [...scope.values,canReadCaseAgreements(u),u.id],
      )
    ).rows,
  );
  const ids = rawCases.map((c) => c.id);
  const users = (
    await pool.query(
      "SELECT u.*,COALESCE(p.permissions,r.permissions) AS role_permissions, ARRAY(SELECT w.id FROM legalflow.workspaces w JOIN legalflow.workspace_members m ON m.workspace_id=w.id OR m.workspace_id=w.parent_id WHERE m.user_id=u.id AND w.client_id=u.client_id AND NOT w.archived) AS workspace_ids FROM legalflow.users u LEFT JOIN legalflow.role_permissions r ON r.role=u.role LEFT JOIN legalflow.role_profiles p ON p.id=u.role_profile WHERE u.deleted_at IS NULL ORDER BY u.name",
    )
  ).rows;
  const hydratedUsers = users;
  const related = hydratedUsers.filter(
    (p) => p.id === u.id || u.role === "owner" || canMessage(u, p, rawCases),
  );
  const userViews = related.map((p) => {
    const v = publicUser(p);
    return can(u, "users.manage") || u.id === p.id
      ? v
      : {
          id: v.id,
          avatarVersion: v.avatarVersion,
          name: v.name,
          role: v.role,
          roleProfile: v.roleProfile,
          managerId: v.managerId,
          status: v.status,
          clientId: v.clientId,
          accountId: "company",
          title: v.title,
          email: "",
          phone: "",
          lastLogin: "",
          online: false,
        };
  });
  const [
    clients,
    invoices,
    docs,
    activities,
    comments,
    events,
    notifications,
    prefs,
    fields,
    memberRows,
  ] = await Promise.all([
    pool.query(
      can(u, "users.manage") || can(u, "cases.create")
        ? "SELECT data FROM legalflow.clients WHERE data->>'deleted' IS DISTINCT FROM 'true' ORDER BY created_at DESC"
        : "SELECT data FROM legalflow.clients WHERE id=ANY($1::text[]) AND data->>'deleted' IS DISTINCT FROM 'true'",
      [
        ...(can(u, "users.manage") || can(u, "cases.create")
          ? []
          : [
              [
                ...new Set(
                  [...rawCases.map((c) => c.client_id), u.client_id].filter(
                    Boolean,
                  ),
                ),
              ],
            ]),
      ],
    ),
    u.role === "customer" ||
    can(u, "invoices.view") ||
    can(u, "invoices.create") ||
    can(u, "invoices.edit") ||
    can(u, "invoices.delete")
      ? pool.query(
          "SELECT data||jsonb_build_object('id',id,'number',number,'caseId',case_id,'clientId',client_id,'updatedAt',updated_at) AS data FROM legalflow.invoices WHERE deleted_at IS NULL AND case_id=ANY($1::text[]) AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(data->'caseIds','[]'::jsonb)) linked(id) WHERE NOT (linked.id=ANY($1::text[]))) AND ($2::boolean OR data->>'status'<>'Draft') ORDER BY created_at DESC",
          [ids, u.role !== "customer"],
        )
      : Promise.resolve({ rows: [] }),
    pool.query(
      `SELECT d.*,u.name AS uploader,(SELECT section FROM legalflow.file_collections WHERE id=d.collection_id) AS collection_section FROM ((SELECT dc.* FROM legalflow.documents dc WHERE state='ready' AND ${agreementVisibility('dc','$4','$5')} AND ($3::boolean OR approval='approved') AND case_id=ANY($1::text[]) ORDER BY created_at DESC,id LIMIT 1000) UNION ALL (SELECT * FROM legalflow.documents WHERE state='ready' AND case_id IS NULL AND $2::boolean)) d JOIN legalflow.users u ON u.id=d.uploaded_by`,
      [ids, can(u, "company.manage"), u.role !== "customer",canReadCaseAgreements(u),u.id],
    ),
    u.role !== "customer"
      ? pool.query(
          "SELECT a.*,u.name AS actor FROM legalflow.activities a LEFT JOIN legalflow.users u ON u.id=a.user_id WHERE case_id=ANY($1::text[]) ORDER BY at DESC",
          [ids],
        )
      : Promise.resolve({ rows: [] }),
    u.role !== "customer"
      ? pool.query(
          "SELECT * FROM legalflow.comments WHERE case_id=ANY($1::text[]) ORDER BY at",
          [ids],
        )
      : Promise.resolve({ rows: [] }),
    u.role === "customer"
      ? Promise.resolve({ rows: [] })
      : pool.query(
          u.role === "owner"
            ? "SELECT data FROM legalflow.events"
            : "SELECT data FROM legalflow.events WHERE staff_id=$1 OR $2='manager'",
          u.role === "owner" ? [] : [u.id, u.role],
        ),
    pool.query(
      "SELECT * FROM legalflow.notifications WHERE user_id=$1 ORDER BY at DESC LIMIT 500",
      [u.id],
    ),
    pool.query("SELECT data FROM legalflow.preferences WHERE user_id=$1", [
      u.id,
    ]),
    pool.query("SELECT data FROM legalflow.custom_fields ORDER BY id"),
    pool.query(
      "SELECT c.id,m.user_id,m.last_read_id FROM legalflow.conversations c JOIN legalflow.conversation_members m ON m.conversation_id=c.id WHERE c.id IN(SELECT conversation_id FROM legalflow.conversation_members WHERE user_id=$1)",
      [u.id],
    ),
  ]);
  const conversations = [];
  const chatRead = {};
  for (const cid of [...new Set(memberRows.rows.map((m) => m.id))]) {
    const members = memberRows.rows.filter((m) => m.id === cid);
    const other = hydratedUsers.find(
      (p) => p.id === members.find((m) => m.user_id !== u.id)?.user_id,
    );
    if (!canMessage(u, other, rawCases)) continue;
    const messages = (
      await pool.query(
        "SELECT * FROM legalflow.messages WHERE conversation_id=$1 AND legalflow.content_message_visible($2,user_id,moderated_at) ORDER BY at,id",
        [cid,u.id],
      )
    ).rows;
    conversations.push({
      id: cid,
      name: "",
      kind: "dm",
      members: members.map((m) => m.user_id),
      messages: messages.map((m) => ({
        id: m.id,
        by: m.user_id,
        text: m.text,
        at: m.at.toISOString(),
      })),
    });
    const mine = members.find((m) => m.user_id === u.id);
    if (mine?.last_read_id) chatRead[`${u.id}:${cid}`] = mine.last_read_id;
  }
  const attachments =
    u.role === "customer" || can(u, "files.view")
      ? docs.rows
          .filter(
            (d) =>
              can(u, "files.legal") ||
              !u.role_profile ||
              !d.case_id ||
              d.collection_section === "visuals",
          )
          .map(documentView)
      : [];
  return {
    rolePermissions:
      u.role === "owner"
        ? (
            await pool.query(
              "SELECT role,permissions,updated_at FROM legalflow.role_permissions UNION ALL SELECT 'profile_'||id AS role,permissions,updated_at FROM legalflow.role_profiles WHERE id<>'super_admin' ORDER BY role",
            )
          ).rows.map((r) => ({
            role: r.role,
            permissions: r.permissions,
            updatedAt: r.updated_at.toISOString(),
          }))
        : [],
    accounts: [{ id: "company", name: "LegalFlow" }],
    users: userViews,
    clients: clients.rows.map(({ data }) => {
      const logins = users
        .filter((p) => p.client_id === data.id)
        .sort(
          (a, b) =>
            Number(b.id === data.primaryUserId) -
              Number(a.id === data.primaryUserId) ||
            Number(b.email.toLowerCase() === (data.email || "").toLowerCase()) -
              Number(
                a.email.toLowerCase() === (data.email || "").toLowerCase(),
              ) ||
            new Date(a.created_at) - new Date(b.created_at) ||
            a.id.localeCompare(b.id),
        );
      if (u.role_profile && !can(u, "cases.details") && !can(u, "email.use"))
        data = {
          id: data.id,
          name: data.name,
          company: data.company,
          status: data.status,
          email: "",
          phone: "",
          address: "",
        };
      return { ...data, primaryUserId: logins[0]?.id };
    }),
    cases: rawCases.map((c) =>
      redactCase(u, {
        ...c.data,
        id: c.id,
        number: c.number,
        clientId: c.client_id,
        staffId: c.staff_id || "",
        managerId: c.manager_id || "",
        workspaceId: c.workspace_id || "",
        accountId: "company",
        fee: 0,
        invoiceStatus: "Not Invoiced",
        paymentStatus: "Unpaid",
        createdAt: c.created_at.toISOString(),
        updatedAt: c.updated_at.toISOString(),
        ...(u.role === "customer" ? { notes: "", instructions: "" } : {}),
        attachmentsCount: c.attachment_count,
        attachments: attachments
          .filter((d) => d.caseId === c.id)
          .map(({ caseId, ...d }) => d),
        comments: comments.rows
          .filter((m) => m.case_id === c.id)
          .map((m) => ({
            id: m.id,
            by: m.user_id,
            text: m.text,
            at: m.at.toISOString(),
          })),
      }),
    ),
    invoices: invoices.rows.map((i) => i.data),
    events: (u.role_profile && !can(u, "cases.details") ? [] : events.rows).map(
      (e) => e.data,
    ),
    activities: (u.role_profile && !can(u, "cases.details")
      ? []
      : activities.rows
    ).map((a) => ({
      id: a.id,
      caseId: a.case_id,
      by: a.actor || "Team",
      text: a.text,
      kind: a.kind,
      at: a.at.toISOString(),
    })),
    companyDocuments: attachments
      .filter((d) => !d.caseId)
      .map(({ caseId, ...d }) => d),
    notifications: notifications.rows
      .filter(
        (n) =>
          n.kind !== "file-review" ||
          ((u.role_profile
            ? can(u, "files.approve")
            : ["owner", "manager"].includes(u.role)) &&
            ids.includes(
              new URL(n.link, "https://legalflow.invalid").searchParams.get(
                "caseId",
              ),
            )),
      )
      .map((n) => ({
        id: n.id,
        kind: n.kind,
        text: n.text,
        link: n.link,
        read: n.read,
        at: n.at.toISOString(),
      })),
    conversations,
    chatRead,
    customFields: fields.rows.map((f) => f.data),
    savedViews: prefs.rows[0]?.data.savedViews || [],
    tablePrefs: prefs.rows[0]?.data.tablePrefs || null,
  };
}
export function documentView(d) {
  return {
    id: d.id,
    studioAgreement:!!d.studio_envelope_id,
    automationDocument:!!d.automation_item_id,
    caseId: d.case_id,
    name: d.name,
    type: d.kind,
    mime: d.mime,
    bytes: Number(d.bytes),
    companyFolderId:d.company_folder_id||"",
    collectionId: d.collection_id || "",
    approval: d.approval || "approved",
    updatedAt: d.updated_at?.toISOString(),
    size:
      d.bytes < 1048576
        ? `${Math.max(1, Math.round(d.bytes / 1024))} KB`
        : `${(d.bytes / 1048576).toFixed(1)} MB`,
    uploadedAt: d.created_at.toISOString(),
    uploadedBy: d.uploader || "",
    url: d.case_id?`/api/documents/${d.id}/content`:`/api/company-files/${d.id}/content`,
  };
}
