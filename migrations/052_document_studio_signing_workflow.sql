-- Additive: existing documents, tokens and signature hashes are not rewritten.
ALTER TABLE legalflow.studio_envelopes
 ADD COLUMN email_subject text,
 ADD COLUMN email_message text,
 ADD COLUMN reminder_days integer NOT NULL DEFAULT 0 CHECK(reminder_days BETWEEN 0 AND 30),
 ADD COLUMN notify_next boolean NOT NULL DEFAULT true,
 ADD COLUMN notify_complete boolean NOT NULL DEFAULT true;
ALTER TABLE legalflow.studio_signers
 ADD COLUMN notification_token_hash text UNIQUE,
 ADD COLUMN next_reminder_at timestamptz,
 ADD COLUMN initials text,
 ADD COLUMN authentication_method text;
CREATE TABLE legalflow.studio_events (
 id bigserial PRIMARY KEY,
 envelope_id text NOT NULL REFERENCES legalflow.studio_envelopes(id),
 signer_id text REFERENCES legalflow.studio_signers(id),
 kind text NOT NULL,
 occurred_at timestamptz NOT NULL DEFAULT now(),
 detail text
);
CREATE INDEX studio_events_envelope ON legalflow.studio_events(envelope_id,occurred_at,id);
CREATE TABLE legalflow.studio_mail_jobs (
 id text PRIMARY KEY,
 envelope_id text NOT NULL REFERENCES legalflow.studio_envelopes(id),
 signer_id text NOT NULL REFERENCES legalflow.studio_signers(id),
 kind text NOT NULL CHECK(kind IN ('ready','reminder','completed')),
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','sent','failed','skipped')),
 next_at timestamptz NOT NULL DEFAULT now(),
 attempts integer NOT NULL DEFAULT 0,
 lease_id text,
 lease_until timestamptz
);
CREATE INDEX studio_mail_jobs_due ON legalflow.studio_mail_jobs(next_at) WHERE state='pending';
CREATE INDEX studio_reminder_due ON legalflow.studio_signers(next_reminder_at) WHERE next_reminder_at IS NOT NULL;
CREATE TABLE legalflow.studio_templates (
 id text PRIMARY KEY,
 name text NOT NULL,
 contents bytea NOT NULL,
 title text NOT NULL,
 roles jsonb NOT NULL,
 settings jsonb NOT NULL,
 created_by text NOT NULL REFERENCES legalflow.users(id),
 created_at timestamptz NOT NULL DEFAULT now()
);
