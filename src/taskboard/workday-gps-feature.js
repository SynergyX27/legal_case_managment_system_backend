import {env} from "../config/env.js";
import {assert} from "../utils/errors.js";

// Backend-owned, opt-in feature flag. No client or database configuration can override it.
export function isWorkdayGpsEnabled(){return env.WORKDAY_GPS_ENABLED===true;}
export function requireWorkdayGpsEnabled(){
 assert(isWorkdayGpsEnabled(),409,"Workday location sharing is disabled.");
}
export async function closeDisabledWorkdayGpsSessions(db){
 if(isWorkdayGpsEnabled())return;
 // Preserve historical points and close only active workday sessions. Drive GPS uses separate tables.
 await db.query("UPDATE legalflow.shift_location_sessions SET ended_at=now() WHERE ended_at IS NULL");
 // Pending inferred-visit candidates are transient, not established historical visits.
 await db.query("DELETE FROM legalflow.security_visit_candidates");
}
