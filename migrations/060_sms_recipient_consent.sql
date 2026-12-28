-- Consent is specific to the RELMM signing-message program and the configured sender.
CREATE TABLE IF NOT EXISTS legalflow.sms_recipient_consent (
  phone_key text PRIMARY KEY,
  state text NOT NULL CHECK (state IN ('pending','active','stopped')),
  consent_version text NOT NULL,
  requested_at timestamptz,
  pending_until timestamptz,
  confirmed_at timestamptz,
  stopped_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS legalflow.sms_recipient_consent_events (
  id text PRIMARY KEY,
  phone_key text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('web_requested','confirmed','stopped','start_ignored')),
  consent_version text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sms_recipient_consent_events_phone ON legalflow.sms_recipient_consent_events(phone_key,occurred_at DESC);
