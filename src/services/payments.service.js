import { publicInvoice } from "./public-invoice.service.js";
import { invoiceTotals, invoiceCaseIds } from "./invoice-math.service.js";
import { queuePaymentCompleted } from "./email-events.service.js";
import { can } from "./access.service.js";
import Stripe from "stripe";
import { randomUUID } from "node:crypto";
import { env } from "../config/env.js";
import { pool, transaction } from "../config/database.js";
import { assert, HttpError } from "../utils/errors.js";
import { accessibleCase } from "../models/case.model.js";
import { activity, audit, notify } from "../models/audit.model.js";

const clients = new Map();
export function stripeCredentials(mode = "test") {
  const prefix = mode === "live" ? "STRIPE_LIVE" : "STRIPE_TEST";
  // Legacy credentials are accepted only by automated tests, never as a live fallback.
  const legacy =
    env.NODE_ENV === "test" &&
    env.STRIPE_SECRET_KEY.startsWith(mode === "live" ? "sk_live_" : "sk_test_");
  return {
    key: env[prefix + "_SECRET_KEY"] || (legacy ? env.STRIPE_SECRET_KEY : ""),
    secret:
      env[prefix + "_WEBHOOK_SECRET"] ||
      (legacy ? env.STRIPE_WEBHOOK_SECRET : ""),
  };
}
export function stripeClient(mode = "test") {
  const { key } = stripeCredentials(mode);
  assert(
    key,
    503,
    "Online payments are not configured. Ask the owner to finish Stripe setup",
  );
  if (!clients.has(key))
    clients.set(key, new Stripe(key, { timeout: 20000, maxNetworkRetries: 1 }));
  return clients.get(key);
}
export async function paymentMode(db = pool) {
  const result = await db.query(
    "SELECT value FROM legalflow.settings WHERE key='stripe_payment_mode'",
  );
  return result.rows[0]?.value === "live" ? "live" : "test";
}
export async function paymentConfiguration() {
  const mode = await paymentMode();
  const { key, secret } = stripeCredentials(mode);
  return {
    enabled: !!(key && secret),
    currency: "usd",
    testMode: mode === "test",
  };
}
export async function changePaymentMode(user, mode) {
  assert(
    user.role === "owner" && can(user, "settings.manage"),
    403,
    "Only an owner with Settings permission can change payment mode",
  );
  assert(["test", "live"].includes(mode), 422, "Choose Test mode or Live mode");
  return transaction(async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(724601)");
    if ((await paymentMode(db)) !== mode) {
      const { key, secret } = stripeCredentials(mode);
      assert(
        key && secret,
        409,
        "This payment mode is not ready. Ask the owner to configure its Stripe API key and webhook signing secret before switching",
      );
      const active = await db.query(
        "SELECT 1 FROM legalflow.invoice_payments WHERE status IN ('creating','open','processing') LIMIT 1",
      );
      assert(
        !active.rowCount,
        409,
        "Payment mode cannot change while checkout sessions are open or payments are processing. Let customers finish, or wait for checkout sessions to expire and check their payment status from Invoices. Then try again. Do not create replacement invoices",
      );
      await db.query(
        "INSERT INTO legalflow.settings(key,value) VALUES('stripe_payment_mode',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [mode],
      );
      await audit(db, user, "payments.mode-changed", mode);
    }
    return { ok: true, testMode: mode === "test" };
  });
}
export function invoiceAmountCents(invoice) {
  const amount = invoiceTotals(invoice).total;
  assert(
    Number.isSafeInteger(amount) && amount >= 50 && amount <= 99999999,
    422,
    "Online invoice payments must be between $0.50 and $999,999.99 USD",
  );
  return amount;
}
async function authorizedInvoice(user, id, db = pool, lock = false) {
  if (lock) {
    const before = (
      await db.query(
        "SELECT case_id,data FROM legalflow.invoices WHERE id=$1",
        [id],
      )
    ).rows[0];
    assert(before, 404, "Invoice not found");
    await db.query(
      "SELECT id FROM legalflow.cases WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE",
      [invoiceCaseIds({ ...before.data, caseId: before.case_id })],
    );
  }
  const row = (
    await db.query(
      `SELECT * FROM legalflow.invoices WHERE id=$1${lock ? " FOR UPDATE" : ""}`,
      [id],
    )
  ).rows[0];
  assert(row, 404, "Invoice not found");
  assert(!row.deleted_at, 404, "Invoice not found");
  if (user.publicInvoiceId) {
    assert(
      user.publicInvoiceId === id && user.client_id === row.client_id,
      404,
      "Invoice not found",
    );
    assert(
      (
        await db.query(
          "SELECT 1 FROM legalflow.invoice_public_links WHERE token_hash=$1 AND invoice_id=$2 AND revoked_at IS NULL AND expires_at>now()",
          [user.publicTokenHash, id],
        )
      ).rowCount,
      404,
      "Invoice link expired or disabled",
    );
  } else {
    for (const id of invoiceCaseIds({ ...row.data, caseId: row.case_id }))
      await accessibleCase(user, id, db);
  }
  assert(
    [
      "invoices.view",
      "invoices.create",
      "invoices.edit",
      "invoices.delete",
    ].some((k) => can(user, k)) ||
      (user.role === "customer" &&
        user.client_id === row.client_id &&
        row.data.status !== "Draft"),
    404,
    "Invoice not found",
  );
  return row;
}
async function reservePayment(user, invoiceId) {
  return transaction(async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(724601)");
    const selectedMode = await paymentMode(db);
    const credentials = stripeCredentials(selectedMode);
    assert(
      credentials.key && credentials.secret,
      503,
      "Online payments are not configured. Ask the owner to finish Stripe setup",
    );
    assert(
      user.expectedPaymentMode === undefined ||
        user.expectedPaymentMode === selectedMode,
      409,
      "Payment mode changed since you opened this invoice. Refresh the page and review whether payment is TEST or LIVE before continuing",
    );
    const invoice = await authorizedInvoice(user, invoiceId, db, true);
    assert(
      user.role === "customer" && user.client_id === invoice.client_id,
      403,
      "Only the assigned customer can pay this invoice",
    );
    assert(
      ["Sent", "Overdue"].includes(invoice.data.status),
      409,
      "Only unpaid, published invoices can be paid online",
    );
    const old = (
      await db.query(
        "SELECT * FROM legalflow.invoice_payments WHERE invoice_id=$1 AND status IN ('creating','open','processing') FOR UPDATE",
        [invoice.id],
      )
    ).rows[0];
    if (old) return old;
    const id = randomUUID(),
      amount = invoiceAmountCents(invoice.data);
    const parameters = {
      mode: "payment",
      client_reference_id: invoice.id,
      customer_email: user.email,
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: "usd",
            unit_amount: amount,
            product_data: {
              name: `Invoice ${invoice.number}`,
              description: "Full invoice total, including the invoice tax.",
            },
          },
        },
      ],
      metadata: {
        invoiceId: invoice.id,
        paymentId: id,
        paymentMode: selectedMode,
      },
      payment_intent_data: {
        metadata: {
          invoiceId: invoice.id,
          paymentId: id,
          paymentMode: selectedMode,
        },
      },
      success_url: user.publicReturnUrl
        ? publicReturn(user.publicReturnUrl, "success")
        : `${env.APP_ORIGIN}${user.mobileReturn ? "/api/mobile/payments/return" : "/invoices"}?payment=success&invoiceId=${encodeURIComponent(invoice.id)}`,
      cancel_url: user.publicReturnUrl
        ? publicReturn(user.publicReturnUrl, "cancelled")
        : `${env.APP_ORIGIN}${user.mobileReturn ? "/api/mobile/payments/return" : "/invoices"}?payment=cancelled&invoiceId=${encodeURIComponent(invoice.id)}`,
      // Buffer above Stripe's 30-minute minimum for database/API latency and retries.
      expires_at: Math.floor(Date.now() / 1000) + 45 * 60,
    };
    const result = await db.query(
      "INSERT INTO legalflow.invoice_payments(id,invoice_id,user_id,amount_cents,currency,status,checkout_parameters) VALUES($1,$2,$3,$4,'usd','creating',$5) RETURNING *",
      [id, invoice.id, user.id, amount, parameters],
    );
    await audit(
      db,
      user,
      user.publicInvoiceId
        ? "invoice.public-checkout-requested"
        : "invoice.checkout-requested",
      invoice.id,
    );
    return result.rows[0];
  });
}
// Called only with a signature-verified webhook object or a server-to-server Stripe retrieval.
export async function applyStripeSession(session, event = null) {
  return transaction(async (db) => {
    if (event) {
      const inserted = await db.query(
        "INSERT INTO legalflow.stripe_events(id,type) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING id",
        [event.id, event.type],
      );
      if (!inserted.rowCount) return;
    }
    const paymentId = session.metadata?.paymentId,
      invoiceId = session.metadata?.invoiceId;
    const servicePaymentId = session.metadata?.servicePaymentId,
      serviceInvoiceId = session.metadata?.serviceInvoiceId;
    if (servicePaymentId && serviceInvoiceId) {
      const payment = (await db.query(
        "SELECT * FROM legalflow.service_invoice_payments WHERE id=$1 AND invoice_id=$2 FOR UPDATE",
        [servicePaymentId, serviceInvoiceId],
      )).rows[0];
      if (!payment || payment.status === "paid") return;
      assert(
        session.mode === "payment" && session.client_reference_id === serviceInvoiceId &&
          session.id === payment.stripe_session_id &&
          session.amount_total === Number(payment.amount_cents) && session.currency === payment.currency,
        409,
        "Stripe payment reference does not match this service invoice",
      );
      assert(session.livemode === (payment.payment_mode === "live"), 409, "Stripe payment mode does not match the invoice");
      if (session.payment_status === "paid") {
        await db.query("UPDATE legalflow.service_invoice_payments SET status='paid',paid_at=now() WHERE id=$1", [servicePaymentId]);
        await db.query("UPDATE legalflow.service_invoices SET data=data||$2::jsonb WHERE id=$1", [serviceInvoiceId, JSON.stringify({ status:"Paid", paidAt:new Date().toISOString(), paymentMethod:"stripe" })]);
      } else if (session.status === "expired") {
        await db.query("UPDATE legalflow.service_invoice_payments SET status='expired' WHERE id=$1", [servicePaymentId]);
      }
      return;
    }
    if (!paymentId || !invoiceId) return; // Ignore Checkout sessions belonging to other applications.
    const before = (
      await db.query(
        "SELECT case_id,data FROM legalflow.invoices WHERE id=$1",
        [invoiceId],
      )
    ).rows[0];
    if (!before) return;
    await db.query(
      "SELECT id FROM legalflow.cases WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE",
      [invoiceCaseIds({ ...before.data, caseId: before.case_id })],
    );
    const invoice = (
      await db.query(
        "SELECT * FROM legalflow.invoices WHERE id=$1 FOR UPDATE",
        [invoiceId],
      )
    ).rows[0];
    if (!invoice) return;
    const payment = (
      await db.query(
        "SELECT * FROM legalflow.invoice_payments WHERE id=$1 AND invoice_id=$2 FOR UPDATE",
        [paymentId, invoiceId],
      )
    ).rows[0];
    if (!payment) return;
    attemptMode(payment);
    assert(
      session.mode === "payment" &&
        session.client_reference_id === invoiceId &&
        (!payment.stripe_session_id ||
          payment.stripe_session_id === session.id),
      409,
      "Stripe payment reference does not match the invoice",
    );
    assert(
      session.livemode ===
        ((payment.checkout_parameters?.metadata?.paymentMode ||
          (env.NODE_ENV === "test" ? "test" : "legacy")) ===
          "live"),
      409,
      "Stripe payment mode does not match the configured account",
    );
    assert(
      session.amount_total === Number(payment.amount_cents) &&
        session.currency === payment.currency,
      409,
      "Stripe payment total does not match the invoice",
    );
    if (payment.status === "paid") return;
    if (session.payment_status === "paid") {
      assert(
        invoiceAmountCents(invoice.data) === Number(payment.amount_cents) &&
          ["Sent", "Overdue"].includes(invoice.data.status),
        409,
        "Invoice changed before payment was confirmed",
      );
      const intent =
        typeof session.payment_intent === "string"
          ? session.payment_intent
          : session.payment_intent?.id;
      const paidAt = new Date().toISOString();
      await db.query(
        "UPDATE legalflow.invoice_payments SET status='paid',stripe_session_id=$2,stripe_payment_intent_id=$3,paid_at=$4,updated_at=now() WHERE id=$1",
        [payment.id, session.id, intent || null, paidAt],
      );
      await db.query(
        "UPDATE legalflow.invoices SET data=data||$2::jsonb,updated_at=now() WHERE id=$1",
        [
          invoiceId,
          JSON.stringify({
            status: "Paid",
            paidAt,
            paymentMethod: "stripe",
            stripePaymentMode: session.livemode ? "live" : "test",
            stripePaymentId: payment.id,
            stripeSessionId: session.id,
          }),
        ],
      );
      await queuePaymentCompleted(
        db,
        {
          ...invoice.data,
          id: invoiceId,
          number: invoice.number,
          caseId: invoice.case_id,
          clientId: invoice.client_id,
          status: "Paid",
          paidAt,
        },
        "stripe",
      );
      const actor = { id: payment.user_id };
      for (const caseId of invoiceCaseIds(invoice.data))
        await activity(
          db,
          actor,
          caseId,
          `${invoice.number}: paid online with Stripe`,
          "invoice",
        );
      await audit(db, actor, "invoice.paid-online", invoiceId);
      const c = (
        await db.query(
          "SELECT array_agg(staff_id) AS staff_ids,array_agg(manager_id) AS manager_ids, array_agg(data->'teamMemberIds') AS teams FROM legalflow.cases WHERE id=ANY($1::text[])",
          [invoiceCaseIds(invoice.data)],
        )
      ).rows[0];
      const owners = (
        await db.query(
          "SELECT id FROM legalflow.users WHERE role='owner' AND status='Active'",
        )
      ).rows;
      await notify(
        db,
        [
          payment.user_id,
          ...(c?.manager_ids || []),
          ...(c?.staff_ids || []),
          ...(c?.teams || []).flatMap((ids) => ids || []),
          ...owners.map((o) => o.id),
        ],
        "invoice",
        `${invoice.number} paid online`,
        "/invoices",
      );
    } else if (
      session.status === "expired" ||
      event?.type === "checkout.session.async_payment_failed"
    ) {
      await db.query(
        "UPDATE legalflow.invoice_payments SET status='expired',stripe_session_id=$2,updated_at=now() WHERE id=$1 AND status<>'paid'",
        [payment.id, session.id],
      );
    } else if (session.status === "complete") {
      await db.query(
        "UPDATE legalflow.invoice_payments SET status='processing',stripe_session_id=$2,updated_at=now() WHERE id=$1 AND status<>'paid'",
        [payment.id, session.id],
      );
    }
  });
}
// Reconcile a legacy key before rotating it. Never create another checkout
// until Stripe has been checked for a session with this exact payment identity.
async function recoverChangedCheckout(user, payment) {
  const mode = attemptMode(payment);
  assert(
    Date.now() - new Date(payment.created_at).getTime() >= 60000,
    409,
    "Stripe is reconciling this checkout. Wait one minute and try again",
  );
  const matches = [];
  let scanned = 0;
  const since = Math.max(
    0,
    Math.floor(new Date(payment.created_at).getTime() / 1000) - 600,
  );
  for await (const session of stripeClient(mode).checkout.sessions.list({
    created: { gte: since },
    limit: 100,
  })) {
    scanned++;
    assert(
      scanned <= 500,
      409,
      "This checkout needs an owner payment review before it can be retried",
    );
    if (
      session.metadata?.paymentId === payment.id &&
      session.metadata?.invoiceId === payment.invoice_id &&
      session.client_reference_id === payment.invoice_id
    )
      matches.push(session);
  }
  assert(
    matches.length <= 1,
    409,
    "Multiple Stripe sessions require an owner review before retrying",
  );
  if (matches.length) {
    const session = await stripeClient(mode).checkout.sessions.retrieve(
      matches[0].id,
    );
    // Validate the current Stripe object before linking it to a local attempt.
    assert(
      session.mode === "payment" &&
        session.metadata?.paymentId === payment.id &&
        session.metadata?.invoiceId === payment.invoice_id &&
        session.client_reference_id === payment.invoice_id &&
        session.amount_total === Number(payment.amount_cents) &&
        session.currency === payment.currency &&
        session.livemode ===
          ((payment.checkout_parameters?.metadata?.paymentMode ||
            (env.NODE_ENV === "test" ? "test" : "legacy")) ===
            "live"),
      409,
      "The existing Stripe checkout does not match this invoice. Ask the owner to review it",
    );
    await transaction(async (db) => {
      await authorizedInvoice(user, payment.invoice_id, db, true);
      const current = (
        await db.query(
          "SELECT * FROM legalflow.invoice_payments WHERE id=$1 FOR UPDATE",
          [payment.id],
        )
      ).rows[0];
      assert(
        current && !["expired"].includes(current.status),
        409,
        "Checkout changed during reconciliation. Refresh and try again",
      );
      assert(
        !current.stripe_session_id || current.stripe_session_id === session.id,
        409,
        "This payment already has a different Stripe session",
      );
      await db.query(
        "UPDATE legalflow.invoice_payments SET stripe_session_id=$2,status=CASE WHEN status='creating' THEN 'open' ELSE status END,updated_at=now() WHERE id=$1",
        [payment.id, session.id],
      );
      await audit(db, user, "invoice.checkout-recovered", payment.invoice_id);
    });
    await applyStripeSession(session);
    return session.payment_status === "paid";
  }
  // Only an uncreated local attempt with no Stripe session can be released.
  await transaction(async (db) => {
    const invoice = await authorizedInvoice(user, payment.invoice_id, db, true);
    assert(
      ["Sent", "Overdue"].includes(invoice.data.status),
      409,
      "Invoice status changed. Refresh before trying again",
    );
    await db.query(
      "UPDATE legalflow.invoice_payments SET status='expired',updated_at=now() WHERE id=$1 AND status='creating' AND stripe_session_id IS NULL",
      [payment.id],
    );
    await audit(db, user, "invoice.checkout-key-renewed", payment.invoice_id);
  });
  return false;
}
function attemptMode(payment) {
  const mode = payment.checkout_parameters?.metadata?.paymentMode;
  assert(
    mode === "test" || mode === "live" || env.NODE_ENV === "test",
    409,
    "This checkout belongs to the previous Stripe setup. Ask the owner to review the original Stripe account and reconcile or expire this payment before retrying",
  );
  return mode || "test";
}
export async function createCheckout(user, invoiceId, allowRecovery = true) {
  assert(
    (await paymentConfiguration()).enabled,
    503,
    "Online payments are not configured. Ask the owner to finish Stripe setup",
  );
  let payment = await reservePayment(user, invoiceId);
  const mode = attemptMode(payment);
  try {
    if (payment.status === "creating" && !payment.stripe_session_id) {
      // Older rejected attempts persisted the removed API parameter. Remove it
      // before retrying, retaining the original amount and idempotency key.
      // If Stripe already cached a different request, it rejects the changed
      // payload rather than creating an additional session.
      if (Object.hasOwn(payment.checkout_parameters, "payment_method_types")) {
        const cleaned = await pool.query(
          "UPDATE legalflow.invoice_payments SET checkout_parameters=checkout_parameters-'payment_method_types',updated_at=now() WHERE id=$1 AND status='creating' AND stripe_session_id IS NULL RETURNING *",
          [payment.id],
        );
        if (cleaned.rowCount) payment = cleaned.rows[0];
      }
      // Do not blindly reuse a key after Stripe may have pruned it. Reconcile
      // the original attempt with Stripe before allowing a replacement.
      if (Date.now() - new Date(payment.created_at).getTime() >= 23 * 3600000) {
        assert(
          allowRecovery,
          409,
          "This checkout needs an owner payment review",
        );
        if (await recoverChangedCheckout(user, payment)) return { paid: true };
        return await createCheckout(user, invoiceId, false);
      }
      const session = await stripeClient(mode).checkout.sessions.create(
        payment.checkout_parameters,
        { idempotencyKey: `legalflow-checkout-${payment.id}` },
      );
      await pool.query(
        "UPDATE legalflow.invoice_payments SET stripe_session_id=$2,status=CASE WHEN status='creating' THEN 'open' ELSE status END,updated_at=now() WHERE id=$1",
        [payment.id, session.id],
      );
      payment = { ...payment, stripe_session_id: session.id };
    }
    const session = await stripeClient(mode).checkout.sessions.retrieve(
      payment.stripe_session_id,
    );
    await applyStripeSession(session);
    if (session.payment_status === "paid") return { paid: true };
    if (session.status === "expired")
      throw new HttpError(
        409,
        "This checkout expired. Click Pay online again to start a new checkout",
      );
    assert(
      session.status === "open" && session.url,
      409,
      "Your payment is being confirmed. Please wait before trying again",
    );
    const url = new URL(session.url);
    assert(
      url.protocol === "https:" && url.hostname === "checkout.stripe.com",
      502,
      "Stripe returned an invalid checkout URL",
    );
    return { url: session.url };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (
      error.type === "StripeIdempotencyError" ||
      error.rawType === "idempotency_error" ||
      error.raw?.type === "idempotency_error"
    ) {
      assert(
        allowRecovery,
        409,
        "Stripe checkout still requires an owner review. No additional payment was started",
      );
      try {
        if (await recoverChangedCheckout(user, payment)) return { paid: true };
        return await createCheckout(user, invoiceId, false);
      } catch (recoveryError) {
        if (recoveryError instanceof HttpError) throw recoveryError;
        console.error(
          JSON.stringify({
            operation: "stripe.checkout-recovery",
            invoiceId,
            code: recoveryError.code || recoveryError.type || "provider_error",
          }),
        );
        throw new HttpError(
          502,
          "Could not verify the earlier Stripe checkout. No new attempt was started; please try again",
        );
      }
    }
    if (
      error.type === "StripeInvalidRequestError" &&
      (error.param === "expires_at" ||
        error.raw?.param === "expires_at" ||
        /expires_at|expiration (?:time|timestamp)/i.test(error.message || ""))
    ) {
      await pool.query(
        "UPDATE legalflow.invoice_payments SET status='expired',updated_at=now() WHERE id=$1 AND status='creating' AND stripe_session_id IS NULL",
        [payment.id],
      );
      throw new HttpError(
        409,
        "This checkout attempt expired before it opened. Click Pay online again",
      );
    }
    console.error(
      JSON.stringify({
        operation: "stripe.checkout",
        invoiceId,
        code: error.code || error.type || "provider_error",
        parameter: error.param || error.raw?.param || null,
        stripeRequestId: error.requestId || error.raw?.requestId || null,
        stripeStatus: error.statusCode || null,
        message: String(error.message || "No provider detail")
          .replace(/(token=)[A-Za-z0-9_-]{43}/g, "$1[redacted]")
          .replace(/\b(?:sk|pk|rk)_(?:test|live)_[^\s"']+/g, "[redacted-key]")
          .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, "[redacted-email]")
          .slice(0, 1000),
      }),
    );
    throw new HttpError(
      502,
      "Stripe could not open checkout. Please try again; the same payment attempt will be reused",
    );
  }
}
export async function paymentStatus(user, invoiceId) {
  const invoice = await authorizedInvoice(user, invoiceId);
  if (invoice.data.status === "Paid") return { status: "Paid" };
  const p = (
    await pool.query(
      "SELECT * FROM legalflow.invoice_payments WHERE invoice_id=$1 AND status IN ('creating','open','processing') ORDER BY created_at DESC LIMIT 1",
      [invoiceId],
    )
  ).rows[0];
  if (p?.stripe_session_id) {
    const mode = attemptMode(p);
    try {
      await applyStripeSession(
        await stripeClient(mode).checkout.sessions.retrieve(
          p.stripe_session_id,
        ),
      );
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(
        502,
        "Could not check Stripe payment status. Your invoice will update when confirmation arrives",
      );
    }
  }
  const current = (
    await pool.query("SELECT data FROM legalflow.invoices WHERE id=$1", [
      invoiceId,
    ])
  ).rows[0];
  return { status: current.data.status };
}
export async function processStripeEvent(event) {
  const mode = event.livemode ? "live" : "test";
  if (
    ![
      "checkout.session.completed",
      "checkout.session.async_payment_succeeded",
      "checkout.session.async_payment_failed",
      "checkout.session.expired",
    ].includes(event.type)
  )
    return;
  // A delayed failure event may arrive out of order. Check the current Stripe
  // session before releasing its attempt for another payment.
  const session =
    event.type === "checkout.session.async_payment_failed"
      ? await stripeClient(mode).checkout.sessions.retrieve(
          event.data.object.id,
        )
      : event.data.object;
  await applyStripeSession(session, event);
}

function publicReturn(base, outcome) {
  const url = new URL(base);
  url.searchParams.set("payment", outcome);
  return url.href;
}
// Reuse an existing public checkout; reconcile and expire an old private checkout
// before replacing it. Never issue two simultaneously payable Stripe sessions.
export async function createPublicCheckout(user, invoiceId) {
  for (let n = 0; n < 3; n++) {
    const result = await createCheckout(user, invoiceId);
    if (result.paid) return result;
    const attempt = (
      await pool.query(
        "SELECT * FROM legalflow.invoice_payments WHERE invoice_id=$1 AND status IN ('creating','open','processing') ORDER BY created_at DESC LIMIT 1",
        [invoiceId],
      )
    ).rows[0];
    assert(
      attempt?.stripe_session_id,
      409,
      "Payment is being confirmed. Please refresh shortly",
    );
    const mode = attemptMode(attempt);
    let validReturn = false;
    try {
      const u = new URL(attempt.checkout_parameters.success_url);
      const token = new URLSearchParams(u.hash.slice(1)).get("token");
      validReturn =
        u.origin === new URL(env.APP_ORIGIN).origin &&
        u.pathname === "/pay/invoice" &&
        token &&
        (await publicInvoice(token)).id === invoiceId;
    } catch {}
    if (validReturn) return result;
    let session = await stripeClient(
      attemptMode(attempt),
    ).checkout.sessions.retrieve(attempt.stripe_session_id);
    if (session.payment_status === "paid") {
      await applyStripeSession(session);
      return { paid: true };
    }
    assert(
      session.status !== "complete",
      409,
      "Payment is processing. Please refresh shortly",
    );
    if (session.status === "open") {
      try {
        session = await stripeClient(mode).checkout.sessions.expire(session.id);
      } catch {
        session = await stripeClient(mode).checkout.sessions.retrieve(
          session.id,
        );
      }
    }
    await applyStripeSession(session);
    if (session.payment_status === "paid") return { paid: true };
    assert(
      session.status === "expired",
      409,
      "Could not replace the earlier checkout safely. Please try again shortly",
    );
  }
  throw new HttpError(409, "Checkout changed. Refresh and try again");
}
