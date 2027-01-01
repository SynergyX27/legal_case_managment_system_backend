import PDFDocument from "pdfkit";
import {PDFDocument as LibPDF} from "pdf-lib";
import {fileURLToPath} from "node:url";
import {randomUUID,createHash} from "node:crypto";
export const fields = {
 znme:"residentName", tscne:"number", dtxc:"today", plaintiff:"plaintiff", address:"residentAddress",
 title:"title", service_date:"serviceDate", court:"court", county:"county", city:"city", state:"state", zip:"zip",
 ref:"ref", client_name:"client.name", client_email:"client.email", recipient_email:"manual"
};
export const sources = [...new Set([...Object.values(fields),"manual"])];
const token=/\(\s*@([a-zA-Z][a-zA-Z0-9_]{0,63})\s*\)/g;
export function paragraphs(blocks){return blocks.flatMap(b=>b.type==="paragraph"?[b.paragraph]:b.type==="table"?b.rows.flat(2):[]);}
export function codes(blocks){return [...new Set(paragraphs(blocks).flatMap(p=>Array.from(p.runs.map(r=>r.text).join("").matchAll(token),m=>m[1])))];}
export function resolveValues(template, c, overrides={}, today=new Date().toISOString().slice(0,10)){
 const values={}; for(const code of codes(template.blocks)){
 const src=Object.hasOwn(template.mappings,code)?template.mappings[code]:(Object.hasOwn(fields,code)?fields[code]:"manual");
 const original=src==="today"?today:src==="number"?c?.number:src.startsWith("client.")?c?.client?.[src.slice(7)]:src==="manual"?undefined:src.startsWith("custom.")?c?.data?.custom?.[src.slice(7)]:c?.data?.[src];
 values[code]=Object.hasOwn(overrides,code)?overrides[code]:original==null?"":String(original);
 }return values;
}
export function mergeParagraph(p,values){
 const runs=p.runs, text=runs.map(r=>r.text).join(""), out=[];
 let offset=0; const slice=(start,end)=>{let pos=0;for(const r of runs){let next=pos+r.text.length;if(next>start&&pos<end)out.push({...r,text:r.text.slice(Math.max(0,start-pos),Math.min(r.text.length,end-pos))});pos=next;}};
 for(const m of text.matchAll(token)){slice(offset,m.index);let pos=0;const style=runs.find(r=>{pos+=r.text.length;return pos>m.index;})||{};out.push({...style,text:values[m[1]]??""});offset=m.index+m[0].length;}
 slice(offset,text.length);return {...p,runs:out};
}
const signatureFont=fileURLToPath(new URL("../../assets/fonts/Z003-MediumItalic.otf",import.meta.url));
export async function renderPdf(blocks,layout,values){
 return new Promise((resolve,reject)=>{
 const margin={normal:72,narrow:36,wide:108}[layout.margin]||72;
 const doc=new PDFDocument({size:layout.paper==="a4"?"A4":"LETTER",layout:layout.landscape?"landscape":"portrait",margin});
 const chunks=[];doc.on("data",c=>chunks.push(c));doc.on("end",()=>resolve(Buffer.concat(chunks)));doc.on("error",reject);
 try{
 const font=r=>{const base=r.font==="Courier New"?"Courier":["Georgia","Times New Roman"].includes(r.font)?"Times":"Helvetica";return base==="Times"?r.bold?r.italic?"Times-BoldItalic":"Times-Bold":r.italic?"Times-Italic":"Times-Roman":base+(r.bold?r.italic?"-BoldOblique":"-Bold":r.italic?"-Oblique":"");};
 const draw=(p,x=margin,width=doc.page.width-2*margin)=>{
 p=mergeParagraph(p,values);let runs=p.runs.filter(r=>r.text); if(!runs.length){doc.moveDown(.5);return;}
 if(p.bullet||p.numbered)runs=[{text:p.bullet?"• ":"1. "},...runs];
 const left=x+(p.indent||0)*12;
 runs.forEach((r,i)=>{doc.font(font(r)).fontSize(r.size|| (p.heading===1?22:p.heading===2?17:12)).fillColor(r.color?"#"+r.color:"#18212c");
 doc.text(r.text,i===0?left:undefined,undefined,{width:width-(p.indent||0)*12,align:p.alignment||"left",continued:i<runs.length-1,underline:!!r.underline,strike:!!r.strike});});
 doc.moveDown(.45);
 };
 for(const b of blocks){
 if(b.type==="paragraph")draw(b.paragraph);
 if(b.type==="break")doc.addPage();
 if(b.type==="image"){const buf=Buffer.from(b.data.split(",")[1],"base64");const w=Math.min(b.width*.75,doc.page.width-2*margin),h=Math.min(b.height*.75,doc.page.height-2*margin);if(doc.y+h>doc.page.height-margin)doc.addPage();let y=doc.y;doc.image(buf,margin,y,{fit:[w,h]});doc.y=y+h+8;}
 if(b.type==="signature"){if(b.value.startsWith("data:image/")){let y=doc.y;if(y+60>doc.page.height-margin){doc.addPage();y=doc.y;}doc.image(Buffer.from(b.value.split(",")[1],"base64"),margin,y,{fit:[180,60]});doc.y=y+65;}else{doc.font(signatureFont).fontSize(26).fillColor("#19283d").text(b.value);doc.moveDown(.4);}}
 if(b.type==="table"){for(const row of b.rows){const cw=(doc.page.width-2*margin)/Math.max(1,row.length);const texts=row.map(cell=>cell.map(p=>mergeParagraph(p,values).runs.map(r=>r.text).join("")).join("\n"));doc.font("Helvetica").fontSize(10);const h=Math.max(24,...texts.map(t=>doc.heightOfString(t,{width:cw-12})+12));if(h>doc.page.height-2*margin)throw new Error("Table row too tall; split it in the template.");if(doc.y+h>doc.page.height-margin)doc.addPage();const y=doc.y;row.forEach((_,i)=>{const x=margin+i*cw;doc.rect(x,y,cw,h).stroke("#c9d0d5");doc.fillColor("#18212c").text(texts[i],x+6,y+6,{width:cw-12});});doc.x=margin;doc.y=y+h;}doc.moveDown(.5);}
 }
 doc.end();
 }catch(e){doc.end();reject(e);}
 });
}
export async function combinePdfs(buffers){const result=await LibPDF.create();for(const buffer of buffers){const src=await LibPDF.load(buffer);for(const page of await result.copyPages(src,src.getPageIndices()))result.addPage(page);}return Buffer.from(await result.save());}
export async function generateNext(db){
 const item=(await db.query("SELECT * FROM legalflow.automation_items WHERE status='queued' ORDER BY created_at,position,id LIMIT 1 FOR UPDATE SKIP LOCKED")).rows[0];if(!item)return false;
 try{const pdf=await renderPdf(item.blocks,item.layout,item.field_values);if(pdf.length>12*1024*1024)throw Error("PDF exceeds 12 MB.");await db.query("UPDATE legalflow.automation_items SET pdf=$2,status='ready' WHERE id=$1",[item.id,pdf]);}
 catch(e){await db.query("UPDATE legalflow.automation_items SET status='failed',error=$2 WHERE id=$1",[item.id,"PDF generation failed. Check template formatting and images."]);}
 return true;
}
export async function archiveItem(db,item,user){
 if(!item.case_id)return;
 await db.query("SELECT id FROM legalflow.cases WHERE id=$1 FOR NO KEY UPDATE",[item.case_id]);
 const folder="automation-"+createHash("sha256").update(item.case_id).digest("hex").slice(0,32);
 await db.query("INSERT INTO legalflow.file_collections(id,name,section,case_id,position) VALUES($1,'Generated documents','docs',$2,7) ON CONFLICT DO NOTHING",[folder,item.case_id]);
 await db.query("INSERT INTO legalflow.documents(id,case_id,name,mime,bytes,kind,dropbox_path,uploaded_by,state,collection_id,approval,upload_hash,automation_item_id) VALUES($1,$2,$3,'application/pdf',$4,'pdf',$5,$6,'ready',$7,'approved',$8,$9) ON CONFLICT(automation_item_id) DO NOTHING",[randomUUID(),item.case_id,item.name,item.pdf.length,"automation://"+item.id,user.id,folder,createHash("sha256").update(item.pdf).digest("hex"),item.id]);
}
