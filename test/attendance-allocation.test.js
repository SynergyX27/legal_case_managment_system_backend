import test from "node:test";
import assert from "node:assert/strict";
import {allocateAttendance} from "../src/taskboard/attendance-allocation.js";
const at=t=>"2026-01-01T"+t+":00Z";
const record=(id,start,end,status,breaks=[])=>({id,started_at:at(start),ended_at:at(end),status,breaks});
const slot=(start,end,worked,base,incentive,approved)=>({slot_start:at(start),slot_end:at(end),worked_seconds:worked,base_amount:base,incentive_amount:incentive,approved});
test("splits interval earnings without double counting overlapping records",()=>{
 const r=allocateAttendance([slot("08:00","10:00",7200,40,100,false)],
  [record("approved","08:00","09:00","Approved"),record("pending","08:30","10:00","Pending")]);
 assert.equal(r.get("approved").incentive,50);
 assert.equal(r.get("pending").incentive,50);
 assert.equal(r.get("pending").approvedIncentive,0);
});
test("approved amounts and breaks follow the posted ledger",()=>{
 const r=allocateAttendance([slot("08:00","10:00",5400,30,75,true)],
  [record("one","08:00","10:00","Approved",[{start:at("09:00"),end:at("09:30")}])]);
 assert.equal(r.get("one").worked,5400);
 assert.equal(r.get("one").approvedBase,30);
 assert.equal(r.get("one").approvedIncentive,75);
});
