import test from "node:test";
import assert from "node:assert/strict";
import { caseInput } from "../src/validators/schemas.js";
import { catalogFor, fields, fieldDefinitions, loadCasePlaceholderRows } from "../src/services/case-placeholder-catalog.js";
import { resolveValues } from "../src/services/document-automation.service.js";
const owner={role:"owner",status:"Active"};
const layout={paper:"letter",landscape:false,margin:"normal"};
const template=(codes,mappings={})=>({layout,mappings,blocks:[{type:"paragraph",paragraph:{runs:[{text:codes.map(c=>"(@"+c+")").join(" | ")}]}}]});
test("every editable case form scalar is represented by a direct or human-readable relationship field",()=>{
  const mapped=new Set(Object.values(fields));
  const relationships={clientId:"client.name",workspaceId:"workspace.name",staffId:"staff.name",managerId:"manager.name"};
  const excluded=new Set(["id","custom"]);
  for(const key of Object.keys(caseInput.shape)){
    if(excluded.has(key))continue;
    assert.ok(mapped.has(relationships[key]||key),key+" is missing from the placeholder catalog");
  }
  for(const existing of ["znme","tscne","dtxc","plaintiff","address","title","service_date","court","county","city","state","zip","ref","client_name","client_email","recipient_email"]) assert.ok(Object.hasOwn(fields,existing));
  assert.equal(new Set(fieldDefinitions.map(d=>d.code)).size,fieldDefinitions.length);
});
test("all built-in sources resolve using stored data, relations, dates, and zero amounts",()=>{
  const data=Object.fromEntries(fieldDefinitions.filter(d=>!d.source.includes(".")).map(d=>[d.source,"sample "+d.source]));
  Object.assign(data,{moneyOwed:0,monthlyRent:500,paidInvoiceTotal:0,amountCleared:0,balanceOwed:0,squareFeet:0,custom:{flag:false}});
  const row={number:"C-3",created_at:"2027-01-01T09:15:00Z",updated_at:"2027-01-02T01:00:00Z",staff_name:"Assigned Staff",manager_name:"Case Manager",workspace_name:"Oak Community",client:{name:"Customer",company:"Customer LLC",phone:"123",address:"Client Main St",email:"c@example.com",status:"Active"},data};
  const values=resolveValues(template([...Object.keys(fields),"custom_flag"],{custom_flag:"custom.flag"}),row,{recipient_email:"recipient@example.com"},"2027-01-02");
  assert.ok(Object.values(values).every(v=>v!==""));
  assert.equal(values.ref_id,"sample refId");
  assert.equal(values.tscne,"C-3");
  assert.equal(values.created_date,"2027-01-01");
  assert.equal(values.updated_date,"2027-01-02");
  assert.equal(values.assigned_staff,"Assigned Staff");
  assert.equal(values.case_manager,"Case Manager");
  assert.equal(values.community_workspace,"Oak Community");
  assert.equal(values.client_company,"Customer LLC");
  assert.equal(values.monthly_rent,"500.00");
  assert.equal(values.money_owed,"0.00");
  assert.equal(values.square_feet,"0");
  assert.equal(values.custom_flag,"false");
  assert.equal(resolveValues(template(["unit","dtxc"]),null,{},"2027-01-02").unit,"");
});
test("catalog hides financial fields from restricted staff and internal notes from customers",()=>{
  const restricted={role:"staff",role_profile:"custom",status:"Active",permissions:{"cases.details":true,"cases.financials":false}};
  const staff=catalogFor(restricted,[{id:"abc",label:"Pet name"}]);
  assert.ok(!staff.fields.balance_owed&&!staff.sources.includes("moneyOwed"));
  assert.ok(staff.fields.notes&&staff.fields.service_instructions);
  assert.ok(staff.reservedCodes.includes("balance_owed"));
  assert.equal(staff.sourceLabels["custom.abc"],"Pet name");
  const customer=catalogFor({role:"customer",status:"Active"});
  assert.ok(customer.fields.balance_owed&&!customer.fields.notes&&!customer.fields.service_instructions);
  assert.ok(catalogFor(owner).fields.notes);
});
test("case balance read reuses paid invoice totals and discards unscoped cases",async()=>{
  const rows=[{id:"a",number:"A",data:{moneyOwed:500,status:"Pending"}},{id:"b",number:"B",data:{moneyOwed:999,status:"Pending"}}];
  const queries=[];
  const db={query:async(sql,params)=>{queries.push({sql,params});return {rows:sql.includes("FROM legalflow.invoices")?[{case_id:"a",data:{status:"Paid",caseId:"a",lines:[{qty:1,price:125.50}],taxRate:0}}]:rows};}};
  const result=await loadCasePlaceholderRows(db,["a","b"],owner,(_u,c)=>c.id==="a",true);
  assert.equal(result.length,1);
  assert.deepEqual(queries[1].params,[["a"]]);
  assert.equal(result[0].data.balanceOwed,374.50);
  assert.equal(result[0].data.amountCleared,125.50);
  assert.equal(result[0].data.paidInvoiceTotal,125.50);
});
