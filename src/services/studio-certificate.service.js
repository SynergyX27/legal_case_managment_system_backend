import PDFDocument from "pdfkit";
import {fileURLToPath} from "node:url";
import {digest} from "./signing-pdf.service.js";
import {assert} from "../utils/errors.js";
const regular=fileURLToPath(new URL("../../assets/fonts/DejaVuSans.ttf",import.meta.url));
const bold=fileURLToPath(new URL("../../assets/fonts/DejaVuSans-Bold.ttf",import.meta.url));
const iso=value=>value?new Date(value).toISOString().replace("T"," ").replace(".000Z"," UTC").replace(/Z$/," UTC"):"Not recorded";
export async function completionCertificate(e,signers,events){
 assert(e.status==="completed"&&e.completed_at&&e.completed_hash&&signers.every(s=>s.signed_at),409,"Request is not complete.");
 assert(digest(e.working_pdf)===e.completed_hash,409,"The signed document hash could not be verified.");
 const doc=new PDFDocument({size:"LETTER",margin:48,bufferPages:true,info:{Title:"RELMM Certificate of completion",CreationDate:new Date(e.completed_at),ModDate:new Date(e.completed_at)}});
 const chunks=[];const finished=new Promise((resolve,reject)=>{doc.on("data",b=>chunks.push(b));doc.on("end",()=>resolve(Buffer.concat(chunks)));doc.on("error",reject);});
 doc.registerFont("Regular",regular);doc.registerFont("Bold",bold);
 const heading=t=>doc.moveDown(.75).font("Bold").fontSize(13).fillColor("#116b65").text(t);
 const line=(k,v)=>doc.font("Regular").fontSize(10).fillColor("#283744").text(k+": "+String(v??"Not recorded"),{lineGap:3});
 doc.font("Bold").fontSize(24).fillColor("#116b65").text("RELMM");
 doc.moveDown(.3).fontSize(21).fillColor("#172b45").text("Certificate of completion");
 doc.moveDown(.4).font("Regular").fontSize(10).fillColor("#475569").text("Electronic signing activity record. This certificate is not a cryptographic digital signature, independent identity verification or notarization.");
 heading("Completed agreement");line("Title",e.title);line("Request ID",e.id);line("Created",iso(e.created_at));line("Completed",iso(e.completed_at));line("Order",e.ordered?"Sequential":"Parallel");line("Original SHA-256",e.source_hash);line("Completed PDF SHA-256",e.completed_hash);
 heading("Signers and consent");
 for(const s of signers){
  if(doc.y>650)doc.addPage();
  doc.moveDown(.45).font("Bold").fontSize(11).fillColor("#172b45").text(s.position+". "+(s.signer_name||s.display_name));
  line("Recipient",s.email||s.phone);if(s.phone&&s.delivery_method!=="email")line("SMS number",s.phone);if(s.delivery_method)line("Delivery channel",s.delivery_method);line("First viewed",iso(s.viewed_at));line("Signed",iso(s.signed_at));line("Consent recorded",iso(s.consent_at));line("Access method",s.authentication_method||"Not recorded (legacy request)");
  if(s.initials)line("Initials",s.initials);
  if(s.signed_ip)line("Network IP",s.signed_ip);
  if(s.signed_agent)line("Browser / device (reported)",s.signed_agent);
  line("Assigned fields",s.field_names.join(", "));line("PDF hash after signing",s.signed_hash);
 }
 heading("Recorded activity through completion");
 for(const event of events){line(iso(event.at),event.label+(event.signer?" — "+event.signer:""));}
 doc.moveDown().font("Regular").fontSize(9).fillColor("#475569").text("To check the integrity of the downloaded signed document, compare its SHA-256 digest with the completed PDF fingerprint above. Access to a private signing link is not proof of legal identity. Times are UTC.");
 const range=doc.bufferedPageRange();
 for(let i=range.start;i<range.start+range.count;i++){doc.switchToPage(i);const margin=doc.page.margins.bottom;doc.page.margins.bottom=0;doc.font("Regular").fontSize(8).fillColor("#64748b").text("RELMM • "+(i+1)+" / "+range.count,48,doc.page.height-34,{lineBreak:false,width:doc.page.width-96,align:"right"});doc.page.margins.bottom=margin;}
 doc.end();return finished;
}
