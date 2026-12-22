import test from "node:test";
import assert from "node:assert/strict";
import {defaults,threshold,incentive,eligibleSeconds,overlapSeconds} from "../src/taskboard/ppi-math.js";
import {standingState} from "../src/taskboard/standing-policy.js";
test("PPI rate, multiplier, eligibility and hour boundaries",()=>{
 for(const [rank,rate] of [["C1",2],["C2",3],["C3",4]])
  assert.equal(incentive(60,80,rank,defaults).rate,rate);
 for(const [k,t] of [[100,0],[80,40],[75,43.75],[70,45],[65,43.75],[64.9,null]])
  assert.equal(threshold(k),t);
 assert.equal(incentive(60,64.9,"C3",defaults).rate,0);
 assert.equal(standingState(70,-6,0,new Date(),30).status,"Deactivated");
 assert.equal(standingState(70,-5,0,new Date(),30).status,"Active");
 assert.equal(incentive(60,65,"C3",defaults).rate,3.25);
 for(const inc of [.5,.75,1,1.5])
  assert.equal(incentive(40+inc,80,"C3",{...defaults,increment:inc}).rate,.2);
 for(const fraction of [.25,.5,.75,1]){
  const s={...defaults,dailyHours:8,fraction,weeklyHours:40};
  assert.equal(eligibleSeconds(3600*12,0,0,s),8*3600*fraction);
  assert.equal(eligibleSeconds(900,8*3600*fraction,0,s),0);
  assert.equal(eligibleSeconds(900,0,40*3600-120,s),120);
 }
 const d=n=>new Date(n*1000);
 assert.equal(overlapSeconds([[d(0),d(100)],[d(50),d(150)]],[[d(80),d(90)]],0,150000),140);
});
