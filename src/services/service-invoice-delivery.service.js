import { createHash, randomBytes } from "node:crypto";
import { pool } from "../config/database.js";
import { env } from "../config/env.js";
import { renderInvoicePdf, invoiceFilename } from "./invoice-pdf.service.js";
import { profile } from "../controllers/company.controller.js";
import { assert } from "../utils/errors.js";

export const serviceTokenHash = token => createHash("sha256").update(token).digest("hex");

export function serviceInvoiceRecord(row) {
  const d = row.data || {};
  const invoice = {
    id: row.id,
    number: `SV-${row.number}`,
    date: d.date || new Date(row.created_at).toISOString().slice(0, 10),
    dueDate: d.dueDate || d.date || new Date(row.created_at).toISOString().slice(0, 10),
    status: d.status || "Draft",
    paidAt: d.paidAt,
    template: "SERVICE",
    taxRate: Number(d.taxRate) || 0,
    discount: 0,
    pricingVersion: 2,
    lines: (d.lines || []).map(line => ({
      description: [line.service, line.area, line.description, line.date].filter(Boolean).join(" · "),
      qty: 1,
      price: Number(line.priceCents || 0) / 100,
    })),
    caseId: row.case_id || undefined,
    caseIds: row.case_id ? [row.case_id] : [],
    caseSnapshots: [],
  };
  const customer = d.customerInfo || { name: d.customer || "Customer", company: "", address: d.billingAddress || "", email: "", phone: "" };
  return { invoice, cases: [], customer };
}

export async function serviceInvoicePdf(row) {
  const record = serviceInvoiceRecord(row);
  const configured = await profile();
  const company = {
    ...configured,
    companyName: row.data.company?.name || configured.companyName || "LegalFlow",
    address: row.data.company?.address || configured.address || "",
    email: row.data.company?.email || configured.email || "",
    phone: row.data.company?.phone || configured.phone || "",
  };
  const buffer = await renderInvoicePdf([record], company);
  return { buffer, filename: `service-${invoiceFilename(record.invoice)}` };
}

export async function issueServiceInvoiceLink(invoiceId, createdBy, db = pool) {
  const token = randomBytes(32).toString("base64url");
  const expires = (await db.query(
    "INSERT INTO legalflow.service_invoice_public_links(token_hash,invoice_id,created_by,expires_at) VALUES($1,$2,$3,now()+interval '90 days') RETURNING expires_at",
    [serviceTokenHash(token), invoiceId, createdBy],
  )).rows[0].expires_at;
  const url = new URL("/pay/service-invoice", env.APP_ORIGIN);
  url.hash = new URLSearchParams({ token }).toString();
  return { url: url.href, expiresAt: expires.toISOString() };
}

export async function publicServiceInvoice(token, db = pool) {
  const row = (await db.query(
    `SELECT i.* FROM legalflow.service_invoice_public_links l
       JOIN legalflow.service_invoices i ON i.id=l.invoice_id
      WHERE l.token_hash=$1 AND l.revoked_at IS NULL AND l.expires_at>now()
        AND i.data->>'status' IN ('Sent','Overdue','Paid')`,
    [serviceTokenHash(token)],
  )).rows[0];
  assert(row, 404, "This invoice link is unavailable or has expired. Please request a new link from your case team.");
  return row;
}
