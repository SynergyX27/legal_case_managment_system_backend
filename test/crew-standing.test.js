import test from "node:test";
import assert from "node:assert/strict";
import {standingState} from "../src/taskboard/standing-policy.js";
test("KPI boundaries and colors",()=>{
 for(const [score,status,color] of [[100,"Active","#2563eb"],[90,"Active","#2563eb"],[80,"Active","#16834a"],[74,"Active","#b77900"],[65,"Active","#dc2626"],[64.9,"Deactivated","#171717"]]){
  const s=standingState(score,0,0,new Date(),30);assert.equal(s.status,status);assert.equal(s.color,color);
 }
});
test("restrictions persist after KPI recovery and inactivity is configurable",()=>{
 const now=Date.now();
 assert.equal(standingState(64,1,1,now,30,now).status,"Restricted");
 assert.equal(standingState(80,0,0,now-3*86400000,2,now).status,"Inactive");
 assert.equal(standingState(null,0,0,now,30,now).score,75);
 assert.equal(standingState(null,20,0,now,30,now).score,95);
 assert.equal(standingState(null,40,0,now,30,now).score,100);
 assert.equal(standingState(null,-11,0,now,30,now).status,"Deactivated");
 assert.equal(standingState(null,0,0,now,30,now,80).score,80);
 assert.equal(standingState(90,2,0,now,30,now,75).score,92);
});
