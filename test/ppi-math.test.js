import test from "node:test";
import assert from "node:assert/strict";
import {defaults,threshold,incentive,eligibleSeconds,overlapSeconds,bonusRate} from "../src/taskboard/ppi-math.js";
test("threshold and class incentive follow client examples",()=>{
 assert.equal(threshold(80),40);assert.equal(threshold(75),43.75);
 assert.equal(threshold(70),45);assert.equal(threshold(65),43.75);assert.equal(threshold(64.9),null);
 assert.equal(incentive(60,80,"C3",defaults).rate,4);
 assert.equal(incentive(60,64.9,"C3",defaults).rate,0);
 assert.equal(incentive(40.5,80,"C1",{...defaults,increment:.5}).rate,.1);
 assert.equal(incentive(40.5,80,"C1",{...defaults,rounding:"whole"}).rate,0);
});
test("limits and overlapping time",()=>{
 assert.equal(eligibleSeconds(900,7100,0,{...defaults,dailyHours:8,fraction:.25}),100);
 assert.equal(eligibleSeconds(900,0,40*3600-60,defaults),60);
 const d=n=>new Date(n*1000);
 assert.equal(overlapSeconds([[d(0),d(100)],[d(50),d(150)]],[[d(80),d(90)]],0,150000),140);
 assert.equal(bonusRate(70),.10);
});
