import {assert} from "../utils/errors.js";

// Use database time after acquiring the attendance lock.
export async function requireElapsedAttendance(db,record){
 const {rows:[check]}=await db.query(
  "SELECT $1::timestamptz > clock_timestamp() AS future",[record.ended_at]);
 assert(!check.future,409,"Attendance finishes in the future. Wait until the finish time or correct the pending record.");
}
