# RELMM backend — Document Studio SMS and recipient consent

This is the complete backend source snapshot including the current Connect and
onboarding features available in the workspace. It is not an installer patch.
Back up the database and merge/replace source files in your current backend repo
without overwriting secrets or Git history. If your deployed code contains later
changes not in this snapshot, merge the SMS-specific changes instead.

## 1. Install and validate

Use Node 22.12+ and run:

```bash
npm ci
npm run migrate
npm run check
node --test test/sms-recipient-consent.test.js test/twilio-incoming-webhook.test.js test/studio-sms-delivery.test.js
```

The consent migration is `060_sms_recipient_consent.sql`. The migration runner
tracks full filenames and also supports the existing `060_connect.sql` migration.
Do not renumber already applied migrations.

## 2. Backend Render environment variables

Keep **all unrelated environment variables** and the existing APP_ENCRYPTION_KEY.
Set these six SMS-related entries in the backend service:

```dotenv
TWILIO_SMS_ENABLED=true
TWILIO_ACCOUNT_SID=YOUR_ACCOUNT_SID
TWILIO_AUTH_TOKEN=YOUR_NEW_AUTH_TOKEN
TWILIO_FROM_NUMBER=+14705946090
TWILIO_MESSAGING_SERVICE_SID=YOUR_APPROVED_MG_SID
TWILIO_INCOMING_WEBHOOK_URL=https://platform.relmm.com/api/twilio/sms/incoming
```

Replace placeholders with real values in Render only. Never send secrets in chat.
Rotate the exposed Auth Token. The sending API now uses Account SID + Auth Token
and the exact To, From, Body form fields. It does not use API-key credentials or
auto-select a sender through MessagingServiceSid. The MG SID still identifies
the registered consent program and its inbound webhook. Keep the real sender
in that approved Messaging Service and verify carrier delivery and opt-out.

SMS_CONSENT_NUMBER is no longer used; the same TWILIO_FROM_NUMBER is used for
consent and outbound sending. TWILIO_API_KEY_SID and TWILIO_API_KEY_SECRET are
not used by Studio SMS. SMS_CONSENT_ENABLED defaults to true when fully
configured; an existing false value must be removed or set to true to enable
enrollment. SMS_CONSENT_ALLOWED_ORIGINS defaults to
https://relmm.com,https://www.relmm.com . Existing explicit overrides remain
supported. If the approved sender/service and encryption key have not changed,
previously confirmed consent identifiers remain valid.

Public website Render service: VITE_SMS_NUMBER=+14705946090,
VITE_SMS_API_URL=https://platform.relmm.com/api and VITE_CONTACT_EMAIL set
to the real support inbox. Redeploy the public site if variables changed.
Do not put Auth Tokens or other credentials into VITE variables.

Keep TWILIO_SMS_ENABLED=false until the campaign/sender and the inbound
webhook are configured. The consent form can record pending requests
independently. SMS is unavailable unless the consent setup is complete;
email-only signing remains available.

## Revised single-step enrollment (optional)

Default behavior remains the existing registered website + START flow.
After receiving approval for the revised web-only opt-in method, set
`SMS_CONSENT_MODE=single` in the backend and
`VITE_SMS_CONSENT_MODE=single` in the public website, then deploy both.
New v2 checkbox submissions enroll immediately; no START for new recipients.
Previously opted-out numbers still need a new form and START to clear the
provider opt-out. The success screen avoids revealing another number's
subscription status. Unconfirmed legacy requests are not activated merely
by changing the setting; a fresh v2 form must be submitted.
Consent IDs and record structure remain unchanged; no new migration needed.
Keep the signed incoming webhook and approved service configured for STOP.
Do not activate the revised mode against the existing two-step campaign.
To roll back, remove both mode variables and redeploy both projects;
single-step-only consent is not eligible in double-step mode until a
fresh v1 form and START are completed.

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

Automated tests use isolated databases and mocked Twilio requests. No real
SMS, production DB changes, or Twilio account changes are performed.
Verify the deployment and carrier delivery with a consenting test recipient.
