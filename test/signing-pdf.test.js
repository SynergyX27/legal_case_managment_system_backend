import test from "node:test";
import assert from "node:assert/strict";
import { PDFDocument, PDFName } from "pdf-lib";
import { png } from "./fixtures/signing-png.js";
import { signingFields, signaturePng, completePdf, digest } from "../src/services/signing-pdf.service.js";

async function fixture(withField=true) {
  const doc=await PDFDocument.create(), page=doc.addPage([612,792]);
  if(withField) {
    const field=doc.getForm().createTextField("Signature_1");
    field.addToPage(page,{x:50,y:80,width:190,height:48});
    field.acroField.dict.set(PDFName.of("FT"),PDFName.of("Sig"));
    field.acroField.dict.delete(PDFName.of("V"));
  }
  return new Uint8Array(await doc.save({updateFieldAppearances:false}));
}

test("reads placed signature fields and flattens a visible signature into a new PDF",async()=>{
  const source=await fixture(), info=await signingFields(source);
  assert.equal(info.fields.length,1);assert.equal(info.fields[0].page,0);
  const image=signaturePng("data:image/png;base64,"+png().toString("base64"));
  const result=await completePdf(source,image), doc=await PDFDocument.load(result);
  assert.equal(doc.getForm().getFields().length,0);
  assert.notEqual(digest(source),digest(result));
});
test("rejects documents without signature fields and invalid images",async()=>{
  await assert.rejects(signingFields(await fixture(false)),/signature fields/);
  assert.throws(()=>signaturePng("data:image/png;base64,AAAA"),/Invalid signature/);
});

test("11-page agreement keeps original content and all valid annotations after each signer",async()=>{
  const doc=await PDFDocument.create();
  for(let i=0;i<11;i++){
    const page=doc.addPage([612,792]);
    page.drawText("Agreement page "+(i+1),{x:50,y:700,size:20});
  }
  const page=doc.getPages()[10];
  for(const [i,n] of ["OwnerSignature","ClientSignature"].entries()){
    const f=doc.getForm().createTextField(n);
    f.addToPage(page,{x:50,y:100+i*90,width:190,height:48});
    f.acroField.dict.set(PDFName.of("FT"),PDFName.of("Sig"));
    f.acroField.dict.delete(PDFName.of("V"));
  }
  const source=Buffer.from(await doc.save({updateFieldAppearances:false}));
  const {preparePendingPdf}=await import("../src/services/signing-pdf.service.js");
  const assertResolved=async(bytes,fields)=>{
    const output=await PDFDocument.load(bytes);
    assert.equal(output.getPageCount(),11);
    assert.deepEqual(output.getForm().getFields().map(f=>f.getName()),fields);
    for(const page of output.getPages())for(const ref of page.node.Annots()?.asArray()||[]){
      assert.ok(output.context.lookup(ref),"annotation must resolve");
    }
    // Checks every original page content stream and the stable page order.
    assert.equal(digest(await preparePendingPdf(source,bytes)),digest(bytes));
    return output;
  };
  const first=await completePdf(source,png(),["OwnerSignature"]);
  const partial=await assertResolved(first,["ClientSignature"]);
  const firstPageStreams=partial.getPages()[10].node.Contents().asArray().map(ref=>digest(partial.context.lookup(ref).getContents()));
  const final=await completePdf(Buffer.from(first),png(),["ClientSignature"]);
  const finished=await assertResolved(final,[]);
  const finalPageStreams=finished.getPages()[10].node.Contents().asArray().map(ref=>digest(finished.context.lookup(ref).getContents()));
  assert.ok(firstPageStreams.every(hash=>finalPageStreams.includes(hash)),"first signer's visible image stream survives final signing");
});

test("repairs dangling legacy widgets without replacing signed content; rejects missing original content",async()=>{
  const doc=await PDFDocument.create(),page=doc.addPage([612,792]);
  page.drawText("Original agreement page",{x:50,y:700,size:22});
  for(const [i,n] of ["First","Second"].entries()){
    const field=doc.getForm().createTextField(n);
    field.addToPage(page,{x:50,y:100+i*90,width:190,height:48});
    field.acroField.dict.set(PDFName.of("FT"),PDFName.of("Sig"));
    field.acroField.dict.delete(PDFName.of("V"));
  }
  const source=Buffer.from(await doc.save({updateFieldAppearances:false}));
  const legacy=await PDFDocument.load(source),f=legacy.getForm().getField("First");
  const image=await legacy.embedPng(png());
  legacy.getPages()[0].drawImage(image,{x:50,y:100,width:96,height:48});
  // This is deliberately the defective implementation from the old release.
  legacy.getForm().removeField(f);
  const old=Buffer.from(await legacy.save({updateFieldAppearances:false}));
  const oldDoc=await PDFDocument.load(old);
  assert.ok(oldDoc.getPages()[0].node.Annots().asArray().some(ref=>!oldDoc.context.lookup(ref)));
  const {preparePendingPdf}=await import("../src/services/signing-pdf.service.js");
  const repaired=await preparePendingPdf(source,old);
  assert.notEqual(digest(old),digest(repaired));
  const clean=await PDFDocument.load(repaired);
  assert.ok(clean.getPages()[0].node.Annots().asArray().every(ref=>clean.context.lookup(ref)));
  assert.deepEqual(clean.getForm().getFields().map(f=>f.getName()),["Second"]);
  const final=await completePdf(repaired,png(),["Second"]);
  assert.equal((await PDFDocument.load(final)).getForm().getFields().length,0);
  const missing=await PDFDocument.load(old);missing.getPages()[0].node.delete(PDFName.of("Contents"));
  await assert.rejects(preparePendingPdf(source,await missing.save({updateFieldAppearances:false})),/Original page content could not be verified/);
});
