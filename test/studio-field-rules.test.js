import test from "node:test";
import assert from "node:assert/strict";
import {fieldRulesSchema,fieldValuesSchema,validateRules,validateValues} from "../src/services/studio-fields.service.js";
const fields=[{name:"Extras",kind:"signerCheckbox"},{name:"Agree",kind:"signerCheckbox"},{name:"Choice",kind:"dropdown"},{name:"Plan",kind:"radio"}];
const rules=fieldRulesSchema.parse({Extras:{required:true,label:"Extras",options:["A","B","C"]},Agree:{required:false},Choice:{required:true,options:["One","Two"]},Plan:{required:false,options:["Day","Night"]}});
const values={Extras:["C","A"],Agree:true,Choice:"One"};
test("multiple checkbox values validate and flatten in sender-defined order",()=>{
 validateRules(fields,rules);
 const output=validateValues(fields,rules,fieldValuesSchema.parse(values));
 assert.equal(output.Extras,"A, C");
 assert.equal(output.Agree,"Yes");
 assert.equal(output.Choice,"One");
 assert.equal(output.Plan,"");
});
test("rejects invalid, duplicate, missing or wrong-typed checkbox choices and inappropriate option settings",()=>{
 for(const bad of [[],["A","A"],["missing"],true,"A"]){
  assert.throws(()=>validateValues(fields,rules,{...values,Extras:bad}));
 }
 assert.throws(()=>validateValues(fields,rules,{...values,Agree:["A"]}));
 assert.throws(()=>validateValues(fields,rules,{...values,Choice:["One"]}));
 assert.throws(()=>validateRules(fields,{...rules,Extras:{required:true,options:["A","A"]}}));
 assert.throws(()=>fieldRulesSchema.parse({Extras:{required:true,options:["bad\nvalue"]}}));
 const optional=validateValues(fields,{...rules,Extras:{...rules.Extras,required:false}},{...values,Extras:[]});
 assert.equal(optional.Extras,"");
});
