import { randomUUID } from "node:crypto";
import { z } from "zod";
import { pool, transaction } from "../config/database.js";
import { env } from "../config/env.js";
import { assert, HttpError } from "../utils/errors.js";
import { can } from "../services/access.service.js";
import { stripeClient, paymentMode, paymentConfiguration } from "../services/payments.service.js";
import { publicServiceInvoice, serviceInvoicePdf, serviceInvoiceRecord } from "../services/service-invoice-delivery.service.js";
import { invoiceTotals } from "../services/invoice-math.service.js";
import { profile } from "./company.controller.js";

const publicBody = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict();
const officeInvoice = async (user, id) => {
  assert(user && ["owner", "manager"].includes(user.role) && ["invoices.view", "invoices.create", "invoices.edit", "invoices.delete"].some(p => can(user, p)), 403, "Invoice access is required.");
  const row = (await pool.query("SELECT * FROM legalflow.service_invoices WHERE id=$1", [id])).rows[0];
  assert(row, 404, "Service invoice not found.");
  return row;
};

export async function staffPdf(req, res) {
  const row = await officeInvoice(req.user, req.params.id);
  const result = await serviceInvoicePdf(row);
  res.type("application/pdf").set("Content-Disposition", `attachment; filename="${result.filename}"`).send(result.buffer);
}

export async function publicResponse(req, res, next) {
  res.set({ "Cache-Control": "no-store, private", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow, noarchive" });
  next();
}

async function read(req) {
  const { token } = publicBody.parse(req.body);
  return { token, row: await publicServiceInvoice(token) };
}

export async function publicView(req, res) {
  const { row } = await read(req);
  const record = serviceInvoiceRecord(row), p = await profile(), total = invoiceTotals(record.invoice);
  const invoice = record.invoice;
  res.json({
    invoice: {
      number: invoice.number, date: invoice.date, dueDate: invoice.dueDate, status: invoice.status,
      paidAt: invoice.paidAt, template: "SERVICE", taxRate: invoice.taxRate, currency: "USD",
      lines: invoice.lines.map((line, n) => ({ description: line.description, qty: line.qty, price: line.price, reference: row.data.caseNumber || "", caseNumber: row.data.caseNumber || "", address: row.data.location || "", serviceDate: "" })),
      totals: total,
    },
    company: { name: row.data.company?.name || p.companyName, address: row.data.company?.address || p.address, email: row.data.company?.email || p.email, phone: row.data.company?.phone || p.phone, website: p.website, hasLogo: false },
    customer: { name: record.customer.name || row.data.customer, company: record.customer.company || "", address: record.customer.address || row.data.billingAddress || "", email: record.customer.email || "", phone: record.customer.phone || "" },
    payment: await paymentConfiguration(),
  });
}

export async function publicPdf(req, res) {
  const { row } = await read(req), result = await serviceInvoicePdf(row);
  res.type("application/pdf").set("Content-Disposition", `attachment; filename="${result.filename}"`).send(result.buffer);
}

export async function publicStatus(req, res) {
  const { row } = await read(req);
  if (row.data.status === "Paid") return res.json({ status: "Paid" });
  const payment = (await pool.query("SELECT * FROM legalflow.service_invoice_payments WHERE invoice_id=$1 AND status IN ('creating','open') ORDER BY created_at DESC LIMIT 1", [row.id])).rows[0];
  if (payment?.stripe_session_id) {
    try {
      const session = await stripeClient(payment.payment_mode).checkout.sessions.retrieve(payment.stripe_session_id);
      await applyServiceSession(session);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, "Could not check payment status. It will update when Stripe confirms it.");
    }
  }
  const current = (await pool.query("SELECT data FROM legalflow.service_invoices WHERE id=$1", [row.id])).rows[0];
  res.json({ status: current.data.status || "Sent" });
}

export async function publicCheckout(req, res) {
  assert(req.headers.origin === new URL(env.APP_ORIGIN).origin, 403, "Request origin is not allowed");
  const { token, row } = await read(req);
  if (row.data.status === "Paid") return res.json({ paid: true });
  const amount = Number(row.data.totalCents);
  assert(Number.isSafeInteger(amount) && amount >= 50 && amount <= 99999999, 422, "Online invoice payments must be between $0.50 and $999,999.99 USD");
  const mode = await paymentMode();
  const result = await transaction(async db => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["service-payment:" + row.id]);
    const current = (await db.query("SELECT * FROM legalflow.service_invoices WHERE id=$1 FOR UPDATE", [row.id])).rows[0];
    if (current.data.status === "Paid") return { paid: true };
    const active = (await db.query("SELECT * FROM legalflow.service_invoice_payments WHERE invoice_id=$1 AND status IN ('creating','open') ORDER BY created_at DESC LIMIT 1", [row.id])).rows[0];
    if (active?.stripe_session_id) {
      const session = await stripeClient(active.payment_mode).checkout.sessions.retrieve(active.stripe_session_id);
      if (session.status === "open" && session.url) return { url: session.url };
      if (session.payment_status === "paid") return { paid: true };
      await db.query("UPDATE legalflow.service_invoice_payments SET status='expired' WHERE id=$1", [active.id]);
    }
    const id = randomUUID();
    const payment = (await db.query("INSERT INTO legalflow.service_invoice_payments(id,invoice_id,amount_cents,status,payment_mode) VALUES($1,$2,$3,'creating',$4) RETURNING id", [id,row.id,amount,mode])).rows[0];
    const successUrl = new URL("/pay/service-invoice", env.APP_ORIGIN); successUrl.searchParams.set("payment", "success"); successUrl.hash = new URLSearchParams({ token }).toString();
    const cancelUrl = new URL("/pay/service-invoice", env.APP_ORIGIN); cancelUrl.searchParams.set("payment", "cancelled"); cancelUrl.hash = new URLSearchParams({ token }).toString();
    const session = await stripeClient(mode).checkout.sessions.create({
      mode: "payment", client_reference_id: row.id,
      success_url: successUrl.href, cancel_url: cancelUrl.href,
      expires_at: Math.floor(Date.now()/1000)+45*60,
      line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: amount, product_data: { name: `Service invoice SV-${row.number}` } } }],
      metadata: { serviceInvoiceId: row.id, servicePaymentId: payment.id, paymentMode: mode },
    }, { idempotencyKey: `legalflow-service-invoice-${payment.id}` });
    await db.query("UPDATE legalflow.service_invoice_payments SET stripe_session_id=$2,status='open' WHERE id=$1", [payment.id,session.id]);
    return { url: session.url };
  });
  res.json(result);
}

export async function applyServiceSession(session) {
  const paymentId = session.metadata?.servicePaymentId, invoiceId = session.metadata?.serviceInvoiceId;
  if (!paymentId || !invoiceId) return;
  await transaction(async db => {
    const payment = (await db.query("SELECT * FROM legalflow.service_invoice_payments WHERE id=$1 AND invoice_id=$2 FOR UPDATE", [paymentId,invoiceId])).rows[0];
    if (!payment || payment.status === "paid") return;
    assert(session.mode === "payment" && session.client_reference_id === invoiceId && session.id === payment.stripe_session_id && session.amount_total === Number(payment.amount_cents) && session.currency === payment.currency, 409, "Stripe payment reference does not match this service invoice");
    assert(session.livemode === (payment.payment_mode === "live"), 409, "Stripe payment mode does not match the invoice");
    if (session.payment_status === "paid") {
      const row = (await db.query("SELECT data FROM legalflow.service_invoices WHERE id=$1 FOR UPDATE", [invoiceId])).rows[0];
      await db.query("UPDATE legalflow.service_invoice_payments SET status='paid',paid_at=now() WHERE id=$1", [paymentId]);
      await db.query("UPDATE legalflow.service_invoices SET data=data||$2::jsonb WHERE id=$1", [invoiceId,JSON.stringify({ status: "Paid", paidAt: new Date().toISOString(), paymentMethod: "stripe" })]);
    } else if (session.status === "expired") await db.query("UPDATE legalflow.service_invoice_payments SET status='expired' WHERE id=$1", [paymentId]);
  });
}

export async function staffEmail(req, res) {
  assert(env.SMTP_ENABLED, 503, "Email delivery is disabled");
  const row = await officeInvoice(req.user, req.params.id);
  const body = z.object({ mode: z.enum(["invoice","payment"]), message: z.string().trim().max(4000).default(""), recipientEmail: z.string().trim().email().optional() }).parse(req.body);
  const client = row.data.customerInfo ? null : (await pool.query("SELECT data FROM legalflow.clients WHERE id=$1", [row.client_id])).rows[0]?.data;
  const customer = row.data.customerInfo || { name: client?.name || row.data.customer || "Customer", company: client?.company || "", address: client?.address || row.data.billingAddress || "", email: client?.email || "", phone: client?.phone || "" };
  const to = z.string().email().safeParse(body.recipientEmail || customer.email);
  assert(to.success, 422, "Add a valid customer email before sending this service invoice.");
  // Tokens are stored by hash; issue a fresh, non-guessable link through the shared helper.
  const { issueServiceInvoiceLink } = await import("../services/service-invoice-delivery.service.js");
  const publicLink = await issueServiceInvoiceLink(row.id, req.user.id);
  const pdf = body.mode === "invoice" ? await serviceInvoicePdf(row) : null;
  const text = [body.message || (body.mode === "payment" ? "Please review your service invoice and pay securely online." : "Your service invoice is attached."), "", `Invoice SV-${row.number}`, publicLink.url, "Open this private link to review, download, or pay. No sign-in is required."].join("\n");
  await pool.query("INSERT INTO legalflow.email_outbox(id,event_key,to_email,subject,text_body,html_body,attachments) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)", [randomUUID(),"service-invoice.delivery:"+randomUUID(),to.data,`Service invoice SV-${row.number}`,text,`<p>Your service invoice is ready. <a href="${publicLink.url}">View invoice and pay online</a></p><p>${text.replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]).replaceAll("\n","<br>")}</p>`,JSON.stringify(pdf ? [{filename:pdf.filename,content:pdf.buffer.toString("base64"),contentType:"application/pdf"}] : [])]);
  await pool.query("UPDATE legalflow.service_invoices SET data=data||$2::jsonb WHERE id=$1 AND COALESCE(data->>'status','Draft')='Draft'", [row.id,JSON.stringify({ status: "Sent", sentAt: new Date().toISOString() })]);
  res.json({ ok: true, url: publicLink.url, expiresAt: publicLink.expiresAt });
}
