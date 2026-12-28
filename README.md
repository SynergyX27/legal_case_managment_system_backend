# RELMM backend companion — recipient consent for Document Studio SMS

This is an additive patch for the existing Node/Express/PostgreSQL backend, NOT a full replacement. Apply it before publishing the companion static public site. Prerequisites: the previously delivered Document Studio SMS Delivery Update and Twilio Incoming SMS Webhook Update are installed. Keep unrelated backend changes.

## 1. Install safely

Back up the database and commit/backup your current backend changes. Extract this package outside of your existing backend. From a shell with Node 22+:

```bash
node /path/to/extracted-package/apply-to-backend.mjs /path/to/existing/backend
```

On Windows, use quoted absolute paths (e.g. node "C:\\path\\to\\apply-to-backend.mjs" "D:\\projects\\backend").

The installer checks exact integration anchors and all new-file conflicts before it writes anything. It adds the public consent router, service, migration and test, and makes targeted edits to app.js, signed webhook, SMS gateway and studio contact validation. If it reports missing prerequisites or incompatible code, STOP; do not overwrite other files. Merge against the current source or provide the latest backend for a tailored patch. The migration number is 060; if that migration name is already in use, resolve numbering before applying. Review git diff.

In the actual backend run:

```bash
npm run migrate
node --test test/sms-recipient-consent.test.js test/twilio-incoming-webhook.test.js
npm run check
```

The new test uses fake credentials and an isolated PGlite database; no real SMS or production database. If running older SMS delivery tests, they now need confirmed recipient consent in their test fixtures; do not bypass the consent gate in production.

## 2. Backend Render environment variables

Keep existing secrets (do not disclose them). Set:

```dotenv
SMS_CONSENT_ENABLED=true
SMS_CONSENT_NUMBER=+12025550142
SMS_CONSENT_ALLOWED_ORIGINS=https://relmm.com,https://www.relmm.com
TWILIO_INCOMING_WEBHOOK_URL=https://platform.relmm.com/api/twilio/sms/incoming
TWILIO_SMS_ENABLED=false
```

Replace the RESERVED DUMMY number with your purchased real number. The same real number must be configured on the public site as VITE_SMS_NUMBER. Example numbers are not permitted by the enrollment API.

Existing TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN (actual account Auth Token for webhook HMAC validation), TWILIO_MESSAGING_SERVICE_SID (MG...), optional sending API-key credentials, and APP_ENCRYPTION_KEY must be set correctly. If TWILIO_FROM_NUMBER is also set, it must match SMS_CONSENT_NUMBER. Use a dedicated RELMM Messaging Service containing ONLY the one registered US number configured above. Do not rotate the existing APP_ENCRYPTION_KEY just for this feature; consent identifiers depend on it. Changing the sender/service or key intentionally requires fresh consents.

The web API may record pending consent while TWILIO_SMS_ENABLED=false (useful for campaign review); nothing is sent by this public POST. No existing attestation-only recipient is automatically enrolled. After campaign approval and Twilio configuration, set TWILIO_SMS_ENABLED=true and redeploy. Email-only signing is unchanged. Choose email for recipients who have not personally opted in.

## 3. Twilio Messaging Service configuration

In the dedicated Messaging Service's inbound integration, select Send a webhook, HTTP POST, and enter:

https://platform.relmm.com/api/twilio/sms/incoming

Enable Advanced Opt-Out for the service; review the settings before enabling (Twilio may require support to disable later). Configure English keywords START, STOP and HELP, ensuring that the standard opt-out keyword aliases remain supported. Verify inbound messages are delivered to the webhook with OptOutType (START/STOP/HELP). Twilio sends the keyword responses; the backend returns empty TwiML, records signed STOP/START events and sends no duplicate reply. START activation requires exactly START and a pending web request from the last 24 hours.

Suggested Advanced Opt-Out responses (check brand and configured support details before saving):
- START: RELMM Agreement Notifications: START received. If you submitted the RELMM consent form in the last 24 hours, you're enrolled. Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to opt out. https://relmm.com/sms-consent
- STOP: RELMM Agreement Notifications: You have unsubscribed. No further program texts will be sent unless you enroll again. https://relmm.com/sms-consent
- HELP: RELMM Agreement Notifications: For help visit https://relmm.com/sms-support. Msg & data rates may apply. Reply STOP to opt out.

Do not send any unsolicited SMS or signing invitations until the recipient has confirmed. The program uses a web form AND a recipient-initiated START confirmation. STOP is recorded even when enrollment is disabled if the sender/account configuration is still present. Provider suppression is also required; verify real STOP behavior.

## 4. Behavior and test checklist

- Public POST /api/public/sms-consent: exact allowed website origins, JSON consent version and explicit checkbox required, IP rate limiting, no cookies/auth, no SMS sends. The response is the same for any valid phone number; it does not reveal account or subscription status.
- Database: HMAC-derived phone identifier bound to the program and configured sender/service; stores pending/confirmed/stopped statuses, timestamps, version and signed provider event IDs. No raw message bodies or public-form phone numbers logged. The existing studio signer records still retain their phone numbers for delivery.
- Proof: pending expires after 24h; only verified Twilio START events can activate a pending request. STOP stops delivery. Duplicate provider IDs are ignored; provider retry does not replay historical changes. Re-enrollment requires a fresh web form and START. HELP is provider handled. Consent version relmm-signing-v1 corresponds to the exact checkbox wording in the companion website.
- Document Studio: new send/correction validates confirmed consent server-side; every outbound signing SMS rechecks consent, including reminders and scheduled jobs. If STOP occurs after an agreement is sent, later SMS are blocked; email remains available. Old queued/in-flight messages cannot be recalled; provider opt-out enforcement is required for race conditions.
- Test real controlled number after approval: submit form; attempt send before START (reject); text START; verify welcome and sign invitation; reply HELP; reply STOP; attempt send/reminder (reject); fresh form and START if you want to opt in again. Verify Twilio logs and actual device delivery.
- Keep the privacy / consent audit retention aligned with client policy. The 24h validity prevents activation of expired requests; records remain for consent/audit evidence and are not automatically purged. Define access, retention and deletion procedures with the client.

## Testing limitations

Patch anchors were checked against the available prior SMS-delivery and webhook source. Isolated database tests, the actual SMS gateway with mock Twilio HTTP calls, CORS/form tests and the existing signed webhook tests passed. The workspace has an older platform snapshot missing some unrelated later Studio modules, so a complete newest-platform build/integration was not verified. Run the full backend and Studio regression suite on your actual backend before deploying. No actual Twilio account changes or live SMS delivery were performed.
