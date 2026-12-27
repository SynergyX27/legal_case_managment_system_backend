import {z} from "zod";
import {assert} from "../utils/errors.js";
export const customKinds=["signerText","signerCheckbox","dropdown","radio","company","jobTitle"];
export const manualKinds=new Set(customKinds);
export const sources=["client.name","client.email","client.phone","client.address","client.company","case.number","signer.name","signer.email","signer.role","signer.phone","signer.title"];
export const fieldRulesSchema=z.record(z.string().min(1).max(150),z.object({required:z.boolean().default(true),label:z.string().trim().min(1).max(150).refine(v=>!/[\x00-\x1f\x7f]/.test(v)).optional(),options:z.array(z.string().trim().min(1).max(100).refine(v=>!/[\x00-\x1f\x7f]/.test(v))).max(30).optional(),source:z.enum(sources).optional()}).strict()).default({});
export const fieldValuesSchema=z.record(z.string().min(1).max(150),z.union([z.string().max(300),z.boolean(),z.array(z.string().max(100)).max(30)])).default({});
export function validateRules(fields,rules){
 const map=new Map(fields.map(f=>[f.name,f.kind]));
 for(const [name,rule] of Object.entries(rules)){
  const kind=map.get(name);assert(kind&&manualKinds.has(kind),422,"Only custom signer fields can have field settings.");
  if(["dropdown","radio"].includes(kind)){assert(rule.options?.length>=2&&new Set(rule.options).size===rule.options.length,422,"Provide at least two distinct choices for "+name);assert(!rule.source,422,"Choice fields cannot be populated from account data.");}
  else if(kind==="signerCheckbox"){assert(!rule.options?.length||new Set(rule.options).size===rule.options.length,422,"Provide distinct checkbox choices for "+name);}
  else assert(!rule.options?.length,422,"Only choice fields support options.");
  assert(kind!=="signerCheckbox"||!rule.source,422,"Checkboxes cannot be populated from account data.");
 }
 for(const f of fields)if(["dropdown","radio"].includes(f.kind))assert(rules[f.name]?.options?.length>=2,422,"Configure choices for "+f.name);
}
export function pickPrefill(fields,rules,assigned,context){
 const output=Object.create(null);
 for(const f of fields.filter(f=>assigned.includes(f.name))){const source=rules[f.name]?.source;if(source){const value=context[source];assert(typeof value==="string"&&value.trim()&&value.length<=300,422,"No usable data for "+f.name+" ("+source+"). Select the appropriate case or user, or remove automatic population.");output[f.name]=value;}}
 return output;
}
export function validateValues(fields,rules,submitted,prefill={}){
 const custom=fields.filter(f=>manualKinds.has(f.kind));const known=new Set(custom.map(f=>f.name));
 assert(Object.keys(submitted||{}).every(k=>known.has(k)),422,"An assigned field is unavailable.");
 const output=Object.create(null);
 for(const {name,kind} of custom){
  const rule=Object.hasOwn(rules,name)?rules[name]:{required:true};
  const value=Object.hasOwn(prefill,name)?prefill[name]:submitted?.[name];
  if(kind==="signerCheckbox"){
   if(rule.options?.length){
    assert(value===undefined||Array.isArray(value),422,"Invalid checkbox selections: "+name);
    const choices=value||[];assert(new Set(choices).size===choices.length&&choices.every(v=>rule.options.includes(v)),422,"Choose only available options for "+name);
    assert(!rule.required||choices.length>0,422,"Select at least one option for "+name);
    output[name]=rule.options.filter(o=>choices.includes(o)).join(", ");
   }else{assert(value===undefined||typeof value==="boolean",422,"Invalid checkbox: "+name);assert(!rule.required||value===true,422,"Confirm "+name);output[name]=value===true?"Yes":"";}
   continue;
  }
  assert(value===undefined||typeof value==="string",422,"Invalid field: "+name);
  const val=(value||"").trim();assert(!rule.required||val,422,"Complete "+name);assert(!/[\x00-\x1f\x7f]/.test(val),422,"Invalid field: "+name);
  if(val&&["dropdown","radio"].includes(kind))assert(rule.options?.includes(val),422,"Choose a valid option for "+name);output[name]=val;
 }
 return output;
}
