import {automatic,formatDay} from "../connect/automatic.js";
import { onsiteDutyDefinitions, onsiteDutyKind, onsiteDutyMembers, syncOnsiteDuties, pendingOnsiteDuties, openForOnsiteDuties, requireOnsiteDutyAccess, requireOnsiteDutiesComplete, validOnsiteMime } from "./onsite-duties.js";
import {assignOnboarding} from "../controllers/onboarding.controller.js";
import {requireElapsedAttendance} from "./attendance-approval.js";
import {dayOverlapPredicate,dayOverlapDetails} from "./attendance-overlaps.js";
import {requireAssignmentAcceptance} from "./assignment-acceptance.js";
import {ppiRoutes,ppiAction,ppiArrival,syncAttendanceEarnings,initializePpiMember} from "./ppi.js";
import {syncGaps} from "./gps-gaps.js";
import {isWorkdayGpsEnabled} from "./workday-gps-feature.js";
import {locationRoutes,servicePoint,geocodeAddress} from "./service-locations.js";
import { findUser } from "../models/user.model.js";
import {visitRoutes} from "./security-visits.js";
import {securityComplianceRoutes,workAccess} from "./security-compliance.js";
import {availabilityRoutes,requireAvailableOnDay} from "./availability.js";
import {standingRoutes,requireAssignable,standing} from "./standing.js";
import {insightRoutes} from "./insights.js";
import {reportRoutes} from "./field-reports.js";
import {shareRoutes} from "./evidence-sharing.js";
import {travelComplianceRoutes,recordArrival} from "./travel-compliance.js";
import {driveRoutes} from "./drives.js";
import {officeChatRoutes} from "./office-chat.js";
import {privateChat} from "./private-chat.js";
import {syncReviewAlerts} from "../services/file-review-alerts.service.js";
import {propertyTask,assignPropertyTask} from "./property-tasks.js";
import {isSuper,can} from "../services/access.service.js";
import { env } from "../config/env.js";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Router } from "express";
import { randomUUID, createHash } from "node:crypto";
import { issueServiceInvoiceLink, serviceInvoicePdf } from "../services/service-invoice-delivery.service.js";
import { staffEmail } from "../controllers/service-invoice-delivery.controller.js";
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
  managerId: str.optional(),
  arrangement: z.enum(["Individual", "Own crew lead", "Office crew lead"]),
  area: z.string().max(500),
});
const editWindowHours = [2, 4, 6, 8, 10, 12];
const defaultEditWindowHours = 4;
const onsiteActions = ["arrival", "start", "end", "departure"];
const isEditLocked = (data, now = Date.now()) =>
  data.status === "Completed" && !!data.editUntil && Date.parse(data.editUntil) <= now;
const editDeadline = (hours) => new Date(Date.now() + hours * 3600000).toISOString();

const jobSchema = z.object({
  servicePoint: servicePoint.optional(),
  editWindowHours: z.number().refine(hours => editWindowHours.includes(hours), "Choose an assignment edit window.").optional(),
  caseId: str.nullable(),
  attendanceManagerId: str.optional(),
  location: z.object({
    clientId: str,
    community: str,
    address: str,
    city: str,
    state: z.string().trim().length(2).transform(value => value.toUpperCase()),
    county: z.string().trim().max(100),
    zip: z.string().trim().max(15),
  }).optional(),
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
  dutyMembers: z.record(propertyTask, z.string().nullable()).optional(),
  onsiteDutyMembers: onsiteDutyMembers.optional(),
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
      "SELECT a.*,COALESCE(c.manager_id,a.standalone_manager_id) AS manager_id,COALESCE(c.client_id,a.standalone_client_id) AS client_id,c.data AS case_data,c.number FROM legalflow.task_assignments a LEFT JOIN legalflow.cases c ON c.id=a.case_id WHERE a.id=$1 FOR UPDATE OF a",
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
  if (!( !write && u.role==="manager" && row.data.attendanceManagerId===u.id && u.status==="Active")) access(u, row, members, write);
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
    u.role === "owner" || (u.role === "manager" && (row.manager_id===u.id || !!(await db.query(
      "SELECT 1 FROM legalflow.task_crew tc JOIN legalflow.task_assignments a ON a.id=tc.assignment_id LEFT JOIN legalflow.cases c ON c.id=a.case_id WHERE tc.user_id=$1 AND COALESCE(a.data->>'attendanceManagerId',c.manager_id,a.standalone_manager_id)=$2 LIMIT 1",
      [key,u.id],
    )).rowCount)) || (!write && key === u.id),
    403,
    "Only this crew member’s attendance manager or the owner can manage this profile.",
  );
  return row;
}
const attendanceDelegate = u => ["owner","manager","staff"].includes(u.role) && can(u,"attendance.approve_all");
taskboard.use((req, res, next) => {
  if(req.user.role==="staff" && attendanceDelegate(req.user)){
    assert((req.method==="GET" && req.path==="/attendance-review") || (req.method==="POST" && /^\/time\/[^/]+\/review$/.test(req.path)) || (req.method==="PATCH" && /^\/time\/[^/]+$/.test(req.path)),403,"This permission grants attendance review access only.");
    return next();
  }
  assert(req.user.role!=='owner'||isSuper(req.user)||attendanceDelegate(req.user)||can(req.user,"taskboard.create")||can(req.user,"taskboard.edit")||["crew.create","crew.edit","crew.delete"].some((key)=>can(req.user,key)),403,'Task Board access requires a crew account management permission.');
  assert(req.user.role!=='manager'||(can(req.user,'cases.details') || attendanceDelegate(req.user) || can(req.user,'taskboard.create') || can(req.user,'taskboard.edit')),403,'Ask the owner to enable case-detail access before using Task Board.');
  const crewAccountRoute = (req.method === "POST" && /^\/crew\/[^/]+\/start-onboarding$/.test(req.path)) || (req.path === "/crew" && req.method === "POST") || (/^\/crew\/[^/]+$/.test(req.path) && ["PATCH", "DELETE"].includes(req.method));
  const serviceAction = (req.method==="POST" && (req.path==="/assignments" || /^\/assignments\/from-cases(?:\/preview)?$/.test(req.path))) ? "taskboard.create" :
    (req.method==="PUT" && /^\/assignments\/[^/]+$/.test(req.path)) || (req.method==="POST" && /^\/assignments\/[^/]+\/onsite-duties\/[^/]+\/assign$/.test(req.path)) ? "taskboard.edit" : null;
  if(serviceAction && ["owner","manager"].includes(req.user.role)) assert(can(req.user,serviceAction),403,"Service assignment permission required.");
  const locationLookup=req.method==="POST" && req.path==="/service-location/geocode" &&
    (can(req.user,"taskboard.create") || can(req.user,"taskboard.edit"));
  if(req.user.role==='manager' && !serviceAction && !locationLookup && req.method!=='GET'  && !(req.method==='POST' && /^\/time\/[^/]+\/review$/.test(req.path)) && !(req.method==='PATCH' && /^\/time\/[^/]+$/.test(req.path)) && !crewAccountRoute && !(req.method==='POST' && /^\/assignments\/[^/]+\/(?:private\/[^/]+\/)?messages\/read$/.test(req.path)))assert(can(req.user,'cases.edit'),403,'Your manager account is read-only. Ask the owner to enable case editing before changing Task Board records.');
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
    clientId: str.optional(),
  }).refine(({ q, caseId }) => Boolean(q) !== Boolean(caseId)).safeParse(req.query);
  assert(lookup.success, 422, "Enter up to 120 characters to search cases.");
  const { q, caseId, clientId } = lookup.data;
  const [condition, values] = scope(req.user);
  const parameter = "$" + (values.length + 1);
  const clientParameter = "$" + (values.length + 2);
  const { rows } = await pool.query(
    `SELECT c.id, c.manager_id AS "managerId", c.client_id AS "clientId", c.number, c.data->>'tenant' AS tenant,
            coalesce(nullif(btrim(c.data->>'residentAddress'), ''), nullif(btrim(c.data->>'address'), ''), '') AS address, c.data->>'ref' AS ref,
            c.data->>'serviceDate' AS date, c.data->>'serviceTime' AS time
       FROM legalflow.cases c
      WHERE ${condition}
        AND (${clientParameter}::text IS NULL OR c.client_id = ${clientParameter})
        AND ${caseId ? `c.id = ${parameter}` : `(strpos(lower(coalesce(c.number, '')), ${parameter}) > 0
          OR strpos(lower(coalesce(c.data->>'tenant', '')), ${parameter}) > 0
          OR strpos(lower(coalesce(nullif(btrim(c.data->>'residentAddress'), ''), nullif(btrim(c.data->>'address'), ''), '')), ${parameter}) > 0
          OR strpos(lower(coalesce(c.data->>'ref', '')), ${parameter}) > 0)`}
      ORDER BY (lower(c.number) = ${parameter}) DESC NULLS LAST, c.created_at DESC, c.id
      LIMIT 26`,
    [...values, caseId ?? q.toLowerCase(), clientId ?? null],
  );
  res.json({ cases: rows.slice(0, 25), hasMore: rows.length > 25 });
});
function assignmentScope(user) {
  if (user.role === "owner") return ["TRUE", []];
  if (user.role === "manager") return ["(COALESCE(c.manager_id,a.standalone_manager_id)=$1 OR a.data->>'attendanceManagerId'=$1 OR EXISTS(SELECT 1 FROM legalflow.task_crew tc WHERE tc.assignment_id=a.id AND tc.user_id=$1))", [user.id]];
  return ["EXISTS(SELECT 1 FROM legalflow.task_crew tc WHERE tc.assignment_id=a.id AND tc.user_id=$1)", [user.id]];
}
taskboard.get("/state", async (req, res) => {
  const u = req.user;
  const [cond, values] = scope(u);
  const cases = (
    await pool.query(
      `SELECT c.id,c.number,c.manager_id,c.data FROM legalflow.cases c WHERE ${cond} ORDER BY c.created_at DESC LIMIT 2000`,
      values,
    )
  ).rows;
  const [jobCondition, jobValues] = assignmentScope(u);
  const focus = str.optional().parse(req.query.assignment);
  const batch = z.array(str).max(100).parse(typeof req.query.batch === "string" ? req.query.batch.split(",") : []);
  const focusParameter = "$" + (jobValues.length + 1);
  const batchParameter = "$" + (jobValues.length + 2);
  const jobs = (
    await pool.query(
      `SELECT a.*, (SELECT u.name FROM legalflow.users u WHERE u.id=COALESCE(NULLIF(a.data->>'attendanceManagerId',''),c.manager_id,a.standalone_manager_id) AND u.deleted_at IS NULL AND u.status='Active' AND u.role IN ('manager','owner')) AS responsible_manager_name, COALESCE(NULLIF(a.data->>'attendanceManagerId',''),c.manager_id,a.standalone_manager_id) AS responsible_manager_id, (SELECT jsonb_object_agg(tc.user_id,worker.name) FROM legalflow.task_crew tc JOIN legalflow.users worker ON worker.id=tc.user_id WHERE tc.assignment_id=a.id) AS crew_names, (SELECT invoice_id FROM legalflow.service_invoice_assignments WHERE assignment_id=a.id) AS service_invoice_id,
        ARRAY(SELECT user_id FROM legalflow.task_crew tc WHERE tc.assignment_id=a.id) AS crew FROM legalflow.task_assignments a LEFT JOIN legalflow.cases c ON c.id=a.case_id WHERE ${jobCondition} ORDER BY (a.id=${focusParameter}) DESC NULLS LAST,(a.id=ANY(${batchParameter}::text[])) DESC,a.data->>'date',a.data->>'time' LIMIT 2000`,
      [...jobValues, focus ?? null, batch],
    )
  ).rows;
  const loadedCaseIds = new Set(cases.map(c => c.id));
  const missingCaseIds = [...new Set(jobs.map(job => job.case_id))]
    .filter(caseId => caseId && !loadedCaseIds.has(caseId));
  if (missingCaseIds.length) {
    const linked = await pool.query(
      `SELECT c.id,c.number,c.manager_id,c.data FROM legalflow.cases c
        WHERE ${cond} AND c.id=ANY($${values.length + 1}::text[])`,
      [...values, missingCaseIds],
    );
    cases.push(...linked.rows);
    if (u.role === "manager") {
      const assigned = await pool.query(
        `SELECT DISTINCT c.id,c.number,c.manager_id,
          jsonb_build_object('residentAddress',c.data->>'residentAddress','address',c.data->>'address',
          'city',c.data->>'city','state',c.data->>'state','zip',c.data->>'zip',
          'county',c.data->>'county','serviceDate',c.data->>'serviceDate','serviceTime',c.data->>'serviceTime') AS data
          FROM legalflow.cases c JOIN legalflow.task_assignments a ON a.case_id=c.id
          LEFT JOIN legalflow.task_crew tc ON tc.assignment_id=a.id
          WHERE (tc.user_id=$1 OR a.data->>'attendanceManagerId'=$1) AND c.id=ANY($2::text[])`, [u.id, missingCaseIds]);
      cases.push(...assigned.rows);
    }
  }
  const people = (
    await pool.query(
      `SELECT u.id,u.name,u.email,u.phone,u.username,u.status,u.avatar_version AS "avatarVersion",p.manager_id,p.data, (SELECT status FROM legalflow.crew_onboarding o WHERE o.member=u.id) AS onboarding_status, (SELECT registration FROM legalflow.crew_onboarding o WHERE o.member=u.id) AS registration_status, EXISTS(SELECT 1 FROM legalflow.onboarding_enrollments e WHERE e.member=u.id) AS onboarding_managed FROM legalflow.users u JOIN legalflow.crew_profiles p ON p.user_id=u.id WHERE u.deleted_at IS NULL AND ${u.role === "owner" ? "TRUE" : u.role === "manager" ? "(p.manager_id=$1 OR EXISTS(SELECT 1 FROM legalflow.task_crew tc JOIN legalflow.task_assignments a ON a.id=tc.assignment_id LEFT JOIN legalflow.cases c ON c.id=a.case_id WHERE tc.user_id=u.id AND (COALESCE(c.manager_id,a.standalone_manager_id)=$1 OR a.data->>'attendanceManagerId'=$1)))" : "u.id=$1"} ORDER BY u.name`,
      u.role === "owner" ? [] : [u.id],
    )
  ).rows;
  const jobIds = jobs.map((j) => j.id);
  const times = (
    await pool.query(
      `SELECT t.*, clock_timestamp() AS attendance_server_now, coalesce(t.ended_at>clock_timestamp(),false) AS future_finish, a.case_id AS attendance_case_id,a.data->>'title' AS attendance_service_title,
          c.number AS attendance_case_number,
          ${dayOverlapDetails("t")} AS attendance_overlaps,
          CASE WHEN t.assignment_id IS NULL THEN coalesce((
           SELECT json_agg(json_build_object('id',s.id,'title',j.data->>'title','start',s.started_at,'end',s.ended_at,'status',s.status,'breaks',s.breaks) ORDER BY s.started_at)
           FROM legalflow.task_time s JOIN legalflow.task_assignments j ON j.id=s.assignment_id
           WHERE s.user_id=t.user_id AND s.started_at<coalesce(t.ended_at,now()) AND coalesce(s.ended_at,now())>t.started_at
          ),'[]') ELSE '[]' END AS attendance_services,
          CASE WHEN t.assignment_id IS NOT NULL THEN
          COALESCE(a.data->>'attendanceManagerId',c.manager_id,a.standalone_manager_id)
        ELSE d.approver END AS "attendance_approver"
       FROM legalflow.task_time t
       LEFT JOIN legalflow.task_assignments a ON a.id=t.assignment_id
       LEFT JOIN legalflow.cases c ON c.id=a.case_id
       LEFT JOIN LATERAL (
         SELECT CASE WHEN count(*) > 0 AND count(DISTINCT COALESCE(s.data->>'attendanceManagerId',sc.manager_id,s.standalone_manager_id))=1
           AND count(COALESCE(s.data->>'attendanceManagerId',sc.manager_id,s.standalone_manager_id))=count(*)
           THEN min(COALESCE(s.data->>'attendanceManagerId',sc.manager_id,s.standalone_manager_id)) END AS approver
         FROM legalflow.task_time ct JOIN legalflow.task_assignments s ON s.id=ct.assignment_id
         LEFT JOIN legalflow.cases sc ON sc.id=s.case_id
         WHERE ct.user_id=t.user_id AND ct.started_at<COALESCE(t.ended_at,now())
           AND COALESCE(ct.ended_at,now())>t.started_at
       ) d ON t.assignment_id IS NULL
       WHERE ${u.role === "owner" || attendanceDelegate(u) ? "TRUE" : u.role === "crew" ? "t.user_id=$1" :
         "COALESCE(CASE WHEN t.assignment_id IS NOT NULL THEN COALESCE(a.data->>'attendanceManagerId',c.manager_id,a.standalone_manager_id) ELSE coalesce((SELECT cp.manager_id FROM legalflow.crew_profiles cp WHERE cp.user_id=t.user_id),d.approver) END,'')=$1"}
       ORDER BY t.started_at DESC LIMIT 3000`,
      u.role === "owner" || attendanceDelegate(u) ? [] : [u.id],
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
      "SELECT id,assignment_id,profile_id,document_id,name,mime,bytes,uploaded_by,at,work_item_id,photo_phase,onsite_duty_kind FROM legalflow.task_files WHERE state='ready' AND (assignment_id=ANY($1::text[]) OR profile_id=ANY($2::text[])) ORDER BY at DESC LIMIT 500",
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
          "SELECT id,name,role,avatar_version AS \"avatarVersion\" FROM legalflow.users WHERE role IN ('owner','manager') AND status='Active' AND deleted_at IS NULL",
        )
      ).rows
    : [];
  const assignableOffice = office(u) ? (await Promise.all(managers.map(async m => {
    const account = await findUser(m.id);
    return account && can(account, "cases.details") ? m : null;
  }))).filter(Boolean) : [];
  res.json({
    workdayGpsEnabled: isWorkdayGpsEnabled(),
    assignableOffice,
    jobs: jobs.map(({ data: { onsiteTimes, duties, onsiteDuties, chatGrants, ...jobData }, ...j }) => ({
      ...jobData,
      duties: office(u) || jobData.leadId===u.id ? duties : Object.fromEntries(Object.entries(duties??{}).filter(([,d])=>d.member===u.id)),
      onsiteDuties: onsiteDuties ? Object.fromEntries(Object.entries(onsiteDuties).filter(([,d])=>office(u)||jobData.leadId===u.id||d.member===u.id)) : undefined,
      onsiteDutyProgress: onsiteDuties ? {completed:Object.keys(onsiteDutyDefinitions).length-pendingOnsiteDuties(onsiteDuties).length,total:Object.keys(onsiteDutyDefinitions).length} : undefined,
      chatGrants: office(u)?chatGrants:undefined,
      crewNames: office(u) || jobData.leadId===u.id ? j.crew_names : undefined,
      onsiteTimes: office(u) ? onsiteTimes : onsiteTimes?.[u.id] ? { [u.id]: onsiteTimes[u.id] } : {},
      ...(u.role === "crew" && jobData.workItems ? {
        workItems: jobData.workItems.map(({ priceCents: _price, ...item }) => item),
      } : {}),
      id: j.id,
      responsibleManager: j.responsible_manager_id ? {id:j.responsible_manager_id,name:j.responsible_manager_name || "Office manager"} : null,
      caseId: j.case_id,
      managerId: j.standalone_manager_id,
      attendanceManagerId: jobData.attendanceManagerId || j.standalone_manager_id || cases.find(c => c.id === j.case_id)?.manager_id,
      serviceInvoiceId: office(u) && ["invoices.view", "invoices.create", "invoices.edit", "invoices.delete"].some(permission => can(u, permission)) ? j.service_invoice_id : undefined,
      version: j.version,
      crew: office(u)||jobData.leadId===u.id?j.crew:[u.id],
    })),
    customers: office(u) ? (await pool.query(
      "SELECT k.id,k.data->>'name' AS name FROM legalflow.clients k WHERE COALESCE(k.data->>'status','Active')='Active' AND ($1::boolean OR EXISTS (SELECT 1 FROM legalflow.cases cc WHERE cc.client_id=k.id AND cc.manager_id=$2) OR EXISTS (SELECT 1 FROM legalflow.task_assignments aa WHERE aa.standalone_client_id=k.id AND aa.standalone_manager_id=$2)) ORDER BY k.data->>'name',k.id", [u.role === "owner", u.id]
    )).rows : [],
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
// Existing crew created before onboarding was introduced may have no form.
taskboard.post("/crew/:id/start-onboarding", async (req,res)=>{
  assert(office(req.user) && can(req.user,"crew.edit"),403,"Crew editing permission required.");
  await transaction(async db=>{
    await profileAccess(db,req.user,req.params.id,true);
    const user=(await db.query("SELECT id FROM legalflow.users WHERE id=$1 AND role='crew' AND status='Active' AND deleted_at IS NULL FOR UPDATE",[req.params.id])).rows[0];
    assert(user,404,"Active crew account not found.");
    assert(!(await db.query("SELECT 1 FROM legalflow.crew_onboarding WHERE member=$1",[user.id])).rowCount,409,
      "An onboarding record already exists. Open the pending employee reviews to check its status.");
    await assignOnboarding(db,user.id,req.user.id,false);
    await audit(db,req.user,user.id,"Crew onboarding started");
  });
  res.status(201).json({ok:true});
});
taskboard.post("/crew", async (req, res) => {
  assert(office(req.user), 403, "Only the office can add crew accounts.");
  assert(can(req.user, "crew.create"), 403, "Crew creation permission required.");
  const v = profileSchema.parse(req.body);

  const hash = await hashPassword(v.password);
  const key = id();
  await transaction(async (db) => {

    await db.query(
      "INSERT INTO legalflow.users(id,name,email,username,password_hash,role,phone,status) VALUES($1,$2,$3,$4,$5,'crew',$6,'Active')",
      [key, v.name, v.email, v.username, hash, v.phone],
    );
    await db.query(
      "INSERT INTO legalflow.crew_profiles(user_id,manager_id,data) VALUES($1,$2,$3)",
      [
        key,
        v.managerId ?? null,
        { arrangement: v.arrangement, area: v.area, onboarding: {} },
      ],
    );
    await db.query("INSERT INTO legalflow.crew_standing(member,rank) VALUES($1,'C1') ON CONFLICT DO NOTHING",[key]);
    await initializePpiMember(db,key);
    await assignOnboarding(db,key,req.user.id);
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
      email: z.string().trim().email().max(254).transform((v) => v.toLowerCase()).optional(),
      username: z.string().trim().min(3).max(64).regex(/^[a-zA-Z0-9_.-]+$/).transform((v) => v.toLowerCase()).optional(),
      password: z.string().min(10).max(128).optional(),
      phone: z.string().max(60).optional(),
      area: z.string().max(500).optional(),
      arrangement: z
        .enum(["Individual", "Own crew lead", "Office crew lead"])
        .optional(),
      onboarding: z.record(z.string().max(3000)).optional(),
      status: z.enum(["Active", "Inactive"]).optional(),
      availabilityPaused: z.boolean().optional(),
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
    const registration=(await db.query("SELECT registration FROM legalflow.crew_onboarding WHERE member=$1",[req.params.id])).rows[0];
    if(v.status==="Active"&&registration&&registration.registration!=="Approved")
      assert(false,409,"Use employee registration approval to activate this account.");
    const admin = req.user.role === "owner" || req.user.role === "manager";
    const accountFields = ["name", "email", "username", "password", "status", "managerId", "arrangement", "availabilityPaused"];
    const changesAccount = accountFields.some((key) => v[key] !== undefined);
    if (changesAccount) assert(can(req.user, "crew.edit"), 403, "Crew editing permission required.");
    assert(
      admin ||
        Object.keys(v).every((k) =>
          ["phone", "area", "onboarding"].includes(k),
        ),
      403,
      "Only office reviewers can change account status, manager or performance.",
    );
    if (v.managerId) assert(v.managerId === p.manager_id, 422, "Select the attendance manager on the service.");
    if (v.email) assert(!(await db.query("SELECT 1 FROM legalflow.users WHERE lower(email)=lower($1) AND id<>$2", [v.email, p.user_id])).rowCount, 409, "Another account already uses this email address.");
    if (v.username) assert(!(await db.query("SELECT 1 FROM legalflow.users WHERE lower(username)=lower($1) AND id<>$2", [v.username, p.user_id])).rowCount, 409, "Another account already uses this username.");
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
    const { name, email, username, password, phone, status, managerId, ...data } = v;
    const hash = password ? await hashPassword(password) : null;
    await db.query(
      "UPDATE legalflow.users SET name=COALESCE($2,name),email=COALESCE($3,email),username=COALESCE($4,username),password_hash=COALESCE($5,password_hash),phone=COALESCE($6,phone),status=COALESCE($7,status),updated_at=now() WHERE id=$1",
      [p.user_id, name ?? null, email ?? null, username ?? null, hash, phone ?? null, status ?? null],
    );
    if (password || status === "Inactive") {
      await db.query("DELETE FROM legalflow.sessions WHERE sess->>'userId'=$1", [p.user_id]);
      await db.query("DELETE FROM legalflow.mobile_sessions WHERE user_id=$1", [p.user_id]);
    }
    await db.query(
      "UPDATE legalflow.crew_profiles SET manager_id=COALESCE($2,manager_id),data=data||$3::jsonb,updated_at=now() WHERE user_id=$1",
      [p.user_id, managerId ?? null, JSON.stringify(data)],
    );
    await audit(db, req.user, p.user_id, "Crew profile updated", p.data, data);
  });
  res.json({ ok: true });
});
taskboard.delete("/crew/:id", async (req, res) => {
  assert(office(req.user), 403, "Only the office can remove crew accounts.");
  assert(can(req.user, "crew.delete"), 403, "Crew removal permission required.");
  await transaction(async (db) => {
    await db.query("SELECT id FROM legalflow.users WHERE id=$1 FOR UPDATE", [req.params.id]);
    const profile = await profileAccess(db, req.user, req.params.id, true);
    assert(!(await db.query("SELECT 1 FROM legalflow.task_time WHERE user_id=$1 AND ended_at IS NULL", [profile.user_id])).rowCount, 409, "This member still has an open clock. Ask them to clock out before removing the account.");
    await db.query("UPDATE legalflow.users SET status='Inactive',updated_at=now() WHERE id=$1", [profile.user_id]);
    await db.query("DELETE FROM legalflow.sessions WHERE sess->>'userId'=$1", [profile.user_id]);
    await db.query("DELETE FROM legalflow.mobile_sessions WHERE user_id=$1", [profile.user_id]);
    await audit(db, req.user, profile.user_id, "Crew account deactivated", null, { status: "Inactive" });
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
    if (key) {
      old = await assignment(db, req.user, key, true);
      assert(!isEditLocked(old.data), 409, "The assignment is locked. Ask the owner to reopen editing.");
    }
    assert(office(req.user), 403, "Only office users can save service assignments.");
    let c;
    if (v.caseId) {
      c = (await db.query("SELECT * FROM legalflow.cases WHERE id=$1 FOR UPDATE", [v.caseId])).rows[0];
      assert(!v.location, 422, "A linked assignment uses its case address.");
    } else {
      assert(v.location && !v.followCase, 422, "Choose a customer and enter the standalone service location.");
      const customer = await db.query("SELECT k.id FROM legalflow.clients k WHERE k.id=$1 AND COALESCE(k.data->>'status','Active')='Active' AND ($2::boolean OR EXISTS (SELECT 1 FROM legalflow.cases cc WHERE cc.client_id=k.id AND cc.manager_id=$3) OR EXISTS (SELECT 1 FROM legalflow.task_assignments aa WHERE aa.standalone_client_id=k.id AND aa.standalone_manager_id=$3))", [v.location.clientId, req.user.role === "owner", req.user.id]);
      assert(customer.rowCount, 422, "Select an active customer.");
      c = { manager_id: old?.standalone_manager_id ?? req.user.id, data: {} };
      if (old) assert(old.standalone_client_id === v.location.clientId, 422, "The customer cannot be changed on a saved service.");
    }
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
      const account = await findUser(member, db);
      assert(account?.status === "Active", 422, "Select an active crew or office account.");
      if (account.role === "crew") {
        const profile = (await db.query("SELECT 1 FROM legalflow.crew_profiles WHERE user_id=$1", [member])).rowCount;
        assert(profile, 422, "Crew profile not found.");
        if (!old?.crew.includes(member)) await requireAssignable(db, member);
      } else {
        assert(old?.crew.includes(member) && ["owner", "manager"].includes(account.role) && can(account, "cases.details"), 422, "Select crew members for service work. Assign attendance managers separately.");
      }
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
    const schedulingMembers = [...new Set(v.crew)].filter(member =>
      !old?.crew.includes(member) || old.data.date !== v.date);
    await requireAvailableOnDay(db,schedulingMembers,v.date);
    if(old && !v.dutyMembers) assert(Object.values(old.data.duties ?? {}).every(d=>d.submitted || v.crew.includes(d.member)),409,"Reassign outstanding property tasks before removing a crew member.");
    if (old && v.workItems) {
      const used = await db.query("SELECT DISTINCT work_item_id::text AS id FROM legalflow.task_files WHERE assignment_id=$1 AND work_item_id IS NOT NULL AND state<>'deleted'", [old.id]);
      assert(used.rows.every(item => v.workItems.some(next => next.id === item.id)), 409,
        "Work items with photos cannot be removed.");
    }
    if (old && (await db.query("SELECT 1 FROM legalflow.service_invoice_assignments WHERE assignment_id=$1", [old.id])).rowCount) {
      assert(v.workItems === undefined || (await db.query("SELECT $1::jsonb = $2::jsonb AS same", [JSON.stringify(v.workItems), JSON.stringify(old.data.workItems ?? [])])).rows[0].same, 409,
        "Work items are locked after the service is invoiced.");
    }
    // New services capture coordinates even when the caller omits the map picker.
    if(!old && !v.servicePoint){
      const d=v.caseId?c.data:v.location;
      const address=[d.residentAddress||d.address,d.city,d.state,d.zip].filter(Boolean).join(", ");
      assert(address,422,"A service address is required.");
      const p=await geocodeAddress(address);
      v.servicePoint={lat:p.lat,lng:p.lng};
    }
    const attendanceManagerId = v.attendanceManagerId || c.manager_id;
    const approver = await db.query("SELECT 1 FROM legalflow.users WHERE id=$1 AND role IN ('owner','manager') AND status='Active' AND deleted_at IS NULL", [attendanceManagerId]);
    assert(approver.rowCount, 422, "Select an active attendance manager for this service.");
    const { caseId, crew, version, dutyMembers, onsiteDutyMembers: onsiteOverrides, ...data } = v;
    if (!old || old.data.onsiteDuties || openForOnsiteDuties(data)) {
      data.onsiteDuties = syncOnsiteDuties(old?.data.onsiteDuties,crew,data.leadId,onsiteOverrides);
      if (data.status === "Completed") requireOnsiteDutiesComplete(data.onsiteDuties);
    } else if (data.status === "Completed" && old.data.status !== "Completed") {
      requireOnsiteDutiesComplete(undefined);
    }
    if (dutyMembers) {
      let duties = {...old?.data.duties};
      const previous = {...duties};
      for (const [kind, member] of Object.entries(dutyMembers)) {
        if ((duties[kind]?.member ?? null) !== member) delete duties[kind];
      }
      for (const [kind, member] of Object.entries(dutyMembers)) {
        if ((previous[kind]?.member ?? null) === member) continue;
        duties = assignPropertyTask({duties}, crew, kind, duties[kind]?.member ?? null, member);
      }
      data.duties = duties;
    }
    data.attendanceManagerId = attendanceManagerId;
    if (data.status === "Completed" && old?.data.status !== "Completed") {
      data.editUntil = editDeadline(data.editWindowHours ?? old?.data.editWindowHours ?? defaultEditWindowHours);
    } else if (old?.data.status === "Completed" && data.status !== "Completed") {
      data.editUntil = null;
    }
    const target = key || id();
    if (key)
      await db.query(
        "UPDATE legalflow.task_assignments SET data=data||$2::jsonb,version=version+1,updated_at=now() WHERE id=$1",
        [key, JSON.stringify(data)],
      );
    else
      await db.query(
        "INSERT INTO legalflow.task_assignments(id,case_id,data,standalone_manager_id,standalone_client_id) VALUES($1,$2,$3,$4,$5)",
        [target, caseId, data, caseId ? null : c.manager_id, caseId ? null : v.location.clientId],
      );
    await db.query("DELETE FROM legalflow.task_crew WHERE assignment_id=$1 AND NOT(user_id=ANY($2::text[]))", [
      target,[...new Set(crew)],
    ]);
    for (const m of [...new Set(crew)])
      await db.query(
        "INSERT INTO legalflow.task_crew(assignment_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
        [target, m],
      );
    await audit(db, req.user, target, "Assignment saved", old?.data, data);
    if (caseId) await activity(
      db,
      req.user,
      caseId,
      "Task Board assignment updated: " + v.title,
    );
    await notify(
      db,
      [c.manager_id],
      "task_assignment",
      "Assignment updated: " + v.title,
      "/task-board",
    );
    for(const member of new Set(crew)){
      const existing=old?.crew.includes(member);
      const key=target+":"+(old?old.version+1:1);
      await automatic(db,existing?"assignment_updated":"assignment_new",key,member,{assignment:v.title},{assignmentId:target,officeRecipients:[c.manager_id],...(!existing?{pushKey:"assignment:"+key,pushData:{type:"assignment",assignmentId:target},pushChannelId:"assignments"}:{})});
    }
    return target;
  });
}
taskboard.post("/assignments", async (req, res) =>
  res.json({ id: await saveJob(req) }),
);
taskboard.put("/assignments/:id", async (req, res) =>
  res.json({ id: await saveJob(req, req.params.id) }),
);
taskboard.post("/assignments/:id/link-case", async (req, res) => {
  assert(office(req.user) && can(req.user, "cases.edit"), 403, "Case edit permission is required.");
  const { caseId } = z.object({ caseId: str }).parse(req.body);
  await transaction(async db => {
    const service = await assignment(db, req.user, req.params.id, true);
    assert(!service.case_id, 409, "This service is already linked to a case file.");
    assert(service.data.status !== "Cancelled", 409, "Cancelled services cannot be linked to a case file.");
    assert(service.standalone_client_id, 409, "This service has no bill-to customer.");
    assert(!(await db.query("SELECT 1 FROM legalflow.service_invoice_assignments WHERE assignment_id=$1", [service.id])).rowCount,
      409, "An invoiced service cannot be linked to a case file.");
    assert(!(await db.query("SELECT 1 FROM legalflow.task_time WHERE assignment_id=$1 AND ended_at IS NULL", [service.id])).rowCount,
      409, "Finish active case work before linking this service.");
    const linkedCase = (await db.query("SELECT * FROM legalflow.cases WHERE id=$1 FOR UPDATE", [caseId])).rows[0];
    assert(linkedCase && manages(req.user, linkedCase), 403, "This case is outside your access.");
    assert(linkedCase.client_id === service.standalone_client_id, 422,
      "Choose a case belonging to the same bill-to customer as this service.");
    await db.query("UPDATE legalflow.task_assignments SET case_id=$2,standalone_manager_id=NULL,standalone_client_id=NULL,version=version+1,updated_at=now() WHERE id=$1",
      [service.id, caseId]);
    await audit(db, req.user, service.id, "Standalone service linked to case", service.data, { ...service.data, caseId });
    await activity(db, req.user, caseId, "Task Board service linked: " + service.data.title);
    await notify(db, [linkedCase.manager_id], "task_assignment", "Service linked to case: " + service.data.title, "/task-board");
    for(const member of service.crew)await automatic(db,"assignment_linked",service.id+":"+linkedCase.id,member,{assignment:service.data.title},{assignmentId:service.id,officeRecipients:[linkedCase.manager_id]});
  });
  res.json({ ok: true });
});
taskboard.post("/assignments/:id/reopen-editing", async (req, res) => {
  assert((req.user.role === "owner" && isSuper(req.user)) || (req.user.role === "manager" && can(req.user,"cases.edit")), 403, "Only an authorized office admin can reopen editing.");
  await transaction(async db => {
    const job = await assignment(db, req.user, req.params.id, true);
    assert(isEditLocked(job.data), 409, "This assignment is not locked.");
    const editUntil = editDeadline(job.data.editWindowHours ?? defaultEditWindowHours);
    await db.query(
      "UPDATE legalflow.task_assignments SET data=jsonb_set(data,'{editUntil}',to_jsonb($2::text)),version=version+1,updated_at=now() WHERE id=$1",
      [job.id, editUntil],
    );
    await audit(db, req.user, job.id, "Assignment editing reopened", { editUntil: job.data.editUntil }, { editUntil });
  });
  res.json({ ok: true });
});

taskboard.post("/assignments/:id/onsite-time", async (req, res) => {
  const { action,position } = z.object({ action: z.enum(onsiteActions),position:z.object({lat:z.number().min(-90).max(90),lng:z.number().min(-180).max(180),accuracy:z.number().nonnegative().nullable()}).optional() }).parse(req.body);
  assert(req.user.role === "crew", 403, "Crew can only record their own onsite times.");
  const times = await transaction(async db => {
    const worker = (await db.query(
      "SELECT status FROM legalflow.users WHERE id=$1 FOR UPDATE", [req.user.id],
    )).rows[0];
    assert(worker?.status === "Active", 403, "This crew account has been deactivated.");
    if(action==="start"||action==="arrival"){
      const access=await workAccess(db,req.user.id);
      assert(!access.blocked,409,"Availability approval is required before starting work.");
      assert(!(await syncGaps(db,req.user.id)).length,409,"Submit the missing GPS report before starting work.");
    }
    const job = await assignment(db, req.user, req.params.id);
    assert(job.crew.includes(req.user.id), 403, "You are not assigned to this service.");
    await requireAssignmentAcceptance(db,req.user.id,job.id);
    const onsiteTimes = job.data.onsiteTimes ?? {};
    const current = onsiteTimes[req.user.id] ?? {};
    if (current[action]) return current;
    assert(job.data.status !== "Cancelled" &&
      (job.data.status !== "Completed" || (action === "departure" && !isEditLocked(job.data))),
      409, "This assignment is closed.");
    const index = onsiteActions.indexOf(action);
    assert(index === 0 || current[onsiteActions[index - 1]], 409,
      "Record " + onsiteActions[index - 1] + " first.");
    if(position && ["arrival","departure"].includes(action))await db.query("INSERT INTO legalflow.field_site_points(assignment_id,user_id,action,lat,lng,accuracy) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING",[job.id,req.user.id,action,position.lat,position.lng,position.accuracy]);
    if(action==="arrival")await recordArrival(db,req.user.id,job.id);
    if(action==="arrival")await db.query("UPDATE legalflow.field_drives SET ended_at=now() WHERE user_id=$1 AND assignment_id=$2 AND ended_at IS NULL",[req.user.id,job.id]);
    const next = { ...current, [action]: new Date().toISOString() };
    await db.query(
      "UPDATE legalflow.task_assignments SET data=jsonb_set(data,'{onsiteTimes}',$2::jsonb),updated_at=now() WHERE id=$1",
      [job.id, JSON.stringify({ ...onsiteTimes, [req.user.id]: next })],
    );
    await audit(db, req.user, job.id, "Onsite " + action, current, next);
    if(action==="arrival"){
      await ppiArrival(db,req.user.id,job);
    }
    return next;
  });
  res.json({ times });
});

taskboard.post("/assignments/:id/onsite-duties/:kind/assign", async (req,res) => {
  const kind=onsiteDutyKind.parse(req.params.kind);
  const {member,version}=z.object({member:str.nullable(),version:z.number().int()}).parse(req.body);
  assert(office(req.user) && can(req.user,"taskboard.edit"),403,"Service assignment permission required.");
  await transaction(async db=>{
    const job=await assignment(db,req.user,req.params.id,true);
    assert(openForOnsiteDuties(job.data),409,"This assignment is closed.");
    assert(job.data.onsiteDuties && job.version===version,409,"Assignment changed. Refresh before reassigning.");
    if(member) {
      const account=await findUser(member,db);
      assert(account?.status==="Active" && job.crew.includes(member),422,"Choose an active assigned team member.");
    }
    const next=syncOnsiteDuties(job.data.onsiteDuties,job.crew,job.data.leadId,{[kind]:member});
    await db.query("UPDATE legalflow.task_assignments SET data=jsonb_set(data,'{onsiteDuties}',$2::jsonb),version=version+1,updated_at=now() WHERE id=$1",[job.id,JSON.stringify(next)]);
    await audit(db,req.user,job.id,"Onsite duty assignment: "+kind,job.data.onsiteDuties[kind],next[kind]);
  });
  res.json({ok:true});
});
taskboard.post("/assignments/:id/onsite-duties/:kind/complete", async (req,res) => {
  const kind=onsiteDutyKind.parse(req.params.kind);
  const result=await transaction(async db=>{
    const job=await assignment(db,req.user,req.params.id);
    const duty=requireOnsiteDutyAccess(job,req.user,kind);
    if(req.user.role==="crew") await requireAssignmentAcceptance(db,req.user.id,job.id);
    if(duty.completedAt) return duty;
    if(onsiteDutyDefinitions[kind].evidence) {
      assert(duty.files?.length,422,"Upload the required evidence before completing this duty.");
      const {rows}=await db.query("SELECT id,mime FROM legalflow.task_files WHERE id=ANY($1::text[]) AND assignment_id=$2 AND uploaded_by=$3 AND onsite_duty_kind=$4 AND state='ready'",[duty.files,job.id,req.user.id,kind]);
      assert(rows.length===new Set(duty.files).size && rows.every(f=>validOnsiteMime(kind,f.mime)),422,"Some onsite evidence is unavailable. Upload it again.");
    }
    const next={...duty,completedAt:new Date().toISOString(),completedBy:req.user.id,completedByName:req.user.name};
    await db.query("UPDATE legalflow.task_assignments SET data=jsonb_set(data,$2::text[],$3::jsonb),version=version+1,updated_at=now() WHERE id=$1",[job.id,["onsiteDuties",kind],JSON.stringify(next)]);
    await audit(db,req.user,job.id,"Complete onsite duty: "+kind,duty,next);
    await db.query("INSERT INTO legalflow.task_updates(id,assignment_id,user_id,text,kind) VALUES($1,$2,$3,$4,$5)",[id(),job.id,req.user.id,"Onsite duty completed: "+onsiteDutyDefinitions[kind].label,"progress update"]);
    return next;
  });
  res.json({duty:result});
});
taskboard.post("/assignments/:id/duty", async (req,res) => {
  const v=z.object({kind:propertyTask,expected:str.nullable(),member:str.nullable()}).parse(req.body);
  await transaction(async db=>{
    const job=await assignment(db,req.user,req.params.id);
    assert(office(req.user),403,"Only office users can assign property tasks.");
    assert(!isEditLocked(job.data) && job.data.status!=="Cancelled",409,"Assignment closed.");
    const duties=assignPropertyTask(job.data,job.crew,v.kind,v.expected,v.member);
    await db.query("UPDATE legalflow.task_assignments SET data=jsonb_set(data,'{duties}',$2::jsonb),version=version+1,updated_at=now() WHERE id=$1",[job.id,JSON.stringify(duties)]);
    await audit(db,req.user,job.id,"Assign "+v.kind,job.data.duties?.[v.kind] ?? null,duties[v.kind] ?? null);
  });
  res.json({ok:true});
});
taskboard.post("/assignments/:id/duty/:kind/submit", async (req,res)=>{
  const kind=propertyTask.parse(req.params.kind);
  await transaction(async db=>{
    const job=await assignment(db,req.user,req.params.id);
    const duty=job.data.duties?.[kind];
    assert(req.user.role==="crew" && duty?.member===req.user.id,403,"Only the assigned crew member can submit this duty.");
    await requireAssignmentAcceptance(db,req.user.id,job.id);
    assert(!isEditLocked(job.data) && job.data.status!=="Cancelled",409,"Assignment closed.");
    assert(duty.files?.length,422,"Upload at least one photo before submitting.");
    const files=await db.query("SELECT id FROM legalflow.task_files WHERE id=ANY($1::text[]) AND assignment_id=$2 AND uploaded_by=$3 AND state='ready'",[duty.files,job.id,req.user.id]);
    assert(files.rowCount===new Set(duty.files).size,422,"Some duty photos are unavailable.");
    const next={...duty,submitted:new Date().toISOString()};
    await db.query("UPDATE legalflow.task_assignments SET data=jsonb_set(data,$2::text[],$3::jsonb),version=version+1,updated_at=now() WHERE id=$1",[job.id,["duties",kind],JSON.stringify(next)]);
    await audit(db,req.user,job.id,"Submit "+kind,duty,next);
    await ppiAction(db,req.user.id,"dutySubmitted","duty:"+job.id+":"+kind+":"+req.user.id,"Property duty submitted: "+kind,req.user.id,job.id);
  });
  res.json({ok:true});
});
const bulkSchedule = jobSchema.pick({ date: true, time: true });
const bulkDetails = jobSchema.pick({
  title: true, minutes: true, status: true, instructions: true, crew: true, leadId: true, workItems: true,
}).extend({
  schedule: bulkSchedule.optional(),
  overrides: z.array(bulkSchedule.extend({ caseId: str })).max(100),
});

taskboard.post(["/assignments/from-cases", "/assignments/from-cases/preview"], async (req, res) => {
  const preview = req.path.endsWith("/preview");
  const { caseIds, fallbackDate, details } = z.object({
    caseIds: z.array(str).min(1).max(100),
    fallbackDate: date,
    details: bulkDetails.optional(),
  }).parse(req.body);
  assert(office(req.user), 403, "Only office users can schedule cases.");
  const result = await transaction(async db => {
    const ids = [...new Set(caseIds)].sort();
    const { rows: cases } = await db.query(
      "SELECT id,number,manager_id,data FROM legalflow.cases WHERE id=ANY($1::text[]) ORDER BY id" + (preview ? "" : " FOR UPDATE"), [ids],
    );
    assert(cases.length === ids.length && cases.every(c => manages(req.user, c)), 403,
      "You can only schedule cases you manage.");
    const { rows: existingRows } = await db.query(
      "SELECT id,data FROM legalflow.task_assignments WHERE id=ANY($1::text[])", [ids.map(id => "case-service-" + id)],
    );
    const existingJobs = new Map(existingRows.map(row => [row.id, row.data]));
    const activeCrew = async (selected = null) => (await db.query(
      `SELECT u.id,u.name FROM legalflow.users u JOIN legalflow.crew_profiles p ON p.user_id=u.id
       WHERE u.status='Active' AND u.deleted_at IS NULL AND ($1::boolean OR p.manager_id=$2)
       AND ($3::text[] IS NULL OR u.id=ANY($3::text[])) ORDER BY u.name,u.id`,
      [req.user.role === "owner", req.user.id, selected],
    )).rows;
    const officeAccounts = async (selected = null) => {
      const rows = (await db.query("SELECT id,name FROM legalflow.users WHERE role IN ('owner','manager') AND status='Active' AND deleted_at IS NULL AND ($1::text[] IS NULL OR id=ANY($1)) ORDER BY name", [selected])).rows;
      return (await Promise.all(rows.map(async row => {
        const account = await findUser(row.id, db);
        return account && can(account, "cases.details") ? row : null;
      }))).filter(Boolean);
    };
    if (preview) return {
      crew: [...await activeCrew(), ...await officeAccounts()],
      cases: cases.map(c => ({
        id: c.id, number: c.number,
        address: [c.data.residentAddress?.trim() || c.data.address?.trim(), c.data.city, c.data.state, c.data.zip].filter(Boolean).join(", "),
        date: date.safeParse(c.data.serviceDate).data,
        time: time.safeParse(c.data.serviceTime).data || "09:00",
        existing: existingJobs.has("case-service-" + c.id),
      })),
    };

    const crew = [...new Set(details?.crew ?? [])];
    const overrides = new Map(details?.overrides.map(row => [row.caseId, row]));
    if (details) {
      assert(!crew.length ? !details.leadId : crew.includes(details.leadId), 422, "Choose a lead from the assigned crew.");
      assert(!crew.length || (await activeCrew(crew)).length + (await officeAccounts(crew)).length === crew.length, 422, "Select active crew available to you.");
      assert([...overrides.keys()].every(key => ids.includes(key)), 422, "An override must belong to a selected case.");
    }
    const assignments = [];
    for (const c of cases) {
      const key = "case-service-" + c.id;
      const existing = existingJobs.get(key);
      if (existing) {
        assignments.push({ id: key, number: c.number, title: existing.title, date: existing.date, created: false });
        continue;
      }
      const override = overrides.get(c.id) ?? details?.schedule;
      const caseDate = date.safeParse(c.data.serviceDate).data;
      assert(!details || override || caseDate, 422, "Choose a date for case " + c.number + ".");
      if (crew.length) await requireAvailableOnDay(db,crew,override?.date ?? caseDate ?? fallbackDate);
      const data = {
        attendanceManagerId: c.manager_id,
        title: details?.title ?? (c.data.type || c.data.title || "Case service"),
        date: override?.date ?? caseDate ?? fallbackDate,
        time: override?.time ?? (time.safeParse(c.data.serviceTime).data || "09:00"),
        followCase: !override && !!caseDate,
        status: details?.status ?? "Scheduled",
        minutes: details?.minutes ?? 60,
        ...(details?.status === "Completed" ? { editUntil: editDeadline(defaultEditWindowHours) } : {}),
        leadId: details?.leadId ?? "",
        instructions: details?.instructions ?? (c.data.instructions || ""),
        checklist: [],
        ...(details?.workItems?.length ? {workItems:details.workItems.map(item=>({...item,id:id()}))} : {}),
      };
      data.onsiteDuties = syncOnsiteDuties(undefined,crew,data.leadId);
      if (data.status === "Completed") requireOnsiteDutiesComplete(data.onsiteDuties);
      const inserted = await db.query(
        "INSERT INTO legalflow.task_assignments(id,case_id,data) VALUES($1,$2,$3) ON CONFLICT (id) DO NOTHING",
        [key, c.id, data],
      );
      if (inserted.rowCount && details) {
        if (crew.length) await db.query(
          "INSERT INTO legalflow.task_crew(assignment_id,user_id) SELECT $1,unnest($2::text[])", [key, crew],
        );
        await audit(db, req.user, key, "Assignment saved", null, data);
        await activity(db, req.user, c.id, "Task Board assignment created: " + data.title);
        await notify(db, [c.manager_id], "task_assignment", "Assignment created: " + data.title,
          "/task-board?assignment=" + encodeURIComponent(key));
        for(const member of new Set(crew))await automatic(db,"assignment_new",key+":1",member,{assignment:data.title},{assignmentId:key,officeRecipients:[c.manager_id],pushKey:"assignment:"+key,pushData:{type:"assignment",assignmentId:key},pushChannelId:"assignments"});
      }
      assignments.push({ id: key, number: c.number, title: data.title, date: data.date, created: !!inserted.rowCount });
    }
    const created = assignments.filter(row => row.created).length;
    return { assignmentIds: assignments.map(row => row.id), assignments, created, existing: ids.length - created };
  });
  res.json(result);
});

taskboard.post("/assignments/duties/bulk", async (req,res) => {
 const changes=z.array(z.object({assignmentId:str,duties:z.array(z.object({kind:propertyTask,member:str.nullable(),expected:str.nullable()})).min(1).max(5)})).min(1).max(100).parse(req.body.assignments);
 assert(new Set(changes.map(x=>x.assignmentId)).size===changes.length,422,"Each property can appear only once.");
 await transaction(async db=>{
  for(const item of changes){
   assert(new Set(item.duties.map(d=>d.kind)).size===item.duties.length,422,"Each duty can appear only once per property.");
   const job=await assignment(db,req.user,item.assignmentId);
   assert(office(req.user),403,"Only office users can assign property tasks.");
   assert(!isEditLocked(job.data)&&job.data.status!=="Cancelled",409,"One of the selected assignments is closed.");
   let duties=job.data.duties??{};
   for(const itemDuty of item.duties) duties=assignPropertyTask({...job.data,duties},job.crew,itemDuty.kind,itemDuty.expected,itemDuty.member);
   await db.query("UPDATE legalflow.task_assignments SET data=jsonb_set(data,'{duties}',$2::jsonb),version=version+1,updated_at=now() WHERE id=$1",[job.id,JSON.stringify(duties)]);
   await audit(db,req.user,job.id,"Bulk property duty assignments",job.data.duties??{},duties);
  }
 });
 res.json({ok:true,properties:changes.length});
});

taskboard.get("/cases/:id/services", async (req, res) => {
  assert(office(req.user), 403, "Only office users can view case services.");
  const c = (await pool.query("SELECT id,manager_id FROM legalflow.cases WHERE id=$1", [req.params.id])).rows[0];
  assert(c && manages(req.user, c), 403, "This case is outside your service assignment access.");
  const { rows } = await pool.query(
    `SELECT a.id,a.data,ia.invoice_id AS "invoiceId",i.number AS "invoiceNumber"
       FROM legalflow.task_assignments a
       LEFT JOIN legalflow.service_invoice_assignments ia ON ia.assignment_id=a.id
       LEFT JOIN legalflow.service_invoices i ON i.id=ia.invoice_id
      WHERE a.case_id=$1 ORDER BY a.data->>'date',a.data->>'time',a.id`, [c.id],
  );
  res.set("Cache-Control", "private, no-store").json(rows.map(row => ({
    evidence: Object.entries(row.data.duties??{}).flatMap(([kind,d])=>(d.files??[]).map(id=>({id,kind}))),
    id: row.id, title: row.data.title, date: row.data.date, time: row.data.time, status: row.data.status,
    ...(["invoices.view", "invoices.create", "invoices.edit", "invoices.delete"].some(permission => can(req.user, permission))
      ? { invoiceId: row.invoiceId, invoiceNumber: row.invoiceNumber } : {}),
  })));
});

taskboard.get("/assignments/:id/service-invoice-preview", async (req, res) => {
  assert(office(req.user) && can(req.user, "invoices.create"), 403, "Invoice creation permission is required.");
  const preview = await transaction(async db => {
    const a = await assignment(db, req.user, req.params.id);
    const prior = await db.query(
      "SELECT i.id,i.number FROM legalflow.service_invoice_assignments ia JOIN legalflow.service_invoices i ON i.id=ia.invoice_id WHERE ia.assignment_id=$1", [a.id],
    );
    if (prior.rowCount) return { alreadyInvoiced: true, invoice: prior.rows[0], lines: [], totalCents: 0, services: [] };
    const { rows: services } = await db.query(
      `SELECT t.id,t.data,t.version FROM legalflow.task_assignments t
        WHERE (t.id=$1 OR ($2::text IS NOT NULL AND t.case_id=$2))
          AND t.data->>'status'='Completed'
          AND NOT EXISTS (SELECT 1 FROM legalflow.service_invoice_assignments ia WHERE ia.assignment_id=t.id)
        ORDER BY t.id`, [a.id, a.case_id],
    );
    assert(services.some(service => service.id === a.id), 422, "Complete this service before creating its invoice.");
    for (const service of services) {
      const lead=service.data.leadId;
      assert(lead,422,"Assign a service lead before invoicing.");
      const required=await db.query("SELECT DISTINCT service_phase FROM legalflow.task_files WHERE assignment_id=$1 AND uploaded_by=$2 AND state='ready' AND service_phase IS NOT NULL",[service.id,lead]);
      const phases=new Set(required.rows.map(r=>r.service_phase));
      assert(phases.has("before") && phases.has("after"),422,"The assigned lead must upload before and after service photos before invoicing " + service.data.title + ".");
    }
    const fileRows = await db.query(
      "SELECT assignment_id,work_item_id::text AS item,photo_phase FROM legalflow.task_files WHERE assignment_id=ANY($1::text[]) AND state='ready' AND work_item_id IS NOT NULL",
      [services.map(service => service.id)],
    );
    const evidence = new Set(fileRows.rows.map(f => [f.assignment_id, f.item, f.photo_phase].join(":")));
    const lines = [], serviceRows = [];
    for (const service of services.sort((x,y) => x.data.date.localeCompare(y.data.date) || x.data.time.localeCompare(y.data.time))) {
      const items = service.data.workItems || [];
      serviceRows.push({ id: service.id, title: service.data.title, date: service.data.date, version: service.version, itemCount: items.length, charge: service.data.invoiceCharge || null });
      if (!items.length && service.data.invoiceCharge) {
        const charge = service.data.invoiceCharge;
        lines.push({ assignmentId: service.id, workItemId: "service-charge", service: service.data.title,
          date: service.data.date, area: "Service charge", description: charge.description,
          priceCents: charge.priceCents, beforePhoto: true, afterPhoto: true });
      }
      for (const item of items) lines.push({
        assignmentId: service.id, workItemId: item.id, service: service.data.title, date: service.data.date,
        area: item.kind === "unit" ? "Unit " + item.unit : item.kind === "grounds" ? "Grounds" : "Other",
        kind: item.kind, unit: item.unit || "", description: item.description, priceCents: Number(item.priceCents) || 0,
        beforePhoto: evidence.has([service.id,item.id,"before"].join(":")),
        afterPhoto: evidence.has([service.id,item.id,"after"].join(":")),
      });
    }
    const customer = (await db.query("SELECT data FROM legalflow.clients WHERE id=$1", [a.client_id])).rows[0];
    return {
      alreadyInvoiced: false,
      customer: customer?.data.name || customer?.data.company || "Customer",
      caseNumber: a.number || null,
      serviceCount: serviceRows.length,
      services: serviceRows,
      lines,
      totalCents: lines.reduce((sum, line) => sum + line.priceCents, 0),
    };
  });
  res.set("Cache-Control", "private, no-store").json(preview);
});

taskboard.post("/assignments/:id/service-invoice-pricing", async (req, res) => {
  assert(office(req.user) && can(req.user, "invoices.create"), 403, "Invoice creation permission is required.");
  const input = z.object({
    version: z.number().int(),
    prices: z.array(z.object({ id: z.string().uuid(), priceCents: z.number().int().min(0).max(100000000) })).max(50),
    charge: z.object({ description: z.string().trim().min(1).max(500), priceCents: z.number().int().min(1).max(100000000) }).optional(),
    additions: z.array(z.object({
      id: z.string().uuid(), kind: z.enum(["unit", "grounds", "other"]),
      unit: z.string().trim().max(100), description: z.string().trim().min(1).max(500),
      priceCents: z.number().int().min(0).max(100000000),
    }).refine(item => item.kind !== "unit" || !!item.unit, "Enter a unit number.")).max(50).optional(),
  }).parse(req.body);
  await transaction(async db => {
    const initial = (await db.query("SELECT case_id FROM legalflow.task_assignments WHERE id=$1", [req.params.id])).rows[0];
    assert(initial, 404, "Assignment not found.");
    await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["service-invoice:" + (initial.case_id || req.params.id)]);
    const a = await assignment(db, req.user, req.params.id, true);
    assert(a.data.status === "Completed", 422, "Complete the service before pricing its invoice.");
    assert(!(await db.query("SELECT 1 FROM legalflow.service_invoice_assignments WHERE assignment_id=$1", [a.id])).rowCount,
      409, "This service has already been invoiced.");
    assert(Number(a.version) === input.version, 409, "This service changed. Close and reopen the invoice review.");
    const items = a.data.workItems || [];
    assert(new Set(input.prices.map(p => p.id)).size === input.prices.length &&
      input.prices.every(p => items.some(item => item.id === p.id)), 422, "Choose existing work items.");
    const additions = input.additions || [];
    assert(items.length + additions.length <= 50 && new Set([...items, ...additions].map(i => i.id)).size === items.length + additions.length,
      422, "Work item IDs must be unique and the limit is 50.");
    assert(!input.charge || (!items.length && !additions.length && !input.prices.length), 422,
      "A single charge cannot be combined with work items.");
    assert(items.length || additions.length || input.charge, 422, "Enter at least one work item.");
    const updatedItems = items.map(item => ({ ...item, priceCents: input.prices.find(p => p.id === item.id)?.priceCents ?? item.priceCents }));
    const update = input.charge ? { invoiceCharge: input.charge } :
      { workItems: [...updatedItems, ...additions], invoiceCharge: null };
    await db.query("UPDATE legalflow.task_assignments SET data=data||$2::jsonb,version=version+1,updated_at=now() WHERE id=$1",
      [a.id, JSON.stringify(update)]);
    await audit(db, req.user, a.id, "Service invoice pricing updated", items.length ? { workItems: items } : { charge: a.data.invoiceCharge }, update);
  });
  res.json({ saved: true });
});

taskboard.post("/assignments/:id/service-invoice", async (req, res) => {
  assert(office(req.user) && can(req.user, "invoices.create"), 403, "Invoice creation permission is required.");
  const invoice = await transaction(async db => {
    const initial = (await db.query("SELECT case_id FROM legalflow.task_assignments WHERE id=$1", [req.params.id])).rows[0];
    assert(initial, 404, "Assignment not found.");
    // Lock case-wide runs before taking assignment locks in deterministic order.
    await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["service-invoice:" + (initial.case_id || req.params.id)]);
    const a = await assignment(db, req.user, req.params.id, true);
    const prior = await db.query(
      "SELECT i.id,i.number FROM legalflow.service_invoice_assignments ia JOIN legalflow.service_invoices i ON i.id=ia.invoice_id WHERE ia.assignment_id=$1", [a.id],
    );
    if (prior.rowCount) return prior.rows[0];
    const { rows: services } = await db.query(
      `SELECT t.id,t.data,t.version FROM legalflow.task_assignments t
        WHERE (t.id=$1 OR ($2::text IS NOT NULL AND t.case_id=$2))
          AND t.data->>'status'='Completed'
          AND NOT EXISTS (SELECT 1 FROM legalflow.service_invoice_assignments ia WHERE ia.assignment_id=t.id)
        ORDER BY t.id FOR UPDATE OF t`, [a.id, a.case_id],
    );
    assert(services.some(service => service.id === a.id), 422, "Complete this service before creating its invoice.");
    for (const service of services) {
      const lead=service.data.leadId;
      assert(lead,422,"Assign a service lead before invoicing.");
      const required=await db.query("SELECT DISTINCT service_phase FROM legalflow.task_files WHERE assignment_id=$1 AND uploaded_by=$2 AND state='ready' AND service_phase IS NOT NULL",[service.id,lead]);
      const phases=new Set(required.rows.map(r=>r.service_phase));
      assert(phases.has("before") && phases.has("after"),422,"The assigned lead must upload before and after service photos before invoicing " + service.data.title + ".");
    }
    const fileRows = await db.query(
      "SELECT assignment_id,work_item_id::text AS item,photo_phase FROM legalflow.task_files WHERE assignment_id=ANY($1::text[]) AND state='ready' AND work_item_id IS NOT NULL",
      [services.map(service => service.id)],
    );
    const evidence = new Set(fileRows.rows.map(f => [f.assignment_id, f.item, f.photo_phase].join(":")));
    const lines = [];
    for (const service of services.sort((x,y) => x.data.date.localeCompare(y.data.date) || x.data.time.localeCompare(y.data.time))) {
      if (!service.data.workItems?.length) {
        const charge = service.data.invoiceCharge;
        assert(charge && Number.isSafeInteger(charge.priceCents) && charge.priceCents > 0, 422,
          "Enter a service price for " + service.data.title + ".");
        lines.push({ service: service.data.title, date: service.data.date, area: "Service charge",
          description: charge.description, priceCents: charge.priceCents });
      }
      for (const item of service.data.workItems || []) {

        lines.push({
          service: service.data.title, date: service.data.date,
          area: item.kind === "unit" ? "Unit " + item.unit : item.kind === "grounds" ? "Grounds" : "Other",
          description: item.description, priceCents: item.priceCents,
        });
      }
    }
    assert(lines.reduce((sum, line) => sum + line.priceCents, 0) > 0, 422,
      "This invoice total is $0.00. Add the correct prices to the work items before creating the invoice.");
    const customer = (await db.query("SELECT data FROM legalflow.clients WHERE id=$1", [a.client_id])).rows[0];
    const number = id();
    const location = a.case_id ? a.case_data : a.data.location;
    const profileRow = (await db.query("SELECT value FROM legalflow.settings WHERE key='company_profile'")).rows[0];
    const company = profileRow ? JSON.parse(profileRow.value) : {};
    const snapshot = {
      company: { name: company.companyName || "LegalFlow", address: company.address || "", email: company.email || "", phone: company.phone || "" },
      customer: customer?.data.name || customer?.data.company || "Customer",
      customerInfo: { name: customer?.data.name || "Customer", company: customer?.data.company || "", address: customer?.data.address || "", email: customer?.data.email || "", phone: customer?.data.phone || "" },
      billingAddress: customer?.data.address || "",
      caseNumber: a.number || null,
      location: [location?.community, location?.residentAddress || location?.address, location?.city, location?.state, location?.zip].filter(Boolean).join(", "),
      lines, totalCents: lines.reduce((sum, line) => sum + line.priceCents, 0),
      date: new Date().toISOString().slice(0, 10),
      dueDate: new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10),
      status: "Draft", taxRate: 0,
    };
    const { rows } = await db.query(
      "INSERT INTO legalflow.service_invoices(id,client_id,case_id,data) VALUES($1,$2,$3,$4) RETURNING id,number",
      [number,a.client_id,a.case_id,snapshot],
    );
    await db.query(
      "INSERT INTO legalflow.service_invoice_assignments(assignment_id,invoice_id) SELECT unnest($1::text[]),$2",
      [services.map(service => service.id),number],
    );
    await audit(db,req.user,a.id,"Service invoice created",null,{ invoiceId:number });
    return rows[0];
  });
  res.json(invoice);
});

taskboard.get("/service-invoices", async (req, res) => {
  assert(office(req.user) && ["invoices.view", "invoices.create", "invoices.edit", "invoices.delete"].some(permission => can(req.user, permission)), 403, "Invoice access is required.");
  const caseId = str.optional().parse(req.query.caseId);
  const search = str.optional().parse(req.query.search);
  const page = Math.max(1, Math.min(10000, Number.parseInt(req.query.page,10) || 1));
  const pageSize = Math.max(10, Math.min(100, Number.parseInt(req.query.pageSize,10) || 50));
  const [condition, values] = assignmentScope(req.user);
  const parameter = "$" + (values.length + 1);
  const { rows } = await pool.query(
    `SELECT i.id,i.number,i.created_at AS "createdAt",i.data->>'customer' AS customer,
            i.data->>'caseNumber' AS "caseNumber",(i.data->>'totalCents')::bigint AS "totalCents",
            COALESCE(i.data->>'status','Draft') AS status,i.data->>'dueDate' AS "dueDate",
            COALESCE(i.data->'customerInfo'->>'email',
              (SELECT c.data->>'email' FROM legalflow.clients c WHERE c.id=i.client_id), '') AS email,i.data
       FROM legalflow.service_invoices i
      WHERE (${parameter}::text IS NULL OR i.case_id=${parameter})
        AND ($${values.length+2}::text IS NULL OR i.number::text ILIKE '%'||$${values.length+2}||'%' OR i.data->>'customer' ILIKE '%'||$${values.length+2}||'%' OR COALESCE(i.data->>'caseNumber','') ILIKE '%'||$${values.length+2}||'%')
        AND EXISTS (SELECT 1 FROM legalflow.service_invoice_assignments ia
          JOIN legalflow.task_assignments a ON a.id=ia.assignment_id
          LEFT JOIN legalflow.cases c ON c.id=a.case_id
          WHERE ia.invoice_id=i.id AND (${condition}))
      ORDER BY i.number DESC LIMIT $${values.length+3} OFFSET $${values.length+4}`, [...values, caseId ?? null,search??null,pageSize,(page-1)*pageSize],
  );
  res.set("Cache-Control", "private, no-store").json(rows);
});
taskboard.get("/service-invoices/count", async (req,res)=>{
  assert(office(req.user) && ["invoices.view", "invoices.create", "invoices.edit", "invoices.delete"].some(permission => can(req.user, permission)),403,"Invoice access is required.");
  const caseId=str.optional().parse(req.query.caseId);
  const search=str.optional().parse(req.query.search);
  const [condition,values]=assignmentScope(req.user);
  const parameter="$"+(values.length+1);
  const summary=(await pool.query(`SELECT count(*)::int AS count,
      count(*) FILTER (WHERE COALESCE(i.data->>'status','Draft')='Draft')::int AS draft,
      count(*) FILTER (WHERE COALESCE(i.data->>'status','Draft') IN ('Sent','Overdue'))::int AS awaiting,
      count(*) FILTER (WHERE i.data->>'status'='Paid')::int AS paid
    FROM legalflow.service_invoices i
    WHERE (${parameter}::text IS NULL OR i.case_id=${parameter})
    AND ($${values.length+2}::text IS NULL OR i.number::text ILIKE '%'||$${values.length+2}||'%' OR i.data->>'customer' ILIKE '%'||$${values.length+2}||'%' OR COALESCE(i.data->>'caseNumber','') ILIKE '%'||$${values.length+2}||'%')
    AND EXISTS (SELECT 1 FROM legalflow.service_invoice_assignments ia JOIN legalflow.task_assignments a ON a.id=ia.assignment_id LEFT JOIN legalflow.cases c ON c.id=a.case_id WHERE ia.invoice_id=i.id AND (${condition}))`,[...values,caseId??null,search??null])).rows[0];
  res.set("Cache-Control","private, no-store").json(summary);
});
taskboard.get("/service-invoices/:id/pdf", async (req, res) => {
  assert(office(req.user) && ["invoices.view", "invoices.create", "invoices.edit", "invoices.delete"].some(permission => can(req.user, permission)),403,"Invoice access is required.");
  const row=(await pool.query("SELECT * FROM legalflow.service_invoices WHERE id=$1",[req.params.id])).rows[0];
  assert(row,404,"Service invoice not found.");
  const assignments=(await pool.query("SELECT assignment_id FROM legalflow.service_invoice_assignments WHERE invoice_id=$1 ORDER BY assignment_id",[row.id])).rows;
  assert(assignments.length,404,"Service invoice not found.");
  for(const item of assignments) await assignment(pool,req.user,item.assignment_id,true);
  const result=await serviceInvoicePdf(row);
  res.type("application/pdf").set("Content-Disposition",`inline; filename="${result.filename}"`).set("Cache-Control","private, no-store").send(result.buffer);
});
taskboard.post("/service-invoices/:id/email", async (req,res,next)=>{
  const assignments=(await pool.query("SELECT assignment_id FROM legalflow.service_invoice_assignments WHERE invoice_id=$1 ORDER BY assignment_id",[req.params.id])).rows;
  assert(assignments.length,404,"Service invoice not found.");
  for(const item of assignments) await assignment(pool,req.user,item.assignment_id,true);
  next();
},staffEmail);
taskboard.post("/service-invoices/:id/public-link", async (req,res) => {
  assert(office(req.user) && ["invoices.view", "invoices.create", "invoices.edit"].some(permission => can(req.user, permission)),403,"Invoice access is required.");
  const row=(await pool.query("SELECT * FROM legalflow.service_invoices WHERE id=$1",[req.params.id])).rows[0];
  assert(row,404,"Service invoice not found.");
  const assignments=(await pool.query("SELECT assignment_id FROM legalflow.service_invoice_assignments WHERE invoice_id=$1 ORDER BY assignment_id",[row.id])).rows;
  assert(assignments.length,404,"Service invoice not found.");
  for(const item of assignments) await assignment(pool,req.user,item.assignment_id,true);
  const link=await transaction(async db=>{
    await db.query("UPDATE legalflow.service_invoices SET data=data||$2::jsonb WHERE id=$1 AND COALESCE(data->>'status','Draft')='Draft'",[row.id,JSON.stringify({status:"Sent",sentAt:new Date().toISOString()})]);
    return issueServiceInvoiceLink(row.id,req.user.id,db);
  });
  res.json(link);
});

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

privateChat(taskboard,assignment,signalChat);
officeChatRoutes(taskboard);
driveRoutes(taskboard,assignment);
travelComplianceRoutes(taskboard,assignment);
reportRoutes(taskboard);
insightRoutes(taskboard);
standingRoutes(taskboard);
ppiRoutes(taskboard);
availabilityRoutes(taskboard);
securityComplianceRoutes(taskboard);
visitRoutes(taskboard);
shareRoutes(taskboard,assignment,audit);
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
        WHERE m.assignment_id=$1 AND member_id IS NULL AND legalflow.content_message_visible($3,m.user_id,m.moderated_at) AND ($2::bigint IS NULL OR m.id<$2::bigint)
        ORDER BY m.id DESC LIMIT 51`,
      [a.id, before ?? null,req.user.id],
    );
    return { messages: rows.slice(0, 50).reverse(), hasOlder: rows.length > 50 };
  });
  res.set("Cache-Control", "private, no-store").json(result);
});

taskboard.post("/assignments/:id/messages", async (req, res) => {
  res.status(409).json({error:"Select a private property conversation in the updated Task Board."});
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
    if(req.user.role==="crew") await requireAssignmentAcceptance(db,req.user.id,a.id);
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
      assert(req.user.role === "crew" && a.data.leadId === req.user.id && a.crew.includes(req.user.id), 403,
        "Only the assigned service lead can submit work for review.");
      assert(a.data.reviewState !== "Pending review",409,"This service is already awaiting review.");
      requireOnsiteDutiesComplete(a.data.onsiteDuties);
      const pendingDuties = Object.entries(a.data.duties ?? {}).filter(([,d]) => d.member && (!d.submitted || !d.files?.length)).map(([kind])=>kind);
      assert(!pendingDuties.length,409,"Waiting for assigned crew to submit: "+pendingDuties.join(", ")+".");
      const photos = await db.query(
        "SELECT service_phase FROM legalflow.task_files WHERE assignment_id=$1 AND uploaded_by=$2 AND state='ready' AND service_phase IS NOT NULL",
        [a.id, a.data.leadId]);
      const phases = new Set(photos.rows.map(p=>p.service_phase));
      assert(phases.has("before") && phases.has("after"),422,"The assignment lead must upload both service photos before submitting.");
      if (req.user.role==="crew") {
        const standingData=await standing(db,req.user,req.user.id);
        assert(!standingData.violations.length,409,"Resolve your restrictions before submitting work.");
      }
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
    if (a.case_id) await activity(db, req.user, a.case_id, v.text, kind);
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
    .object({ accept: z.boolean(), feedback: z.string().max(5000), reasonCode:z.enum(["quality","missingPhotos"]).optional() })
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
    if(v.accept) requireOnsiteDutiesComplete(a.data.onsiteDuties);
    const next = {
      reviewState: v.accept ? "Accepted" : "Changes requested",
      reviewFeedback: v.feedback,
      ...(v.accept ? { status: "Completed", editUntil: editDeadline(a.data.editWindowHours ?? defaultEditWindowHours) } : {}),
    };
    await db.query(
      "UPDATE legalflow.task_assignments SET data=data||$2::jsonb,version=version+1 WHERE id=$1",
      [a.id, JSON.stringify(next)],
    );
    await audit(db, req.user, a.id, "Service review", a.data, next);
    for(const member of a.crew)await ppiAction(db,member,v.accept?"reviewAccepted":v.reasonCode==="missingPhotos"?"missingPhotos":"reviewChanges","review:"+a.id+":"+member+":"+a.version,"Service review: "+(v.accept?"accepted":v.reasonCode==="missingPhotos"?"missing photos":"changes requested"),req.user.id,a.id);
    if (a.case_id) await activity(
      db,
      req.user,
      a.case_id,
      (v.accept ? "Crew work accepted. " : "Changes requested: ") + v.feedback,
    );
    for(const member of a.crew)await automatic(db,v.accept?"service_accepted":"service_changes",a.id+":"+a.version,member,{assignment:a.data.title,reason:v.feedback},{assignmentId:a.id});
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
      extendDrive:z.boolean().optional(),
      breakMinutes:z.union([z.literal(15),z.literal(30),z.literal(45),z.literal(60)]).optional(),
      confirm: z.boolean().optional(),
      serviceOnly: z.boolean().optional(),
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
    if(v.action==="day-start"||v.action==="case-start"||v.action==="resume"){
      assert(!(await workAccess(db,req.user.id)).blocked,409,"Availability approval is required before starting work.");
      assert(!(await syncGaps(db,req.user.id)).length,409,"Submit the missing GPS report before starting work.");
    }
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
        "UPDATE legalflow.task_time SET ended_at=$2,breaks=$3,break_started_at=NULL,status=$4 WHERE id=$1",
        [t.id, now, JSON.stringify(breaks), t.assignment_id ? "Recorded" : "Pending"],
      );
    };
    if(v.action==="day-finish" && v.extendDrive){
      const extended=await db.query("UPDATE legalflow.field_drives SET extended=true WHERE user_id=$1 AND ended_at IS NULL AND override_until>now() RETURNING id",[req.user.id]);
      assert(extended.rowCount,409,"An active office authorization is required to extend this drive.");
    }
    if(["break","case-start","day-finish","day-start"].includes(v.action) && !(v.action==="day-finish" && v.extendDrive)) await db.query("UPDATE legalflow.field_drives SET ended_at=now() WHERE user_id=$1 AND ended_at IS NULL",[req.user.id]);
    if(["break","day-finish"].includes(v.action)) await db.query(
      "UPDATE legalflow.shift_location_sessions SET ended_at=now() WHERE member=$1 AND ended_at IS NULL",[req.user.id]);
    if (v.action === "day-start") {
      assert(
        !day,
        409,
        "Your day clock is already running. Refresh the timer.",
      );
      await create(null);
    }
    if (v.action === "case-start") {
      assert(day && !day.break_started_at,409,"Clock in and resume your workday before starting service attendance.");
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
      await requireAssignmentAcceptance(db,req.user.id,a.id);
      assert(a.data.onsiteTimes?.[req.user.id]?.arrival,409,
        "Record your site arrival before starting service attendance.");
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
      if (!day && !v.serviceOnly) await create(null);
      if (a.data.leadId === req.user.id) {
        const before = await db.query("SELECT 1 FROM legalflow.task_files WHERE assignment_id=$1 AND uploaded_by=$2 AND service_phase='before' AND state='ready' LIMIT 1",[a.id,req.user.id]);
        assert(before.rowCount,422,"Upload the service before photo before starting the assignment timer.");
      }
      await create(a.id);
    }
    if (["break", "resume"].includes(v.action)) {
      assert(day, 409, "Clock in before recording a break.");
      for (const t of [day, job].filter(Boolean)) {
        if (v.action === "break") {
          assert(!t.break_started_at, 409, "Your break is already running.");
          await db.query(
            "UPDATE legalflow.task_time SET break_started_at=$2,break_minutes=$3 WHERE id=$1",
            [t.id, now,v.breakMinutes ?? null],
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
      // The locked clock belongs to this crew member. Closing it must remain
      // possible even if the assignment was reassigned or closed.
      await close(job);
    }
    if (v.action === "day-finish") {
      assert(day, 409, "Your day clock is already closed.");
      assert(
        !job || v.confirm,
        409,
        "A case timer is still running. Confirm Finish case and clock out to close both clocks.",
      );
      if (job) {
        const a=await assignment(db,req.user,job.assignment_id);
        if(a.data.leadId===req.user.id) {
          const after=await db.query("SELECT 1 FROM legalflow.task_files WHERE assignment_id=$1 AND uploaded_by=$2 AND service_phase='after' AND state='ready' LIMIT 1",[a.id,req.user.id]);
          assert(after.rowCount,422,"Upload the service after photo before clocking out.");
        }
        await close(job);
      }
      await close(day);
    }
    await audit(db, req.user, req.user.id, "Clock: " + v.action, null, {
      at: now,
      assignmentId: v.assignmentId,
    });
  });
  res.json({ ok: true });
});
// Legacy mobile clients may still submit a service record. It remains
// reference-only and never enters the payroll approval queue.
taskboard.post("/time/:id/submit",async(req,res)=>{
  assert(req.user.role==="crew",403,"Crew access required.");
  await transaction(async db=>{
    const t=(await db.query("SELECT * FROM legalflow.task_time WHERE id=$1 FOR UPDATE",[req.params.id])).rows[0];
    assert(t && t.user_id===req.user.id && t.assignment_id && t.ended_at,404,"Service time not found.");
    await db.query("UPDATE legalflow.task_time SET status=CASE WHEN status='Approved' THEN status ELSE 'Recorded' END WHERE id=$1",[t.id]);
  });
  res.json({ok:true});
});
taskboard.get("/attendance-review", async (req,res) => {
  assert(attendanceDelegate(req.user),403,"Attendance approval permission required.");
  const rows=(await pool.query(`SELECT t.id,t.user_id,u.name AS crew_name,t.assignment_id,
    a.data->>'title' AS service_name,t.started_at,t.ended_at,t.submitted_at,t.status,t.breaks,
    clock_timestamp() AS attendance_server_now, coalesce(t.ended_at>clock_timestamp(),false) AS future_finish,
    ${dayOverlapDetails("t")} AS attendance_overlaps,
    coalesce((SELECT json_agg(json_build_object('id',s.id,'title',j.data->>'title','start',s.started_at,'end',s.ended_at,'status',s.status,'breaks',s.breaks) ORDER BY s.started_at)
     FROM legalflow.task_time s JOIN legalflow.task_assignments j ON j.id=s.assignment_id
     WHERE s.user_id=t.user_id AND s.started_at<t.ended_at AND coalesce(s.ended_at,now())>t.started_at),'[]') AS services
    FROM legalflow.task_time t JOIN legalflow.users u ON u.id=t.user_id
    LEFT JOIN legalflow.task_assignments a ON a.id=t.assignment_id
    WHERE t.status='Pending' AND t.assignment_id IS NULL AND t.ended_at IS NOT NULL
    ORDER BY COALESCE(t.submitted_at,t.ended_at) DESC LIMIT 500`)).rows;
  res.set("Cache-Control","private, no-store").json(rows);
});
async function requireDayReviewAccess(db,user,t) {
    const approvers = (await db.query("SELECT DISTINCT COALESCE(a.data->>'attendanceManagerId',c.manager_id,a.standalone_manager_id) AS approver FROM legalflow.task_time t JOIN legalflow.task_assignments a ON a.id=t.assignment_id LEFT JOIN legalflow.cases c ON c.id=a.case_id WHERE t.user_id=$1 AND t.started_at<$3 AND COALESCE(t.ended_at,now())>$2", [t.user_id,t.started_at,t.ended_at || new Date()])).rows;
    const profile=(await db.query("SELECT manager_id FROM legalflow.crew_profiles WHERE user_id=$1",[t.user_id])).rows[0];
    assert(attendanceDelegate(user) || (user.role === "manager" && (profile?.manager_id===user.id || approvers.length > 0 && approvers.every(a => a.approver === user.id))), 403, "Only the responsible attendance manager can approve this day.");
}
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
    assert(!t.assignment_id,409,"Service time is reference only. Approve the day attendance for payroll.");
    await requireDayReviewAccess(db,req.user,t);
    assert(
      t.ended_at,
      409,
      "This clock is still running. Ask the member to clock out first.",
    );
    assert(t.status==="Pending",409,"The crew member must submit this record before approval.");
    await requireElapsedAttendance(db,t);
    assert(
      t.status !== "Approved",
      409,
      "These hours have already been approved. Refresh the report.",
    );
    if (!t.assignment_id) {
      const standingData=await standing(db,{role:"owner"},t.user_id);
      assert(!standingData.violations.length,409,"Resolve crew restrictions before approving day time.");
      const overlap = await db.query(
        `SELECT 1 FROM legalflow.task_time o JOIN legalflow.task_time t ON t.id=$1
         WHERE ${dayOverlapPredicate("o","t")} LIMIT 1`,
        [t.id],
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
    if (!t.assignment_id) await syncAttendanceEarnings(db,t.user_id,[t.started_at,t.ended_at]);
    await audit(db, req.user, t.id, "Time approved", t, { status: "Approved" });
    await automatic(db,"attendance_approved",t.id,t.user_id,{date:formatDay(t.started_at)});
    const earnings=(await db.query(`SELECT COALESCE(sum(incentive_amount),0) AS total FROM legalflow.ppi_slots WHERE member=$1 AND approved AND slot_start >= $2 AND slot_end <= $3`,[t.user_id,t.started_at,t.ended_at])).rows[0];
    if(Number(earnings.total)>0)await automatic(db,"ppi_approved",t.id,t.user_id,{date:formatDay(t.started_at),amount:Number(earnings.total).toFixed(2)});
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
    assert(t.status!=="Approved",409,"Approved attendance cannot be changed.");
    if (t.assignment_id) {
      assert(req.user.role!=="staff" && (req.user.role!=="manager" || can(req.user,"cases.edit")),403,"Service correction permission required.");
      await assignment(db, req.user, t.assignment_id, true);
    } else {
      await requireDayReviewAccess(db,req.user,t);
    }
    assert(t.ended_at, 409, "Finish the running timer before correcting it.");
    await db.query(
      "UPDATE legalflow.task_time SET started_at=$2,ended_at=$3,breaks=$4,status='Pending',reviewed_by=NULL,reviewed_at=NULL WHERE id=$1",
      [t.id, v.start, v.end, JSON.stringify(intervals)],
    );
    if (t.assignment_id)
      await db.query(
        "UPDATE legalflow.task_time SET status='Pending',reviewed_by=NULL,reviewed_at=NULL WHERE user_id=$1 AND assignment_id IS NULL AND status<>'Approved' AND (started_at<$3 AND ended_at>$2 OR started_at<$5 AND ended_at>$4)",
        [t.user_id, t.started_at, t.ended_at, v.start, v.end],
      );
    if (!t.assignment_id) await syncAttendanceEarnings(db,t.user_id,[t.started_at,t.ended_at,v.start,v.end]);
    await audit(db, req.user, t.id, "Correction: " + v.reason, t, v);
    if(!t.assignment_id)await automatic(db,"attendance_corrected",t.id+":"+id(),t.user_id,{date:formatDay(v.start),reason:v.reason});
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
    .object({
      assignmentId: str.optional(), profileId: str.optional(),
      onsiteDutyKind: onsiteDutyKind.optional(),
      dutyKind: propertyTask.optional(), lockCount: z.coerce.number().int().min(0).max(9999).optional(),
      servicePhase: z.enum(["before","after"]).optional(),
      workItemId: z.string().uuid().optional(), phase: z.enum(["before", "after"]).optional(),
    }).refine(x => !x.onsiteDutyKind || (x.assignmentId && !x.profileId && !x.dutyKind && !x.workItemId && !x.phase && !x.servicePhase && x.lockCount===undefined), "Choose one onsite evidence category.")
    .refine(x => !x.servicePhase || (x.assignmentId && !x.workItemId && !x.phase && !x.dutyKind), "Choose only one photo category.")
    .refine(x => x.workItemId || x.phase ? !!(x.assignmentId && x.workItemId && x.phase) : true)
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
  if (v.dutyKind) assert(v.assignmentId && !v.workItemId && (v.dutyKind!=="LOC" || v.lockCount!=null),422,"Choose an assignment and enter a lock count for LOC.");
  if (v.workItemId || v.dutyKind || v.servicePhase) assert(mime.startsWith("image/"), 422, "Before and after evidence must be photos.");
  if(v.onsiteDutyKind) assert(validOnsiteMime(v.onsiteDutyKind,mime),422,"Upload a photo, or a photo/PDF for paperwork.");
  const hash = createHash("sha256")
    .update(v.onsiteDutyKind ? "onsite-evidence:" : "")
    .update(v.dutyKind ? req.user.id+":"+v.dutyKind+":" : "")
    .update(v.servicePhase ? req.user.id + ":service:" + v.servicePhase + ":" : "")
    .update(v.workItemId ? v.workItemId + ":" + v.phase + ":" : "")
    .update(req.file.buffer).digest("hex");
  await transaction(async (db) => {
    if (v.assignmentId) {
      const a = await assignment(db, req.user, v.assignmentId);
      caseId = a.case_id;
      if(req.user.role==="crew") await requireAssignmentAcceptance(db,req.user.id,a.id);
      if(req.user.role==="crew") assert(v.onsiteDutyKind || v.dutyKind || v.servicePhase || (v.workItemId && a.data.leadId===req.user.id),403,"Upload photos to your assigned property duty or required lead photo slot.");
      if(v.onsiteDutyKind) {
        const duty=requireOnsiteDutyAccess(a,req.user,v.onsiteDutyKind);
        assert(!duty.completedAt,409,"This onsite duty is already completed.");
      }
      if(v.servicePhase) {
        assert(req.user.role==="crew" && a.data.leadId===req.user.id && a.crew.includes(req.user.id),403,"Only the assigned lead can upload required service photos.");
        assert(!["Completed","Cancelled"].includes(a.data.status),409,"This service is closed.");
        if(v.servicePhase==="after") {
          const started=await db.query("SELECT 1 FROM legalflow.task_time WHERE assignment_id=$1 AND user_id=$2 LIMIT 1",[a.id,req.user.id]);
          const onsite = a.data.onsiteTimes?.[req.user.id];
          assert(started.rowCount || onsite?.start || onsite?.end,422,"Record site Start or start the service timer before uploading the after photo.");
        }
      }
      if(v.dutyKind){
        assert(a.data.duties?.[v.dutyKind]?.member===req.user.id && !isEditLocked(a.data) && a.data.status!=="Cancelled",403,"This task is unavailable.");

      }
      if (v.workItemId && req.user.role==="crew") assert(a.data.leadId===req.user.id,403,"Only the lead can upload work item photos.");
      if (v.workItemId) assert(a.data.workItems?.some(item => item.id === v.workItemId), 422, "Choose an item on this assignment.");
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
      if(v.onsiteDutyKind) {
        assert(existing.onsite_duty_kind===v.onsiteDutyKind && existing.uploaded_by===req.user.id,409,"This evidence was already uploaded to a different onsite duty or by another member. Choose a separate photo or file.");
        if(existing.state==="ready") {
          const job=await assignment(db,req.user,v.assignmentId);
          const duty=requireOnsiteDutyAccess(job,req.user,v.onsiteDutyKind);
          if(!duty.files?.includes(existing.id)) {
            const next={...duty,files:[...(duty.files??[]),existing.id]};
            await db.query("UPDATE legalflow.task_assignments SET data=jsonb_set(data,$2::text[],$3::jsonb),version=version+1,updated_at=now() WHERE id=$1",[job.id,["onsiteDuties",v.onsiteDutyKind],JSON.stringify(next)]);
            await audit(db,req.user,job.id,"Restore onsite evidence: "+v.onsiteDutyKind,duty,next);
          }
        }
      }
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
      "INSERT INTO legalflow.task_files(id,assignment_id,profile_id,name,mime,bytes,dropbox_path,upload_hash,uploaded_by,work_item_id,photo_phase,service_phase,onsite_duty_kind) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)",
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
        v.workItemId ?? null,
        v.phase ?? null,
        v.servicePhase ?? null,
        v.onsiteDutyKind ?? null,
      ],
    );
  });
  if (complete) return res.json({ id: key, alreadyUploaded: true });
  // This path is reserved by the server for these exact bytes, so interrupted uploads are safely resumable.
  await dropbox.uploadReservedFile(path, req.file.buffer);
  await transaction(async (db) => {
    const onsiteJob=v.onsiteDutyKind ? await assignment(db,req.user,v.assignmentId) : null;
    const reserved = (
      await db.query(
        "SELECT * FROM legalflow.task_files WHERE id=$1 FOR UPDATE",
        [key],
      )
    ).rows[0];
    if (reserved.state === "ready") return;
    if (v.assignmentId) {
      const job=onsiteJob || await assignment(db,req.user,v.assignmentId);
      if(v.onsiteDutyKind) {
        const duty=requireOnsiteDutyAccess(job,req.user,v.onsiteDutyKind);
        assert(!duty.completedAt,409,"This onsite duty was completed during upload.");
        const next={...duty,files:[...new Set([...(duty.files??[]),key])]};
        await db.query("UPDATE legalflow.task_assignments SET data=jsonb_set(data,$2::text[],$3::jsonb),version=version+1,updated_at=now() WHERE id=$1",[job.id,["onsiteDuties",v.onsiteDutyKind],JSON.stringify(next)]);
        await audit(db,req.user,job.id,"Upload onsite evidence: "+v.onsiteDutyKind,duty,next);
      }
      if(v.dutyKind){
        const duty=job.data.duties?.[v.dutyKind];
        assert(duty?.member===req.user.id && !isEditLocked(job.data) && job.data.status!=="Cancelled",409,"This task changed during upload.");
        const submittedAt=new Date().toISOString();
        const next={...duty,submitted:undefined,...(duty.submitted?{lastEditedAt:submittedAt}:{}),files:[...(duty.files || []),key],...(v.dutyKind==="LOC"?{lockCount:v.lockCount}:{})};
        await db.query("UPDATE legalflow.task_assignments SET data=jsonb_set(data,$2::text[],$3::jsonb),updated_at=now() WHERE id=$1",[job.id,["duties",v.dutyKind],JSON.stringify(next)]);
        await audit(db,req.user,job.id,"Upload "+v.dutyKind,duty,next);
      }
    }
    else await profileAccess(db, req.user, v.profileId);
    if (caseId && !v.onsiteDutyKind) {
      // Older installations may lack the default collection referenced by task uploads.
      // Ensure the system collection exists before linking the case document.
      const collectionId = v.dutyKind ? v.dutyKind.toLowerCase() :
        (mime.startsWith("image/") || mime.startsWith("video/") ? "other-visuals" : "general-docs");
      await db.query(
        "INSERT INTO legalflow.file_collections(id,name,section,position) VALUES($1,$2,$3,99) ON CONFLICT(id) DO NOTHING",
        [collectionId, v.dutyKind || (collectionId === "other-visuals" ? "Other visuals" : "Other documents"),
          collectionId === "general-docs" ? "docs" : "visuals"],
      );
      await db.query(
        "INSERT INTO legalflow.documents(id,case_id,name,mime,bytes,kind,dropbox_path,uploaded_by,state,approval,collection_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'ready','pending',$9)",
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
          v.dutyKind ? v.dutyKind.toLowerCase() : (mime.startsWith("image/") || mime.startsWith("video/") ? "other-visuals" : "general-docs"),
        ],
      );
      await syncReviewAlerts(db,[{caseId,collectionId:v.dutyKind ? v.dutyKind.toLowerCase() : (mime.startsWith("image/") || mime.startsWith("video/") ? "other-visuals" : "general-docs")}],{bump:true});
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
      [key, caseId && !v.onsiteDutyKind ? key : null],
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
        `SELECT id,assignment_id,profile_id,name,mime,bytes,at,work_item_id,photo_phase,service_phase,onsite_duty_kind,uploaded_by,(SELECT name FROM legalflow.users WHERE id=uploaded_by) AS uploader_name FROM legalflow.task_files WHERE ${column}=$1 AND state='ready' ORDER BY at DESC,id DESC LIMIT 60 OFFSET $2`,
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

locationRoutes(taskboard,assignment);
