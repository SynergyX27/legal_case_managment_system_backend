import { z } from "zod";
import { assert } from "../utils/errors.js";

// Separate from property duties, attendance and performance scoring.
export const onsiteDutyDefinitions = Object.freeze({
  "site-group-photo": { label: "Site visuals — Group photo", evidence: "photo" },
  "community-photo": { label: "Site visuals — Community photo", evidence: "photo" },
  "communication-group-photo": { label: "Onsite communication — Group picture", evidence: "photo" },
  "contact-management": { label: "Made contact with Management", evidence: null },
  "contact-maintenance": { label: "Made contact with Maintenance", evidence: null },
  "speak-deputies": { label: "Speak to the Deputies", evidence: null },
  "paperwork-copy": { label: "Copy of the paperwork", evidence: "document" },
});
export const onsiteDutyKind = z.enum(Object.keys(onsiteDutyDefinitions));
export const onsiteDutyMembers = z.record(onsiteDutyKind,z.string().trim().min(1).max(200).nullable());

export function syncOnsiteDuties(previous, crew, lead, overrides = {}) {
  const next = {};
  const defaultMember = crew.includes(lead) ? lead : null;
  for (const kind of Object.keys(onsiteDutyDefinitions)) {
    const prior = previous?.[kind];
    const explicit = Object.hasOwn(overrides, kind);
    const selected = overrides[kind];
    if (prior?.completedAt) {
      assert(!explicit || selected === (prior.auto ? null : prior.member), 409,
        "Completed onsite duties cannot be reassigned.");
      next[kind] = prior;
      continue;
    }
    if (explicit && selected !== null) assert(crew.includes(selected), 422, "Choose an assigned team member.");
    // A manually assigned worker stays assigned until removed or reset to auto.
    const auto = explicit ? selected === null : prior?.auto !== false || !crew.includes(prior.member);
    const member = auto ? defaultMember : (explicit ? selected : prior.member);
    next[kind] = { member, auto, files: prior?.member === member ? (prior.files ?? []) : [] };
  }
  return next;
}
export const openForOnsiteDuties = data => !["Completed","Cancelled"].includes(data.status);
export function pendingOnsiteDuties(duties) {
  return Object.keys(onsiteDutyDefinitions).filter(kind => {
    const d = duties?.[kind];
    return !d?.member || !d.completedAt || d.completedBy !== d.member ||
      (onsiteDutyDefinitions[kind].evidence && !d.files?.length);
  });
}
export function requireOnsiteDutiesComplete(duties) {
  const pending = pendingOnsiteDuties(duties);
  assert(!pending.length, 409, "Complete all onsite duties first: " + pending.map(k => onsiteDutyDefinitions[k].label).join("; ") + ".");
}
export function requireOnsiteDutyAccess(job,user,kind) {
  assert(openForOnsiteDuties(job.data),409,"This assignment is closed.");
  const duty = job.data.onsiteDuties?.[kind];
  assert(user.status === "Active" && job.crew.includes(user.id) && duty?.member === user.id,403,
    "Only the assigned team member can complete this onsite duty.");
  return duty;
}
export function validOnsiteMime(kind,mime) {
  const evidence=onsiteDutyDefinitions[kind].evidence;
  return !!evidence && (mime.startsWith("image/") || (evidence==="document" && mime==="application/pdf"));
}
