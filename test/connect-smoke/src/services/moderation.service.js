import {assert} from "../utils/errors.js";
export async function requireTerms(){}
export async function assertNotBlocked(db,a,b){if(a===b||!b)return;const r=await db.query("SELECT legalflow.content_pair_blocked($1,$2) AS blocked",[a,b]);assert(!r.rows[0].blocked,403,"Blocked");}
