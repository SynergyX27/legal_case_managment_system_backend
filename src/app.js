import express from "express";
import helmet from "helmet";
import session from "express-session";
import PgStore from "connect-pg-simple";
import { rateLimit } from "express-rate-limit";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { existsSync } from "node:fs";
import { env } from "./config/env.js";
import { pool, transaction } from "./config/database.js";
import { api } from "./routes/api.routes.js";
import { webhook as stripeWebhook } from "./controllers/payments.controller.js";
import { errorHandler } from "./utils/errors.js";
import { TWILIO_INCOMING_SMS_PATH, createTwilioIncomingSmsHandler } from "./services/twilio-incoming-webhook.service.js";
import {createSmsConsentRouter} from "./routes/sms-consent.routes.js";
import {consentInboundEvent,recordIncomingConsent} from "./services/sms-consent.service.js";
export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", env.TRUST_PROXY);
  app.use((req, res, next) => {
    req.id = randomUUID();
    res.setHeader("X-Request-Id", req.id);
    next();
  });
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", "blob:", "data:"],
          fontSrc: ["'self'"],
          connectSrc: ["'self'"],
          frameSrc: ["'self'"],
          mediaSrc: ["'self'", "blob:"],
          objectSrc: ["'none'"],
          upgradeInsecureRequests: env.NODE_ENV === "production" ? [] : null,
        },
      },
      crossOriginEmbedderPolicy: false,
    }),
  );
  app.get("/api/health/live", (req, res) => res.json({ ok: true }));
  app.get("/api/health/ready", async (req, res) => {
    await pool.query("SELECT 1 FROM legalflow.migrations LIMIT 1");
    await pool.query("SELECT 1 FROM legalflow.invoice_payments LIMIT 1");
    await pool.query(
      "SELECT manager_id,permissions FROM legalflow.users LIMIT 1",
    );
    await pool.query("SELECT deleted_at FROM legalflow.invoices LIMIT 1");
    await pool.query("SELECT 1 FROM legalflow.email_outbox LIMIT 1");
    await pool.query("SELECT 1 FROM legalflow.invoice_public_links LIMIT 1");
    await pool.query(
      "SELECT approval,collection_id,upload_hash FROM legalflow.documents LIMIT 1",
    );
    await pool.query("SELECT 1 FROM legalflow.file_collections LIMIT 1");
    await pool.query("SELECT 1 FROM legalflow.mobile_sessions LIMIT 1");
    await pool.query("SELECT attachments FROM legalflow.email_outbox LIMIT 1");
    await pool.query("SELECT last_value FROM legalflow.case_ref_numbers");
    await pool.query("SELECT 1 FROM legalflow.workspaces LIMIT 1");
    await pool.query("SELECT mail_headers FROM legalflow.email_outbox LIMIT 1");
    await pool.query("SELECT 1 FROM legalflow.task_time LIMIT 1");
    await pool.query("SELECT 1 FROM legalflow.set_shares LIMIT 1");
    await pool.query("SELECT 1 FROM legalflow.field_location_access LIMIT 1");
    res.json({ ok: true });
  });
  app.use(
    "/api",
    rateLimit({
      windowMs: 60000,
      limit: 400,
      standardHeaders: "draft-8",
      legacyHeaders: false,
      message: { error: "Too many requests. Please wait a minute" },
    }),
  );
  // Stripe signs the exact bytes. This route must precede JSON parsing and browser CSRF/session middleware.
  app.post(
    "/api/payments/stripe/webhook",
    express.raw({ type: "application/json", limit: "1mb" }),
    stripeWebhook,
  );
  // Provider-authenticated webhook; no browser session or CSRF is required.
  // Parse only form-encoded messages, after the existing API rate limit.
  app.post(
    TWILIO_INCOMING_SMS_PATH,
    express.text({ type: "application/x-www-form-urlencoded", limit: "64kb" }),
    createTwilioIncomingSmsHandler({
      webhookUrl: env.TWILIO_INCOMING_WEBHOOK_URL,
      accountSid: env.TWILIO_ACCOUNT_SID,
      authToken: env.TWILIO_AUTH_TOKEN,
      onConsentEvent: async form => {
        const event=consentInboundEvent(form);
        if(event) await transaction(db=>recordIncomingConsent(db,event));
      },
    }),
  );
  app.all(TWILIO_INCOMING_SMS_PATH, (req, res) => res.set("Allow", "POST").status(405).end());
  app.use("/api/public/sms-consent",createSmsConsentRouter());
  app.use("/api/cases/import/commit", express.json({ limit: "10mb" }));
  app.use("/api/document-automation", express.json({ limit: "12mb" }));
  app.use("/api", express.json({ limit: "1mb" }));
  const Store = PgStore(session);
  app.use(
    "/api",
    session({
      name: "legalflow.sid",
      secret: env.SESSION_SECRET,
      resave: false,
      saveUninitialized: false,
      store: new Store({
        pool,
        schemaName: "legalflow",
        tableName: "sessions",
        createTableIfMissing: false,
        pruneSessionInterval: 900,
      }),
      cookie: {
        httpOnly: true,
        secure: env.NODE_ENV === "production",
        sameSite: "lax",
        path: "/api",
        maxAge: 7 * 86400000,
      },
    }),
  );
  app.use("/api", api);
  app.use("/api", (req, res) =>
    res.status(404).json({ error: "This action is not available. Refresh LegalFlow and try again. If it continues, contact your administrator.",code:"ACTION_UNAVAILABLE" }),
  );
  const dist = path.resolve(env.FRONTEND_DIST);
  if (existsSync(path.join(dist, "index.html"))) {
    app.use(express.static(dist, { index: false }));
    app.get("/{*splat}", (req, res) =>
      res.sendFile(path.join(dist, "index.html")),
    );
  }
  app.use(errorHandler);
  return app;
}
