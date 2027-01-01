import {PDFDocument,PDFName} from "pdf-lib";
import {sendEnvelope} from "./studio.controller.js";
import {Router} from "express";
import {z} from "zod";
import {randomUUID} from "node:crypto";
import {pool,transaction} from "../config/database.js";
import {can,caseScope,visible} from "../services/access.service.js";
import {assert} from "../utils/errors.js";
import {audit} from "../models/audit.model.js";
import {caseInput} from "../validators/schemas.js";
import {fields,codes,resolveValues,combinePdfs,archiveItem} from "../services/document-automation.service.js";
import {catalogFor,allowedSources,defaultSource,fieldDefinitions,loadCasePlaceholderRows} from "../services/case-placeholder-catalog.js";
import {env} from "../config/env.js";
import JSZip from "jszip";
const r=Router();export default r;
const id=z.string().min(1).max(150), name=z.string().trim().min(1).max(150), code=z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/);
const run=z.object({text:z.string().max(20000),bold:z.boolean().optional(),italic:z.boolean().optional(),underline:z.boolean().optional(),strike:z.boolean().optional(),font:z.enum(["Arial","Calibri","Georgia","Times New Roman","Courier New"]).optional(),size:z.number().min(6).max(96).optional(),color:z.string().regex(/^[a-fA-F0-9]{6}$/).optional()});
const para=z.object({runs:z.array(run).max(1000),heading:z.union([z.literal(1),z.literal(2)]).optional(),bullet:z.boolean().optional(),numbered:z.boolean().optional(),alignment:z.enum(["left","center","right","justify"]).optional(),indent:z.number().int().min(0).max(8).optional()});
const img=z.string().max(8000000).regex(/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/);
const block=z.discriminatedUnion("type",[z.object({type:z.literal("paragraph"),paragraph:para}),z.object({type:z.literal("table"),rows:z.array(z.array(z.array(para).max(30)).min(1).max(12)).max(300)}),z.object({type:z.literal("image"),data:img,width:z.number().min(1).max(600),height:z.number().min(1).max(800)}),z.object({type:z.literal("break")}),z.object({type:z.literal("signature"),signatureId:id})]);
const template=z.object({name,blocks:z.array(block).min(1).max(1000),layout:z.object({paper:z.enum(["letter","a4"]),landscape:z.boolean(),margin:z.enum(["normal","narrow","wide"])}),mappings:z.record(code,z.string().min(1).max(180)).default({})});
const email=z.string().trim().email().max(254);
const recipientInput=z.union([email,z.literal("")]);
function customerRecipient(value){const parsed=email.safeParse(value);return parsed.success?parsed.data:null;}
function batchRecipient(recipients,key,customer){return Object.hasOwn(recipients,key)?(recipients[key]||null):customerRecipient(customer?.email);}

const batch=z.object({templateIds:z.array(id).min(1).max(30),caseIds:z.array(id).max(1000),overrides:z.record(z.record(code,z.string().max(4000))).default({}),recipients:z.record(recipientInput).default({}),persist:z.boolean().default(false)});
r.use((req,res,next)=>{const u=req.user;assert(u?.status==="Active"&&(u.role==="customer"&&u.client_id||can(u,"document_studio.manage")&&can(u,"cases.details")&&can(u,"files.legal")),403,"Document automation permission required");next();});
async function owned(db,table,id,u){const v=(await db.query("SELECT * FROM legalflow."+table+" WHERE id=$1 AND owner_id=$2",[id,u.id])).rows[0];assert(v,404,"Record not found");return v;}
async function validateMappings(db,v,user){
 const allowed=allowedSources(user);
 const used=codes(v.blocks);
 const checked=new Set([...Object.values(v.mappings||{}),...used.map(k=>Object.hasOwn(v.mappings||{},k)?v.mappings[k]:defaultSource(k))]);
 const customIds=[];
 for(const src of checked){
   if(allowed.has(src))continue;
   if(src.startsWith("custom.")){customIds.push(src.slice(7));continue;}
   assert(false,403,"A template field is not available to your account. Choose an authorized data source.");
 }
 if(customIds.length){const found=(await db.query("SELECT id FROM legalflow.custom_fields WHERE id=ANY($1::text[])",[customIds])).rows;assert(found.length===new Set(customIds).size,422,"Choose a supported case field.");}
 return used.map(k=>Object.hasOwn(v.mappings||{},k)?v.mappings[k]:defaultSource(k));
}
async function signature(db,id,u){const v=(await db.query("SELECT * FROM legalflow.automation_signatures WHERE id=$1 AND (owner_id=$2 OR grants ? $2)",[id,u.id])).rows[0];assert(v,403,"Signature not authorized");return v;}
async function checkCase(db,u,id){const v=(await db.query("SELECT c.*,cl.data AS client FROM legalflow.cases c JOIN legalflow.clients cl ON cl.id=c.client_id WHERE c.id=$1",[id])).rows[0];assert(visible(u,v),404,"Case not found");return v;}
async function items(db,u,jobId,lock=false,metadata=false,onlyIds=null){await owned(db,"automation_jobs",jobId,u);const rows=(await db.query(`SELECT ${metadata?"i.id,i.case_id,i.name,i.status,i.error,i.recipient,i.signing_envelope_id,octet_length(i.pdf) AS pdf_bytes":"i.*"},o.state AS email_status,o.last_error AS email_error,e.status AS signing_status,c.number AS case_number,cl.data->>'name' AS customer_name,cl.data->>'email' AS customer_email,cl.data->>'phone' AS customer_phone FROM legalflow.automation_items i LEFT JOIN legalflow.email_outbox o ON o.id='automation-'||i.id LEFT JOIN legalflow.studio_envelopes e ON e.id=i.signing_envelope_id LEFT JOIN legalflow.cases c ON c.id=i.case_id LEFT JOIN legalflow.clients cl ON cl.id=c.client_id WHERE i.job_id=$1 AND ($2::text[] IS NULL OR i.id=ANY($2::text[])) ORDER BY i.position,i.id`+(lock?" FOR UPDATE OF i":""),[jobId,onlyIds])).rows;const ids=[...new Set(rows.map(i=>i.case_id).filter(Boolean))];if(ids.length){const cases=(await db.query("SELECT * FROM legalflow.cases WHERE id=ANY($1::text[])",[ids])).rows;assert(cases.length===ids.length&&cases.every(c=>visible(u,c)),404,"Case not found");}return rows;}
r.get("/options",async(req,res)=>{const u=req.user,s=caseScope(u);const cases=(await pool.query("SELECT c.id,c.number,c.data->>'residentName' AS name,c.data->>'title' AS title,cl.data->>'name' AS \"customerName\",cl.data->>'email' AS \"customerEmail\",cl.data->>'phone' AS \"customerPhone\" FROM legalflow.cases c JOIN legalflow.clients cl ON cl.id=c.client_id WHERE "+s.sql+" ORDER BY c.number LIMIT 10000",s.values)).rows;
 const templates=(await pool.query("SELECT id,name,blocks,layout,mappings FROM legalflow.automation_templates WHERE owner_id=$1 ORDER BY name",[u.id])).rows;
 const signatures=(await pool.query("SELECT id,name,owner_id,CASE WHEN owner_id=$1 THEN grants ELSE '[]'::jsonb END AS grants FROM legalflow.automation_signatures WHERE owner_id=$1 OR grants ? $1 ORDER BY name",[u.id])).rows;
 const collections=(await pool.query("SELECT id,name,template_ids FROM legalflow.automation_collections WHERE owner_id=$1",[u.id])).rows;
 const jobs=(await pool.query("SELECT j.id,j.created_at,count(i.id)::int AS total,count(i.id) FILTER(WHERE i.status='approved')::int AS approved FROM legalflow.automation_jobs j LEFT JOIN legalflow.automation_items i ON i.job_id=j.id WHERE j.owner_id=$1 GROUP BY j.id ORDER BY j.created_at DESC LIMIT 100",[u.id])).rows;
 const people=u.role==="customer"?[]:(await pool.query("SELECT id,name FROM legalflow.users WHERE status='Active' AND role IN ('owner','manager','staff') ORDER BY email LIMIT 1000")).rows;
 const custom=(await pool.query("SELECT id,data->>'label' AS label FROM legalflow.custom_fields ORDER BY id")).rows;
 res.json({cases:cases.map(c=>({...c,customerEmail:customerRecipient(c.customerEmail)})),templates,collections,jobs,signatures,people,...catalogFor(u,custom),canPersist:can(u,"cases.edit"),emailEnabled:env.SMTP_ENABLED});});
r.post("/templates",async(req,res)=>{const v=template.parse(req.body),key=randomUUID();await validateMappings(pool,v,req.user);for(const b of v.blocks)if(b.type==="signature")await signature(pool,b.signatureId,req.user);await pool.query("INSERT INTO legalflow.automation_templates(id,owner_id,name,blocks,layout,mappings) VALUES($1,$2,$3,$4,$5,$6)",[key,req.user.id,v.name,JSON.stringify(v.blocks),v.layout,v.mappings]);res.json({id:key});});
r.put("/templates/:id",async(req,res)=>{const v=template.parse(req.body);await validateMappings(pool,v,req.user);await owned(pool,"automation_templates",req.params.id,req.user);for(const b of v.blocks)if(b.type==="signature")await signature(pool,b.signatureId,req.user);await pool.query("UPDATE legalflow.automation_templates SET name=$3,blocks=$4,layout=$5,mappings=$6,updated_at=now() WHERE id=$1 AND owner_id=$2",[req.params.id,req.user.id,v.name,JSON.stringify(v.blocks),v.layout,v.mappings]);res.json({ok:true});});
r.delete("/templates/:id",async(req,res)=>{await transaction(async db=>{await owned(db,"automation_templates",req.params.id,req.user);await db.query("UPDATE legalflow.automation_collections SET template_ids=template_ids-$1::text WHERE owner_id=$2",[req.params.id,req.user.id]);await db.query("DELETE FROM legalflow.automation_templates WHERE id=$1 AND owner_id=$2",[req.params.id,req.user.id]);});res.json({ok:true});});
r.post("/collections",async(req,res)=>{const v=z.object({name,templateIds:z.array(id).min(1).max(30)}).parse(req.body);for(const t of v.templateIds)await owned(pool,"automation_templates",t,req.user);const key=randomUUID();await pool.query("INSERT INTO legalflow.automation_collections VALUES($1,$2,$3,$4)",[key,req.user.id,v.name,JSON.stringify([...new Set(v.templateIds)])]);res.json({id:key});});
r.delete("/collections/:id",async(req,res)=>{await pool.query("DELETE FROM legalflow.automation_collections WHERE id=$1 AND owner_id=$2",[req.params.id,req.user.id]);res.json({ok:true});});
r.get("/signatures",async(req,res)=>res.json({signatures:(await pool.query("SELECT id,name FROM legalflow.automation_signatures WHERE owner_id=$1 OR grants ? $1 ORDER BY name",[req.user.id])).rows}));
r.post("/signatures",async(req,res)=>{const v=z.object({name,value:z.union([img,z.string().trim().min(2).max(120).refine(v=>!/data:|[\x00-\x1f]/i.test(v))])}).parse(req.body);const key=randomUUID();await transaction(async db=>{await db.query("INSERT INTO legalflow.automation_signatures(id,owner_id,name,value) VALUES($1,$2,$3,$4)",[key,req.user.id,v.name,v.value]);await audit(db,req.user,"automation.signature.created",key);});res.json({id:key});});
r.put("/signatures/:id/grants",async(req,res)=>{const {grants}=z.object({grants:z.array(id).max(100)}).parse(req.body);assert(req.user.role!=="customer"||!grants.length,403,"Customer signatures are private");await transaction(async db=>{await owned(db,"automation_signatures",req.params.id,req.user);for(const g of grants)assert((await db.query("SELECT 1 FROM legalflow.users WHERE id=$1 AND status='Active' AND role IN ('owner','manager','staff')",[g])).rowCount,422,"Invalid authorized user");await db.query("UPDATE legalflow.automation_signatures SET grants=$2 WHERE id=$1",[req.params.id,JSON.stringify([...new Set(grants)])]);await audit(db,req.user,"automation.signature.grants",req.params.id);});res.json({ok:true});});
r.delete("/signatures/:id",async(req,res)=>{await transaction(async db=>{await owned(db,"automation_signatures",req.params.id,req.user);await db.query("DELETE FROM legalflow.automation_signatures WHERE id=$1",[req.params.id]);await audit(db,req.user,"automation.signature.revoked",req.params.id);});res.json({ok:true});});
async function prepare(db,u,v,commit){
 const templateIds=[...new Set(v.templateIds)],caseIds=[...new Set(v.caseIds)],cs=caseIds.length?[]:[null];
 assert(Math.max(1,caseIds.length)*templateIds.length<=10000,422,"Limit each batch to 10,000 documents");
 const templates=[],usedSources=new Set();
 for(const t of templateIds){const tpl=await owned(db,"automation_templates",t,u);for(const source of await validateMappings(db,tpl,u))usedSources.add(source);for(const b of tpl.blocks)if(b.type==="signature"){const s=await signature(db,b.signatureId,u);b.value=s.value;b.ownerId=s.owner_id;}templates.push(tpl);}
 const needFinancial=fieldDefinitions.some(d=>d.access==="financial"&&usedSources.has(d.source));
 if(caseIds.length){const rows=await loadCasePlaceholderRows(db,caseIds,u,visible,needFinancial);const byId=new Map(rows.map(c=>[c.id,c]));for(const cid of caseIds){const c=byId.get(cid);assert(c,404,"Case not found");cs.push(c);}}
 const missing=[],prepared=[];
 const jobId=randomUUID();
 for(const c of cs){const key=c?.id||"manual",over=v.overrides[key]||{};let changes={};for(const t of templates){
 const values=resolveValues(t,c,over);
 for(const k of Object.keys(values)){if(!values[k].trim())missing.push({caseId:key,caseNumber:c?.number||"Manual document",code:k,template:t.name});if(v.persist&&c&&Object.hasOwn(over,k)){const field=t.mappings[k]||fields[k];if(["residentName","residentAddress","plaintiff","court","county","city","state","zip","ref","title","serviceDate"].includes(field)){assert(!Object.hasOwn(changes,field)||changes[field]===over[k],422,"Conflicting case values");changes[field]=over[k];}}}
 const filename=(t.name+(c?" - "+c.number:"")).replace(/[\\/\x00-\x1f]/g,"_").slice(0,220)+".pdf";
 prepared.push({c,t,values,filename,recipient:batchRecipient(v.recipients,key,c?.client)});
 }
 if(commit&&Object.keys(changes).length){assert(can(u,"cases.edit")&&u.role!=="customer",403,"Case edit permission required");const locked=(await db.query("SELECT * FROM legalflow.cases WHERE id=$1 FOR UPDATE",[c.id])).rows[0];assert(visible(u,locked),404,"Case not found");const parsed=caseInput.parse({...locked.data,...changes,id:locked.id,number:locked.number,clientId:locked.client_id});await db.query("UPDATE legalflow.cases SET data=data||$2::jsonb,updated_at=now() WHERE id=$1",[c.id,JSON.stringify(Object.fromEntries(Object.keys(changes).map(k=>[k,parsed[k]])))]);await audit(db,u,"automation.case.updated",c.id);}
 }
 if(!commit)return {missing,total:prepared.length};
 assert(!missing.length,422,"Missing required document fields. Run the data check and complete them.");
 assert(prepared.reduce((n,p)=>n+Buffer.byteLength(JSON.stringify(p.t.blocks)),0)<=150*1024*1024,422,"Batch templates are too large. Split into smaller batches.");
 await db.query("INSERT INTO legalflow.automation_jobs(id,owner_id) VALUES($1,$2)",[jobId,u.id]);
 for(let start=0;start<prepared.length;){const chunk=[];let bytes=0;while(start<prepared.length&&chunk.length<100){const p=prepared[start];const item={id:randomUUID(),case_id:p.c?.id||null,name:p.filename,blocks:p.t.blocks,layout:p.t.layout,field_values:p.values,recipient:p.recipient,position:start};const n=Buffer.byteLength(JSON.stringify(item));if(chunk.length&&bytes+n>10*1024*1024)break;bytes+=n;chunk.push(item);start++;}
 await db.query("INSERT INTO legalflow.automation_items(id,job_id,case_id,name,blocks,layout,field_values,recipient,position) SELECT x.id,$2,x.case_id,x.name,x.blocks,x.layout,x.field_values,x.recipient,x.position FROM jsonb_to_recordset($1::jsonb) AS x(id text,case_id text,name text,blocks jsonb,layout jsonb,field_values jsonb,recipient text,position integer)",[JSON.stringify(chunk),jobId]);
 const signatureItems=chunk.filter(i=>i.blocks.some(b=>b.type==="signature")).map(i=>i.id);if(signatureItems.length)await db.query("INSERT INTO legalflow.audit(user_id,action,record_id) SELECT $1,'automation.signature.inserted',unnest($2::text[])",[u.id,signatureItems]);}
 await audit(db,u,"automation.batch.created",jobId);return {id:jobId,total:prepared.length};
}
r.post("/preflight",async(req,res)=>res.json(await prepare(pool,req.user,batch.parse(req.body),false)));
r.post("/jobs",async(req,res)=>res.json(await transaction(db=>prepare(db,req.user,batch.parse(req.body),true))));
function summary(i){return {id:i.id,caseId:i.case_id,caseNumber:i.case_number,customerName:i.customer_name,customerEmail:customerRecipient(i.customer_email),customerPhone:i.customer_phone,pdfBytes:i.pdf_bytes,name:i.name,status:i.status,error:i.error,recipient:i.recipient,emailStatus:i.email_status,emailError:i.email_error,signingStatus:i.signing_status};}
r.get("/jobs/:id",async(req,res)=>res.json({items:(await items(pool,req.user,req.params.id,false,true)).map(summary)}));
r.get("/jobs/:id/items/:item/pdf",async(req,res)=>{const meta=(await items(pool,req.user,req.params.id,false,true)).find(i=>i.id===req.params.item);assert(meta,404,"PDF not found");const i=(await pool.query("SELECT name,pdf FROM legalflow.automation_items WHERE id=$1",[meta.id])).rows[0];assert(i?.pdf,404,"PDF not ready");res.set("Cache-Control","private, no-store").type("pdf").attachment(i.name).send(i.pdf);});
r.post("/jobs/:id/items/:item/sign",async(req,res)=>{
 const {recipient}=z.object({recipient:email}).parse(req.body);
 const i=(await items(pool,req.user,req.params.id,false,false,[req.params.item]))[0];
 assert(i?.status==="approved"&&!i.signing_envelope_id,409,"Approve the document first; only one signing request is allowed.");
 const pdf=await PDFDocument.load(i.pdf);assert(pdf.getPageCount()<100,422,"Document is too long for electronic signing.");const page=pdf.addPage([612,792]);page.drawText("Signature acknowledgement",{x:54,y:704,size:20});page.drawText("Please review the preceding document before signing.",{x:54,y:672,size:12});page.drawText("Signature",{x:54,y:550,size:12});const field=pdf.getForm().createTextField("RELMM_Signature");field.addToPage(page,{x:54,y:480,width:250,height:60});field.acroField.dict.set(PDFName.of("FT"),PDFName.of("Sig"));field.acroField.dict.delete(PDFName.of("V"));
 const bytes=Buffer.from(await pdf.save({updateFieldAppearances:false}));assert(bytes.length<=12*1024*1024,422,"PDF exceeds signing size limit.");
 const wid="automation-private-"+req.user.id;await pool.query("INSERT INTO legalflow.studio_workspaces(id,name,created_by,restricted) VALUES($1,'Automation signing requests',$2,true) ON CONFLICT DO NOTHING",[wid,req.user.id]);
 req.automationItemId=i.id;req.file={buffer:bytes,originalname:i.name,mimetype:"application/pdf"};req.body={request:JSON.stringify({workspaceId:wid,title:i.name.replace(/\.pdf$/i,"").slice(0,150),caseId:i.case_id,ordered:true,signers:[{email:recipient,fields:["RELMM_Signature"]}]})};
 return sendEnvelope(req,res);
});
r.get("/jobs/:id/items/:item/signed",async(req,res)=>{const i=(await items(pool,req.user,req.params.id,false,true,[req.params.item]))[0];assert(i?.signing_status==="completed",404,"Signed document is not available yet.");const e=(await pool.query("SELECT working_pdf FROM legalflow.studio_envelopes WHERE id=$1 AND status='completed'",[i.signing_envelope_id])).rows[0];assert(e,404,"Signed document not available");res.set("Cache-Control","private, no-store").type("pdf").attachment("signed-"+i.name).send(e.working_pdf);});
r.post("/jobs/:id/approve",async(req,res)=>{const {itemIds}=z.object({itemIds:z.array(id).max(10000)}).parse(req.body);await transaction(async db=>{const all=await items(db,req.user,req.params.id,true,false,itemIds),chosen=all.filter(i=>itemIds.includes(i.id));assert(chosen.length===new Set(itemIds).size&&chosen.length&&chosen.every(i=>["ready","approved"].includes(i.status)),422,"Select generated PDFs to approve");for(const i of chosen){if(i.status==="approved")continue;await archiveItem(db,i,req.user);await db.query("UPDATE legalflow.automation_items SET status='approved',approved_at=now() WHERE id=$1",[i.id]);await audit(db,req.user,"automation.document.approved",i.id);}});res.json({ok:true});});
async function updateRecipients(db,u,jobId,entries){
 const ids=entries.map(e=>e.itemId);
 assert(ids.length===new Set(ids).size&&ids.length,422,"Choose unique documents.");
 const all=await items(db,u,jobId,true,true,ids);
 assert(all.length===ids.length,404,"Document not found.");
 assert(all.every(i=>!i.email_status),409,"Email delivery has already been queued for one or more selected documents.");
 await db.query("UPDATE legalflow.automation_items i SET recipient=NULLIF(x.recipient,'') FROM jsonb_to_recordset($2::jsonb) AS x(item_id text,recipient text) WHERE i.job_id=$1 AND i.id=x.item_id",[jobId,JSON.stringify(entries.map(e=>({item_id:e.itemId,recipient:e.recipient})))]);
 await db.query("INSERT INTO legalflow.audit(user_id,action,record_id) SELECT $1,'automation.recipient.updated',unnest($2::text[])",[u.id,ids]);
}
r.patch("/jobs/:id/items/:item/recipient",async(req,res)=>{
 const {recipient}=z.object({recipient:recipientInput}).parse(req.body);
 await transaction(db=>updateRecipients(db,req.user,req.params.id,[{itemId:req.params.item,recipient}]));
 res.json({ok:true});
});
r.patch("/jobs/:id/recipients",async(req,res)=>{
 const {entries}=z.object({entries:z.array(z.object({itemId:id,recipient:recipientInput})).min(1).max(10000)}).parse(req.body);
 await transaction(db=>updateRecipients(db,req.user,req.params.id,entries));
 res.json({ok:true,updated:entries.length});
});
r.post("/jobs/:id/email",async(req,res)=>{
 assert(env.SMTP_ENABLED,422,"Email delivery is disabled");
 const {itemIds,expectedRecipients}=z.object({itemIds:z.array(id).max(10000),expectedRecipients:z.record(email).optional()}).parse(req.body);
 await transaction(async db=>{
 const chosen=await items(db,req.user,req.params.id,true,false,itemIds);
 assert(chosen.length===new Set(itemIds).size&&chosen.length,422,"Select at least one generated document.");
 assert(chosen.every(i=>i.status==="approved"),422,"Approve all selected documents before emailing.");
 assert(chosen.every(i=>customerRecipient(i.recipient)),422,"One or more selected documents are missing a valid recipient email.");
 assert(chosen.every(i=>i.pdf&&i.pdf.length<=5*1024*1024),422,"One or more selected PDFs exceed the 5 MB email attachment limit.");
 if(expectedRecipients)assert(chosen.every(i=>Object.hasOwn(expectedRecipients,i.id)&&expectedRecipients[i.id]===i.recipient),409,"A recipient changed. Refresh the batch and review the email addresses again.");
 for(const i of chosen){
  const key="automation-"+i.id;
  await db.query("INSERT INTO legalflow.email_outbox(id,event_key,to_email,subject,text_body,html_body,attachments) VALUES($1,$1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO NOTHING",[key,i.recipient,"RELMM document: "+i.name,"Please find your document attached.","<p>Please find your document attached.</p>",JSON.stringify([{filename:i.name,contentType:"application/pdf",content:i.pdf.toString("base64")}])]);
  await db.query("UPDATE legalflow.email_outbox SET state='pending',attempts=0,next_attempt_at=now(),last_error=NULL WHERE id=$1 AND state='failed'",[key]);
  await audit(db,req.user,"automation.email.queued",i.id);
 }
 });
 res.json({ok:true});
});
r.get("/jobs/:id/:format",async(req,res)=>{const meta=await items(pool,req.user,req.params.id,false,true);assert(meta.length&&meta.every(i=>["ready","approved"].includes(i.status)),422,"Wait until all documents are generated.");const size=(await pool.query("SELECT sum(octet_length(pdf)) AS bytes FROM legalflow.automation_items WHERE job_id=$1",[req.params.id])).rows[0];assert(Number(size.bytes)<=100*1024*1024,422,"Batch exceeds 100 MB. Download individual documents instead.");const rows=(await pool.query("SELECT id,name,pdf FROM legalflow.automation_items WHERE job_id=$1 ORDER BY position,id",[req.params.id])).rows;res.set("Cache-Control","private, no-store");if(req.params.format==="combined"){res.type("pdf").attachment("RELMM-combined.pdf").send(await combinePdfs(rows.map(i=>i.pdf)));}else if(req.params.format==="zip"){const zip=new JSZip();rows.forEach((i,n)=>zip.file(String(n+1).padStart(4,"0")+"-"+i.name,i.pdf));res.type("zip").attachment("RELMM-documents.zip").send(await zip.generateAsync({type:"nodebuffer"}));}else assert(false,404,"Format not found");});
