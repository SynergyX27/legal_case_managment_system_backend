import "dotenv/config";
import dotenv from "dotenv";
import { fileURLToPath } from "node:url";
// Optional private SMTP overlay. Existing .env / Render variables take priority.
if (process.env.NODE_ENV !== "test")
  dotenv.config({
    path: fileURLToPath(new URL("../../.env.smtp", import.meta.url)),
    quiet: true,
  });
import { z } from "zod";
const schema = z.object({
  WORKDAY_GPS_ENABLED: z.enum(["true", "false"]).default("false").transform(v => v === "true"),
  TWILIO_SMS_ENABLED: z.enum(["true","false"]).default("false").transform(v=>v==="true"),
  TWILIO_ACCOUNT_SID: z.string().trim().default(""),
  TWILIO_API_KEY_SID: z.string().trim().default(""),
  TWILIO_API_KEY_SECRET: z.string().default(""),
  TWILIO_AUTH_TOKEN: z.string().default(""),
  TWILIO_MESSAGING_SERVICE_SID: z.string().trim().default(""),
  TWILIO_FROM_NUMBER: z.string().trim().default(""),
  TWILIO_INCOMING_WEBHOOK_URL: z.string().trim().default(""),
  IMAP_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  IMAP_HOST: z.string().default("imap.gmail.com"),
  IMAP_PORT: z.coerce.number().int().min(1).max(65535).default(993),
  IMAP_USER: z.string().default(""),
  IMAP_PASSWORD: z.string().default(""),
  IMAP_POLL_SECONDS: z.coerce.number().int().min(30).max(3600).default(60),

  SMTP_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  SMTP_HOST: z.string().trim().default(""),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(465),
  SMTP_SECURE: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),
  SMTP_USER: z.string().trim().default(""),
  SMTP_PASSWORD: z.string().default(""),
  MAIL_FROM: z.union([z.literal(""), z.string().email()]).default(""),
  MAIL_FROM_NAME: z.string().trim().max(100).default("LegalFlow"),
  EMAIL_POLL_SECONDS: z.coerce.number().int().min(2).max(300).default(10),
  MOBILE_APP_SCHEME: z
    .string()
    .regex(/^[a-z][a-z0-9+.-]*$/)
    .default("legalflow"),
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  DATABASE_URL: z.string().url(),
  DB_SSL_MODE: z.enum(["verify-full", "disable"]).default("verify-full"),
  SESSION_SECRET: z.string().min(32),
  APP_ORIGIN: z.string().url(),
  APP_ENCRYPTION_KEY: z.string().regex(/^[a-fA-F0-9]{64}$/),
  STRIPE_TEST_SECRET_KEY: z
    .union([z.literal(""), z.string().regex(/^sk_test_/)])
    .default(""),
  STRIPE_TEST_WEBHOOK_SECRET: z
    .union([z.literal(""), z.string().startsWith("whsec_")])
    .default(""),
  STRIPE_LIVE_SECRET_KEY: z
    .union([z.literal(""), z.string().regex(/^sk_live_/)])
    .default(""),
  STRIPE_LIVE_WEBHOOK_SECRET: z
    .union([z.literal(""), z.string().startsWith("whsec_")])
    .default(""),
  STRIPE_SECRET_KEY: z
    .union([z.literal(""), z.string().regex(/^sk_(test|live)_/)])
    .default(""),
  STRIPE_WEBHOOK_SECRET: z
    .union([z.literal(""), z.string().startsWith("whsec_")])
    .default(""),
  GOOGLE_MAPS_API_KEY: z.string().trim().default(""),
  DROPBOX_APP_KEY: z.string().default(""),
  DROPBOX_APP_SECRET: z.string().default(""),
  DROPBOX_REFRESH_TOKEN: z.string().default(""),
  DROPBOX_REDIRECT_URI: z.string().url(),
  DROPBOX_ROOT: z
    .string()
    .regex(/^\/[A-Za-z0-9_/-]+$/)
    .default("/LegalFlow"),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(50).default(10),
  MAX_FILE_MB: z.coerce.number().int().min(1).max(100).default(25),
  TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),
  FRONTEND_DIST: z.string().default("../frontend/dist"),
});
export const env = schema.parse(process.env);
if (env.NODE_ENV === "production" && !env.APP_ORIGIN.startsWith("https://"))
  throw new Error("Production requires an HTTPS APP_ORIGIN");
if (new URL(env.DROPBOX_REDIRECT_URI).origin !== new URL(env.APP_ORIGIN).origin)
  throw new Error("Dropbox redirect must use APP_ORIGIN");

if (
  env.SMTP_ENABLED &&
  (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASSWORD || !env.MAIL_FROM)
)
  throw new Error(
    "Enabled email requires SMTP_HOST, SMTP_USER, SMTP_PASSWORD and MAIL_FROM",
  );
if (env.SMTP_ENABLED && env.SMTP_PORT === 465 && !env.SMTP_SECURE)
  throw new Error("SMTP port 465 requires SMTP_SECURE=true");

if (env.IMAP_ENABLED && (!env.IMAP_USER || !env.IMAP_PASSWORD))
  throw new Error(
    "Set IMAP_USER and IMAP_PASSWORD before enabling incoming email",
  );

if(env.TWILIO_SMS_ENABLED){
 const credentials=env.TWILIO_API_KEY_SID
  ? /^SK[0-9a-f]{32}$/i.test(env.TWILIO_API_KEY_SID)&&!!env.TWILIO_API_KEY_SECRET
  : !!env.TWILIO_AUTH_TOKEN;
 const sender=env.TWILIO_MESSAGING_SERVICE_SID
  ? /^MG[0-9a-f]{32}$/i.test(env.TWILIO_MESSAGING_SERVICE_SID)
  : /^\+1[2-9]\d{2}[2-9]\d{6}$/.test(env.TWILIO_FROM_NUMBER);
 if(!/^AC[0-9a-f]{32}$/i.test(env.TWILIO_ACCOUNT_SID)||!credentials||!sender)
  throw new Error("Enabled Twilio SMS requires a valid account SID, API key credentials or auth token, and a messaging service SID or US-format SMS sender number");
}

if (env.TWILIO_INCOMING_WEBHOOK_URL) {
  let incomingUrl;
  try { incomingUrl = new URL(env.TWILIO_INCOMING_WEBHOOK_URL); }
  catch { throw new Error("TWILIO_INCOMING_WEBHOOK_URL must be an absolute HTTPS URL"); }
  const expectedPath = "/api/twilio/sms/incoming";
  if (incomingUrl.protocol !== "https:" || incomingUrl.username || incomingUrl.password ||
      incomingUrl.pathname !== expectedPath || incomingUrl.search || incomingUrl.hash ||
      env.TWILIO_INCOMING_WEBHOOK_URL !== incomingUrl.origin + expectedPath)
    throw new Error("TWILIO_INCOMING_WEBHOOK_URL must be a canonical HTTPS URL ending in /api/twilio/sms/incoming, without query or fragment");
  if (!/^AC[0-9a-f]{32}$/i.test(env.TWILIO_ACCOUNT_SID) || !env.TWILIO_AUTH_TOKEN)
    throw new Error("Incoming Twilio SMS requires the Account SID and actual Account Auth Token, even when sending uses an API key");
}
