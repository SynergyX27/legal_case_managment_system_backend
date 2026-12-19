import { assert } from "../utils/errors.js";
// Crew can submit files only to cases with a service currently assigned to them.
export async function crewCaseAccess(u, caseId, db) {
  const row = (await db.query(
    `SELECT c.* FROM legalflow.cases c WHERE c.id=$1 AND EXISTS (
      SELECT 1 FROM legalflow.task_assignments a JOIN legalflow.task_crew tc ON tc.assignment_id=a.id
      WHERE a.case_id=c.id AND tc.user_id=$2 AND a.data->>'status' IS DISTINCT FROM 'Cancelled'
    )`, [caseId,u.id])).rows[0];
  assert(u.role === "crew" && u.status === "Active" && row,404,"Assigned case not found");
  return row;
}
export async function caseFileAccess(u, caseId, db, options={}) {
  if (u.role === "crew") return crewCaseAccess(u,caseId,db);
  const { accessibleCase } = await import("../models/case.model.js");
  return accessibleCase(u,caseId,db,options);
}
export async function collectionInCase(db,id,caseId) {
  const row=(await db.query("SELECT * FROM legalflow.file_collections WHERE id=$1 AND (case_id IS NULL OR case_id=$2)",[id,caseId])).rows[0];
  assert(row,422,"Choose a collection belonging to this case");
  return row;
}
