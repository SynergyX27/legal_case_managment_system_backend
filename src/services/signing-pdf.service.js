import PDFKit from "pdfkit";
import {fileURLToPath} from "node:url";
import { PDFDocument, PDFName, PDFDict, PDFSignature, PDFTextField, StandardFonts, rgb, PDFArray, PDFRef, PDFStream } from "pdf-lib";
import { createHash } from "node:crypto";
import { assert } from "../utils/errors.js";

export const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
import {customKinds} from "./studio-fields.service.js";
const extraKinds=["date","name","initials",...customKinds];
function fieldKind(field){
  if(field instanceof PDFSignature)return "signature";
  if(!(field instanceof PDFTextField))return null;
  const tag=field.acroField.dict.get(PDFName.of("RelmmSigningKind"));
  const kind=tag instanceof PDFName?tag.asString().slice(1):"";
  return extraKinds.includes(kind)?kind:null;
}
async function inspect(bytes,extended=false) {
  let doc;
  try { doc = await PDFDocument.load(new Uint8Array(bytes), { updateMetadata: false }); }
  catch { assert(false, 422, "Choose a valid, unencrypted PDF."); }
  const acro = doc.catalog.lookup(PDFName.of("AcroForm"));
  assert(!(acro instanceof PDFDict && acro.has(PDFName.of("XFA"))), 422, "XFA PDFs are unsupported.");
  assert(!doc.catalog.lookup(PDFName.of("Perms")) && !Buffer.from(bytes).includes(Buffer.from("/ByteRange")),
    422, "Use an unsigned PDF without certification.");
  const pages = doc.getPages();
  assert(pages.length > 0 && pages.length <= 100, 422, "Use a PDF with at most 100 pages.");
  const form = doc.getForm();
  const signatures = form.getFields().filter(f => fieldKind(f));
  assert(extended||signatures.every(f=>fieldKind(f)==="signature"),422,"Use Document Studio multi-signer for these signing fields.");
  const fields = [];
  for (const field of signatures) {
    const kind=fieldKind(field);
    assert(kind==="signature"?!field.acroField.dict.has(PDFName.of("V")):!field.getText(), 422, "Use unfilled signing fields.");
    assert(!field.isReadOnly(), 422, "Signature fields must be editable.");
    for (const widget of field.acroField.getWidgets()) {
      const page = pages.findIndex(p => p.ref.toString() === widget.P()?.toString() ||
        p.node.Annots()?.asArray().some(a => doc.context.lookup(a) === widget.dict));
      const rect = widget.getRectangle();
      assert(page >= 0 && rect.width >= 8 && rect.height >= 8 &&
        Object.values(rect).every(Number.isFinite), 422, "A signature field has an invalid position.");
      const box = pages[page].getCropBox();
      assert(rect.x >= box.x - 1 && rect.y >= box.y - 1 &&
        rect.x + rect.width <= box.x + box.width + 1 &&
        rect.y + rect.height <= box.y + box.height + 1, 422, "A signature field is outside the page.");
      fields.push({ name: field.getName(), page, rect, ...(extended?{kind}:{}) });
    }
  }
  assert(fields.length > 0 && fields.length <= (extended?100:20), 422, extended?"Place between 1 and 100 signing fields first.":"Place between 1 and 20 signature fields first.");
  return { doc, form, pages, signatures, fields };
}
export async function signingFields(bytes,extended=false) {
  const { fields, pages } = await inspect(bytes,extended);
  return { fields, pageCount: pages.length };
}
export function signaturePng(value) {
  assert(typeof value === "string" && value.length < 1500000 &&
    /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(value), 422, "Provide a valid signature image.");
  const bytes = Buffer.from(value.split(",")[1], "base64");
  assert(bytes.length >= 33 && bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) &&
    bytes.toString("ascii",12,16) === "IHDR", 422, "Invalid signature image.");
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  assert(width > 0 && height > 0 && width <= 2048 && height <= 1024 && width * height <= 1048576,
    422, "Signature image dimensions are too large.");
  return bytes;
}
// pdf-lib PDFForm.removeField() removes an appearance reference instead of
// the widget reference on separate widget annotations. It also deletes the
// widget object, leaving a dangling /Annots reference. Detach actual widgets
// and remove the field from the AcroForm tree without deleting shared objects.
function detachSignature(doc, form, pages, field) {
  const dictionaries = new Set([field.acroField.dict, ...field.acroField.getWidgets().map(w => w.dict)]);
  for (const page of pages) {
    const annots = page.node.Annots();
    if (!annots) continue;
    for (let i = annots.size() - 1; i >= 0; i--) {
      const entry = annots.get(i);
      if (entry === field.ref || dictionaries.has(doc.context.lookup(entry))) annots.remove(i);
    }
  }
  form.acroForm.removeField(field.acroField);
}

// Earlier RELMM releases could leave deleted widget references in pending
// PDFs. Remove only unresolved annotation references, never page contents
// or valid widgets. The stored PDF and earlier signature hashes stay intact
// until the next successful signing transaction.
function removeDanglingAnnotations(doc) {
  let changed = false;
  for (const page of doc.getPages()) {
    const annots = page.node.Annots();
    if (!annots) continue;
    for (let i = annots.size() - 1; i >= 0; i--) {
      const entry = annots.get(i);
      if (entry instanceof PDFRef && !doc.context.lookup(entry)) {
        annots.remove(i);
        changed = true;
      }
    }
  }
  return changed;
}

function contentStreams(doc) {
  return doc.getPages().map(page => {
    const contents = page.node.Contents();
    if (!contents) return [];
    const streams = contents instanceof PDFArray ? contents.asArray().map(ref => doc.context.lookup(ref)) : [contents];
    assert(streams.every(stream => stream instanceof PDFStream), 422, "A document page has damaged content. Ask the office to review the PDF.");
    return streams.map(stream => digest(stream.getContents()));
  });
}
function assertPreserved(original, output) {
  const before = contentStreams(original), after = contentStreams(output);
  assert(before.length === after.length, 422, "Document page count changed. Signing was stopped to protect the original.");
  for (let i = 0; i < before.length; i++) {
    let cursor = 0;
    for (const stream of after[i]) if (stream === before[i][cursor]) cursor++;
    assert(cursor === before[i].length, 422, "Original page content could not be verified. Signing was stopped; ask the office to review the PDF.");
  }
}
async function loadPdf(bytes) {
  try { return await PDFDocument.load(new Uint8Array(bytes), { updateMetadata: false }); }
  catch { assert(false, 422, "The PDF could not be read. Ask the office to review the document."); }
}
export async function preparePendingPdf(source, working) {
  const original = await loadPdf(source), current = await loadPdf(working);
  assertPreserved(original, current);
  if (!removeDanglingAnnotations(current)) return working;
  const repaired = await current.save({ updateFieldAppearances: false, useObjectStreams: false });
  assertPreserved(original, await loadPdf(repaired));
  return repaired;
}
export async function completePdf(source, png, fieldNames = null, details=null) {
  const { doc, form, pages, signatures, fields } = await inspect(source,!!details);
  removeDanglingAnnotations(doc);
  let image;
  if(png){try { image = await doc.embedPng(png); } catch { assert(false, 422, "Could not read the signature image."); }}
  const selected = fieldNames ? new Set(fieldNames) : new Set(fields.map(f => f.name));
  assert(selected.size > 0 && [...selected].every(name => fields.some(f => f.name === name)), 422, "Assigned signature fields are unavailable.");
  let font;
  for (const { page, rect: r, kind, name:fieldName } of fields.filter(f => selected.has(f.name))) {
    if(kind&&kind!=="signature"){
      const value=kind==="date"?details?.signedAt?.toISOString().slice(0,10):kind==="name"?details?.name:kind==="initials"?details?.initials:details?.values?.[fieldName];
      assert(typeof value==="string",422,"Complete every assigned signing field.");
      if(!value)continue;
      font ||= await doc.embedFont(StandardFonts.Helvetica);
      let size=Math.min(14,r.height-4),lines=[];
      try {
        // Wrap long form values, including multiple selected checkboxes, at
        // word boundaries (or characters for a single long word).
        for(;size>=5;size-=.5){
          const result=[];let line="";
          for(const word of value.split(/\s+/)){
            const candidate=line?line+" "+word:word;
            if(font.widthOfTextAtSize(candidate,size)<=r.width-4){line=candidate;continue;}
            if(line)result.push(line);line="";
            for(const char of word){if(line&&font.widthOfTextAtSize(line+char,size)>r.width-4){result.push(line);line="";}line+=char;}
          }
          if(line)result.push(line);
          if(result.length*size*1.12<=r.height-4&&result.every(v=>font.widthOfTextAtSize(v,size)<=r.width-4)){lines=result;break;}
        }
      }catch{assert(false,422,"This PDF field font cannot display the entered value. Contact the sender to adjust the document.");}
      assert(size>=5&&lines.length,422,"The entered value does not fit the assigned field. Ask the sender to resize it.");
      const leading=size*1.12,top=r.y+(r.height+lines.length*leading)/2-size;
      lines.forEach((line,i)=>pages[page].drawText(line,{x:r.x+2,y:top-i*leading,size,font,color:rgb(.09,.16,.26)}));
      continue;
    }
    if(!image){
      const val=details?.typedSignature;assert(typeof val==="string"&&val.trim(),422,"Create your signature.");
      if(!details?.signatureStyle||details.signatureStyle==="classic"){
        const area=await new Promise((resolve,reject)=>{
          const source=new PDFKit({size:[r.width,r.height],margin:0,autoFirstPage:true});const chunks=[];
          source.on("data",v=>chunks.push(v));source.on("end",()=>resolve(Buffer.concat(chunks)));source.on("error",reject);
          try{source.font(fileURLToPath(new URL("../../assets/fonts/Z003-MediumItalic.otf",import.meta.url))).fontSize(Math.min(32,r.height-4));
            const size=Math.min(source._fontSize,(r.width-4)*source._fontSize/Math.max(source.widthOfString(val),1));assert(size>=5,422,"Signature does not fit the field.");
            source.fontSize(size).fillColor("#172b45").text(val,2,Math.max(0,(r.height-size)/2),{lineBreak:false});source.end();
          }catch(e){source.end();reject(e);}
        });
        const [overlay]=await doc.embedPdf(area,[0]);pages[page].drawPage(overlay,{x:r.x,y:r.y,width:r.width,height:r.height});continue;
      }
      const script=await doc.embedFont(({classic:StandardFonts.TimesRomanItalic,modern:StandardFonts.HelveticaOblique,bold:StandardFonts.TimesRomanBoldItalic})[details?.signatureStyle]||StandardFonts.TimesRomanItalic);
      let size=Math.min(28,r.height-4);
      try{size=Math.min(size,(r.width-4)*size/Math.max(script.widthOfTextAtSize(val,size),1));}catch{assert(false,422,"Use a signature image for unsupported characters.");}
      assert(size>=5,422,"Signature does not fit the field.");
      pages[page].drawText(val,{x:r.x+2,y:r.y+(r.height-size)/2+1,size,font:script,color:rgb(.09,.16,.26)});continue;
    }
    const scale = Math.min(r.width / image.width, r.height / image.height);
    pages[page].drawImage(image, { x: r.x + (r.width-image.width*scale)/2,
      y: r.y + (r.height-image.height*scale)/2, width: image.width*scale, height: image.height*scale });
  }
  for (const field of signatures) if (selected.has(field.getName())) detachSignature(doc, form, pages, field);
  const result = await doc.save({ updateFieldAppearances: false, useObjectStreams: false });
  const output = await loadPdf(result);
  assertPreserved(await loadPdf(source), output);
  assert(!removeDanglingAnnotations(output), 422, "The signed PDF has invalid annotations. Signing was stopped.");
  return new Uint8Array(result);
}
