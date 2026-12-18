import { can } from "../services/access.service.js";
import { assert } from "../utils/errors.js";
export const office = (u) => ["owner", "manager"].includes(u?.role);
export const manages = (u, c) =>
  u.role === "owner" || (u.role === "manager" && c.manager_id === u.id);
export function access(u, c, members = [], write = false) {
  assert(u?.status === "Active", 401, "Please sign in again.");
  assert(
    write
      ? manages(u, c)
      : manages(u, c) || (u.role !== "crew" && can(u,"taskboard.view_all")) || (["crew", "manager"].includes(u.role) && members.includes(u.id)),
    403,
    "This assignment is not assigned to your account. Ask its case manager to check the crew assignment.",
  );
}
export function netHours(t, now = Date.now()) {
  const end = t.ended_at ? Date.parse(t.ended_at) : now;
  return Math.max(
    0,
    (end -
      Date.parse(t.started_at) -
      (t.breaks || []).reduce(
        (s, b) => s + Date.parse(b.end) - Date.parse(b.start),
        0,
      ) -
      (t.break_started_at ? end - Date.parse(t.break_started_at) : 0)) /
      3600000,
  );
}
export const onboardingQuestions = [
  "Full legal name",
  "Preferred contact number",
  "Emergency contact name",
  "Emergency contact phone",
  "Service counties/cities",
  "Available days",
  "Available hours",
  "Relevant experience",
  "Services/skills",
  "Tools/equipment available",
  "Transport availability",
  "Crew arrangement",
  "Additional crew members",
  "Safety training",
  "Insurance/document details",
  "Office communication preferences",
];
