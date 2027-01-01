import {createHmac, timingSafeEqual} from "node:crypto";

export const TWILIO_INCOMING_SMS_PATH = "/api/twilio/sms/incoming";
const emptyTwiml = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';

// Twilio's standard application/x-www-form-urlencoded webhook signature.
// This endpoint intentionally accepts one canonical HTTPS URL, no query string,
// and unique form names. Unknown form fields are signed as well.
export function verifyTwilioFormSignature(authToken, canonicalUrl, form, signature) {
  if (!authToken || typeof signature !== "string" || !/^[A-Za-z0-9+/]{27}=$/.test(signature)) return false;
  const entries = [...form.entries()];
  const names = new Set(entries.map(([name]) => name));
  if (names.size !== entries.length || names.has("")) return false;
  let input = canonicalUrl;
  for (const name of [...names].sort()) input += name + form.get(name);
  const expected = createHmac("sha1", authToken).update(input, "utf8").digest();
  const provided = Buffer.from(signature, "base64");
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

// No reply SMS, attachment downloads or message-body logs. Signed consent events
// are recorded by the application callback.
// Twilio remains the inbox and manages the provider-side STOP/START responses.
export function createTwilioIncomingSmsHandler({webhookUrl, accountSid, authToken, onConsentEvent=async()=>{}}) {
  return async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (!webhookUrl || !accountSid || !authToken) return res.status(503).type("text/plain").send("Webhook not configured");
    if (req.originalUrl !== TWILIO_INCOMING_SMS_PATH) return res.status(404).end();
    if (!req.is("application/x-www-form-urlencoded") || typeof req.body !== "string") {
      return res.status(415).type("text/plain").send("Expected a URL-encoded form");
    }
    const form = new URLSearchParams(req.body);
    const signature = req.get("X-Twilio-Signature");
    if (!verifyTwilioFormSignature(authToken, webhookUrl, form, signature) ||
        form.get("AccountSid") !== accountSid) {
      return res.status(403).type("text/plain").send("Invalid webhook signature");
    }
    // Only accept a real inbound Messaging payload, not a voice/status callback.
    if (!/^(SM|MM)[0-9a-f]{32}$/i.test(form.get("MessageSid") || "") ||
        !form.get("From") || !form.get("To") || !form.has("Body")) {
      return res.status(400).type("text/plain").send("Invalid incoming message payload");
    }
    await onConsentEvent(form);
    // Twilio already retains the received text in Messaging Logs. Empty TwiML
    // acknowledges it without generating an outbound text or a duplicate STOP reply.
    return res.status(200).type("text/xml").send(emptyTwiml);
  };
}
