import { PDFDocument, PDFName, PDFDict, PDFSignature } from "pdf-lib";
import { createHash } from "node:crypto";
import { assert } from "../utils/errors.js";

export const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
async function inspect(bytes) {
  let doc;
  try { doc = await PDFDocument.load(bytes, { updateMetadata: false }); }
  catch { assert(false, 422, "Choose a valid, unencrypted PDF."); }
  const acro = doc.catalog.lookup(PDFName.of("AcroForm"));
  assert(!(acro instanceof PDFDict && acro.has(PDFName.of("XFA"))), 422, "XFA PDFs are unsupported.");
  assert(!doc.catalog.lookup(PDFName.of("Perms")) && !Buffer.from(bytes).includes(Buffer.from("/ByteRange")),
    422, "Use an unsigned PDF without certification.");
  const pages = doc.getPages();
  assert(pages.length > 0 && pages.length <= 100, 422, "Use a PDF with at most 100 pages.");
  const form = doc.getForm();
  const signatures = form.getFields().filter(f => f instanceof PDFSignature);
  const fields = [];
  for (const field of signatures) {
    assert(!field.acroField.dict.has(PDFName.of("V")), 422, "Use an unsigned PDF.");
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
      fields.push({ name: field.getName(), page, rect });
    }
  }
  assert(fields.length > 0 && fields.length <= 20, 422, "Place between 1 and 20 signature fields first.");
  return { doc, form, pages, signatures, fields };
}
export async function signingFields(bytes) {
  const { fields, pages } = await inspect(bytes);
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
export async function completePdf(source, png, fieldNames = null) {
  const { doc, form, pages, signatures, fields } = await inspect(source);
  let image;
  try { image = await doc.embedPng(png); } catch { assert(false, 422, "Could not read the signature image."); }
  const selected = fieldNames ? new Set(fieldNames) : new Set(fields.map(f => f.name));
  assert(selected.size > 0 && [...selected].every(name => fields.some(f => f.name === name)), 422, "Assigned signature fields are unavailable.");
  for (const { page, rect: r } of fields.filter(f => selected.has(f.name))) {
    const scale = Math.min(r.width / image.width, r.height / image.height);
    pages[page].drawImage(image, { x: r.x + (r.width-image.width*scale)/2,
      y: r.y + (r.height-image.height*scale)/2, width: image.width*scale, height: image.height*scale });
  }
  for (const field of signatures) if (selected.has(field.getName())) form.removeField(field);
  return new Uint8Array(await doc.save({ updateFieldAppearances: false }));
}
