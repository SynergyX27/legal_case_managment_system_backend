import test from "node:test";
import assert from "node:assert/strict";
import {access,boardAdmin,publishedIdentity,walkieKey} from "../src/connect/policy.js";
const crew={id:"c1",role:"crew"}, other={id:"c2",role:"crew"}, client={id:"x",role:"customer"};
const manager={id:"m",role:"manager"}, owner={id:"o",role:"owner"};
const board={kind:"crew",direction:"two_way",archived_at:null};
const thread={kind:"board",subject_id:"c1"};
test("status is individual and read-only",()=>{
 assert.deepEqual(access(crew,{thread:{kind:"status",subject_id:"c1"}}),{read:true,send:false});
 assert.deepEqual(access(other,{thread:{kind:"status",subject_id:"c1"}}),{read:false,send:false});
});
test("board conversations are private with delegated office access",()=>{
 assert.deepEqual(access(crew,{thread,board,subjectMember:true}),{read:true,send:true});
 for(const u of [other,client,manager])assert.deepEqual(access(u,{thread,board,subjectMember:true}),{read:false,send:false});
 assert.deepEqual(access(manager,{thread,board,staff:true,subjectMember:true}),{read:true,send:true});
 assert.deepEqual(access(owner,{thread,board,subjectMember:true}),{read:true,send:true});
 assert.equal(access(crew,{thread,board,subjectMember:false}).read,false);
 assert.deepEqual(access({id:"s",role:"staff"},{thread,board,staff:true,subjectMember:true}),{read:true,send:true});
 assert.deepEqual(access(manager,{thread,board,staff:true,subjectMember:false}),{read:true,send:false});
});
test("one-way and archived board rules",()=>{
 assert.deepEqual(access(crew,{thread,board:{...board,direction:"one_way"},subjectMember:true}),{read:true,send:false});
 assert.equal(access(manager,{thread,board:{...board,direction:"one_way"},staff:true,subjectMember:true}).send,true);
 assert.deepEqual(access(manager,{thread,board:{...board,archived_at:"now"},staff:true,subjectMember:true}),{read:true,send:false});
});
test("customer board is isolated",()=>{
 const t={kind:"board",subject_id:"x"},b={kind:"customer",direction:"two_way"};
 assert.equal(access(client,{thread:t,board:b,subjectMember:true}).send,true);
 assert.equal(access(crew,{thread:t,board:b,subjectMember:true}).read,false);
 assert.equal(access({...crew,id:"x"},{thread:t,board:b,subjectMember:true}).read,false);
});
test("site group active membership and closure history",()=>{
 const t={kind:"site"};
 assert.deepEqual(access(crew,{thread:t,assigned:true,assignmentStatus:"In progress"}),{read:true,send:true});
 assert.equal(access(other,{thread:t,assigned:false}).read,false);
 assert.equal(access(client,{thread:t,assigned:true}).read,false);
 assert.deepEqual(access(crew,{thread:{...t,closed_at:"now"},closedMember:true,assignmentStatus:"Completed"}),{read:true,send:false});
 assert.deepEqual(access(other,{thread:{...t,closed_at:"now"},closedMember:false,assigned:true}),{read:false,send:false});
 assert.equal(access(crew,{thread:{...t,closed_at:"now"},closedMember:true,assignmentStatus:"In progress"}).send,false);
});
test("walkie requires both assigned and peer identity",()=>{
 const t={kind:"walkie",peer_a:"c1",peer_b:"c2"};
 assert.deepEqual(access(crew,{thread:t,assigned:true,peerAssigned:true}),{read:true,send:true});
 assert.deepEqual(access(crew,{thread:t,assigned:true,peerAssigned:false}),{read:true,send:false});
 assert.equal(access({...crew,id:"c3"},{thread:t,assigned:true,peerAssigned:true}).read,false);
 assert.equal(access(crew,{thread:{...t,closed_at:"now"},closedMember:true}).send,false);
 assert.equal(walkieKey("a","c1","c2"),walkieKey("a","c2","c1"));
 assert.notEqual(walkieKey("a","c1","c2"),walkieKey("b","c1","c2"));
 assert.throws(()=>walkieKey("a","c1","c1"));
});
test("anonymous sender identity and explicit admin permission",()=>{
 const v=publishedIdentity({kind:"board",actorId:"m",actorName:"Bridget",actorRole:"manager",viewerId:"c1"});
 assert.deepEqual(v,{authorName:"Compliance",own:false});
 assert.equal(publishedIdentity({kind:"status",actorId:"m",actorName:"Bridget",actorRole:"manager",viewerId:"c1"}).authorName,"RELMM");
 assert.equal(boardAdmin(owner),true);assert.equal(boardAdmin(manager),false);
 assert.equal(boardAdmin({...manager,permissions:{"connect.manage":true}}),true);
 assert.equal(boardAdmin({...crew,permissions:{"connect.manage":true}}),false);
});
