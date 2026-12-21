import test from "node:test";
import assert from "node:assert/strict";
import {latePoints} from "../src/taskboard/travel-rules.js";
test("ETA grace and late point boundaries",()=>{
 assert.equal(latePoints(300),0);
 assert.equal(latePoints(301),2);
 assert.equal(latePoints(900),2);
 assert.equal(latePoints(960),3);
 assert.equal(latePoints(1860),4);
 assert.equal(latePoints(2760),5);
 assert.equal(latePoints(6000,5,3),3);
});
