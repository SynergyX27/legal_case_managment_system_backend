import PDFDocument from "pdfkit";
import {fileURLToPath} from "node:url";
import {randomUUID} from "node:crypto";
const font=fileURLToPath(new URL("../../assets/fonts/DejaVuSans.ttf",import.meta.url));
const bold=fileURLToPath(new URL("../../assets/fonts/DejaVuSans-Bold.ttf",import.meta.url));

export async function render(row){
 return new Promise((resolve,reject)=>{
  const doc=new PDFDocument({size:"A4",margin:48,bufferPages:true,info:{Title:"Approved employee onboarding"}});
  const chunks=[];doc.on("data",b=>chunks.push(b));doc.on("end",()=>resolve(Buffer.concat(chunks)));doc.on("error",reject);
  doc.registerFont("Body",font);doc.registerFont("Bold",bold);
  const date=new Date(row.completed_at||new Date()).toISOString().replace("T"," ").slice(0,16)+" UTC";
  doc.font("Bold").fontSize(21).fillColor("#163b59").text(row.document_title||"Employee onboarding");
  doc.moveDown(.4).font("Body").fontSize(10).fillColor("#435466")
   .text("APPROVED  ·  "+date).text(row.name+"  ·  "+row.email);
  if(row.reviewer_name)doc.text("Reviewed by "+row.reviewer_name);
  doc.moveDown(1);
  let section="";
  for(const [i,q] of row.questions.entries()){
   if(doc.y>doc.page.height-145)doc.addPage();
   if(section!==q.section){
    section=q.section;
    doc.font("Bold").fontSize(13).fillColor("#176b78").text(section,{lineGap:2}).moveDown(.4);
   }
   doc.font("Bold").fontSize(10).fillColor("#18364b").text((i+1)+". "+q.text,{lineGap:2});
   doc.moveDown(.25).font("Body").fontSize(10).fillColor("#263746")
    .text(row.answers?.[q.id]||"No answer",{lineGap:3});
   doc.moveDown(.75);
  }
  const range=doc.bufferedPageRange();
  for(let i=range.start;i<range.start+range.count;i++){
   doc.switchToPage(i);
   doc.page.margins.bottom=0;
   doc.font("Body").fontSize(8).fillColor("#657586").text("Private employee record  ·  Page "+(i+1)+" of "+range.count,48,doc.page.height-32,{lineBreak:false});
  }
  doc.end();
 });
}
// Call inside a transaction. Lock the onboarding row to serialize backfills and approval.
export async function ensureOnboardingPdf(db,member){
 const row=(await db.query(`SELECT o.*,u.name,u.email,r.name AS reviewer_name
  FROM legalflow.crew_onboarding o JOIN legalflow.users u ON u.id=o.member
  LEFT JOIN legalflow.users r ON r.id=o.onboarding_reviewer WHERE o.member=$1 FOR UPDATE OF o`,[member])).rows[0];
 if(!row||row.status!=="Completed"||(await db.query("SELECT 1 FROM legalflow.onboarding_enrollments WHERE member=$1",[member])).rowCount)return null;
 const existing=(await db.query("SELECT id,filename,approved_at,created_at FROM legalflow.crew_onboarding_documents WHERE member=$1",[member])).rows[0];
 if(existing)return existing;
 const content=await render(row),id=randomUUID(),filename="onboarding-"+row.name.replace(/[^a-zA-Z0-9_-]+/g,"-").slice(0,80)+".pdf";
 return (await db.query(`INSERT INTO legalflow.crew_onboarding_documents(id,member,filename,content,approved_at,reviewer)
 VALUES($1,$2,$3,$4,COALESCE($5,now()),$6) RETURNING id,filename,approved_at,created_at`,
 [id,member,filename,content,row.completed_at,row.onboarding_reviewer])).rows[0];
}
