import test from "node:test";
import assert from "node:assert/strict";
import {requireAssignmentAcceptance} from "../src/taskboard/assignment-acceptance.js";
test("service work requires the individual crew member's accepted assignment",async()=>{
 const rows=new Map([["crew1:job1",{accepted_at:new Date()}],["crew2:job1",{accepted_at:null}]]);
 const db={query:async(sql,[member,job])=>({rows:rows.has(member+":"+job)?[rows.get(member+":"+job)]:[]})};
 await requireAssignmentAcceptance(db,"crew1","job1");
 await assert.rejects(requireAssignmentAcceptance(db,"crew2","job1"));
 await assert.rejects(requireAssignmentAcceptance(db,"crew1","job2"));
});
