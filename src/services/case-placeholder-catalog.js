// Explicit allowlist of document-safe case fields, aligned with CaseForm and the
// case detail page. Never expose arbitrary database columns or nested objects.
import { can } from "./access.service.js";
import { caseAmounts, withCaseBalances } from "./case-balance.service.js";
const groups = {
  "Case details": [
    ["ref_id","refId","REF ID#"], ["ref","ref","REF CL# (client reference)"],
    ["tscne","number","Case number"], ["attorney","attorney","Attorney"],
    ["plaintiff","plaintiff","Plaintiff"], ["title","title","Case title"],
    ["case_type","type","Case type"], ["case_description","description","Case description"],
    ["case_status","status","Case status"], ["priority","priority","Priority"],
    ["court","court","Court"], ["jurisdiction","jurisdiction","Jurisdiction"],
    ["created_date","created_at","Case created date"], ["updated_date","updated_at","Case updated date"],
  ],
  "Customer": [
    ["client_name","client.name","Assigned customer / client name"],
    ["client_company","client.company","Client company"],
    ["client_email","client.email","Client email"], ["client_phone","client.phone","Client phone"],
    ["client_address","client.address","Client address"], ["client_status","client.status","Client status"],
    ["community_workspace","workspace.name","Community workspace"],
  ],
  "Property & tenant": [
    ["community","community","Apartment community"], ["neighborhood","neighborhood","Neighborhood"],
    ["property_type","propertyType","Property type"], ["unit","unit","Suite / Unit #"],
    ["square_feet","squareFeet","SF (square feet)"], ["znme","residentName","Tenant / resident name"],
    ["resident_phone","residentPhone","Resident phone"], ["address","residentAddress","Tenant / property address"],
    ["county","county","County"], ["city","city","City"], ["state","state","Property state"],
    ["zip","zip","ZIP code"], ["notes","notes","Additional notes", "internal"],
  ],
  "Financials": [
    ["money_owed","moneyOwed","Original case balance (USD)","financial"],
    ["paid_amount","paidInvoiceTotal","Paid amount (USD)","financial"],
    ["amount_cleared","amountCleared","Amount cleared (USD)","financial"],
    ["balance_owed","balanceOwed","Remaining balance owed (USD)","financial"],
    ["monthly_rent","monthlyRent","Monthly rent (USD)","financial"],
    ["last_payment_date","lastPaymentDate","Last rental payment date","financial"],
  ],
  "Data / service": [
    ["service_date","serviceDate","Setout / service date"], ["service_time","serviceTime","Setout / service time"],
    ["assigned_staff","staff.name","Assigned / responsible staff"],
    ["case_manager","manager.name","Case manager"], ["service_location","serviceLocation","Service location"],
    ["service_instructions","instructions","Service instructions","internal"],
  ],
  "Visit details": [
    ["vis_lo","visLO","VIS - LO"], ["vis_to","visTO","VIS - TO"],
    ["vis_ri","visRI","VIS - RI (Visual Repair Item)"], ["locs","locs","LOCS"], ["lbx","lbx","LBX"],
  ],
  "System": [["dtxc","today","Current date"]],
  "Manual fields": [["recipient_email","manual","Recipient email (manual value)"]],
};
export const fieldDefinitions=Object.entries(groups).flatMap(([group,rows])=>rows.map(([code,source,label,access])=>({code,source,label,group,access})));
export const fields=Object.fromEntries(fieldDefinitions.map(d=>[d.code,d.source]));
export const sources=[...new Set(fieldDefinitions.map(d=>d.source))];
export function allowedFieldDefinitions(user){
  return fieldDefinitions.filter(d=>d.access==="internal"?user.role!=="customer":d.access==="financial"?user.role==="customer"||can(user,"cases.financials"):true);
}
export function allowedSources(user){return new Set(allowedFieldDefinitions(user).map(d=>d.source));}
export function catalogFor(user,custom=[]){
  const defs=allowedFieldDefinitions(user);
  return {
    fields:Object.fromEntries(defs.map(d=>[d.code,d.source])),
    fieldDefinitions:defs.map(({access,...d})=>d),
    sources:[...new Set([...defs.map(d=>d.source),...custom.map(f=>"custom."+f.id)])],
    sourceLabels:{...Object.fromEntries(defs.map(d=>[d.source,d.source==="manual"?"Manual input":d.label])),...Object.fromEntries(custom.map(f=>["custom."+f.id,f.label||f.id]))},
    reservedCodes:Object.keys(fields),
  };
}
export const defaultSource=(code)=>Object.hasOwn(fields,code)?fields[code]:"manual";
const monetary=new Set(["moneyOwed","paidInvoiceTotal","amountCleared","balanceOwed","monthlyRent"]);
export function fieldValue(source,c,today){
  if(source==="today")return today;
  if(source==="manual"||!c)return undefined;
  if(source==="number")return c.number;
  if(source==="created_at"||source==="updated_at"){
    const value=c[source];if(value==null)return undefined;
    const d=new Date(value);return Number.isNaN(d.getTime())?undefined:d.toISOString().slice(0,10);
  }
  if(source==="staff.name")return c.staff_name;
  if(source==="manager.name")return c.manager_name;
  if(source==="workspace.name")return c.workspace_name;
  if(source.startsWith("client.")){
    const key=source.slice(7);
    return key==="company"?(c.client?.company||c.client?.name):c.client?.[key];
  }
  if(source.startsWith("custom."))return c.data?.custom?.[source.slice(7)];
  const val=c.data?.[source];
  if(monetary.has(source)&&val!==undefined&&val!==null&&val!==""&&Number.isFinite(Number(val)))return Number(val).toFixed(2);
  return val;
}
// One scoped case query, plus the same paid-invoice calculation used on Case Files.
export async function loadCasePlaceholderRows(db,ids,user,visible,needFinancial){
  const rows=(await db.query(`SELECT c.*,cl.data AS client,s.name AS staff_name,m.name AS manager_name,w.name AS workspace_name
    FROM legalflow.cases c JOIN legalflow.clients cl ON cl.id=c.client_id
    LEFT JOIN legalflow.users s ON s.id=c.staff_id LEFT JOIN legalflow.users m ON m.id=c.manager_id
    LEFT JOIN legalflow.workspaces w ON w.id=c.workspace_id AND w.client_id=c.client_id
    WHERE c.id=ANY($1::text[])`,[ids])).rows;
  // No financial query for records outside case scope, or for a non-financial template.
  const scoped=rows.filter(row=>visible(user,row));
  if(!needFinancial)return scoped;
  const enriched=await withCaseBalances(db,scoped);
  return enriched.map(row=>{
    const amounts=caseAmounts(row.data);
    return {...row,data:{...row.data,moneyOwed:amounts.original,amountCleared:amounts.cleared}};
  });
}
