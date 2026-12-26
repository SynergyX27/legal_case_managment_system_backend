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
