import {assert} from "../utils/errors.js";

// Acceptance is per crew member and assignment. Call inside the mutation transaction.
export async function requireAssignmentAcceptance(db,member,assignment){
 const row=(await db.query("SELECT accepted_at FROM legalflow.ppi_invitations WHERE member=$1 AND assignment_id=$2",[member,assignment])).rows[0];
 assert(row?.accepted_at,409,"Accept this assignment before recording work. Service details remain available to view.");
}
