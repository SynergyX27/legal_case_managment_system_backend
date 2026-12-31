-- Existing messages and manually sent announcements are preserved.
DROP TRIGGER IF EXISTS connect_mirror_status_notice ON legalflow.notifications;
ALTER TABLE legalflow.connect_messages ADD COLUMN IF NOT EXISTS automatic_title text;
ALTER TABLE legalflow.connect_messages ADD COLUMN IF NOT EXISTS automatic_tone text;
ALTER TABLE legalflow.connect_messages ADD COLUMN IF NOT EXISTS automatic_event text;
CREATE TABLE legalflow.connect_automatic_settings (
 event text PRIMARY KEY,
 enabled boolean NOT NULL DEFAULT true,
 title text NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 120),
 template text NOT NULL CHECK(length(trim(template)) BETWEEN 1 AND 3500),
 crew boolean NOT NULL DEFAULT true,
 office boolean NOT NULL DEFAULT false,
 push boolean NOT NULL DEFAULT false,
 updated_by text REFERENCES legalflow.users(id) ON DELETE SET NULL,
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE legalflow.connect_automatic_history (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 event text NOT NULL, event_key text NOT NULL,
 subject_id text NOT NULL REFERENCES legalflow.users(id) ON DELETE CASCADE, recipient_id text NOT NULL REFERENCES legalflow.users(id) ON DELETE CASCADE,
 assignment_id text, channel text NOT NULL CHECK(channel IN ('status','office')),
 title text NOT NULL, body text NOT NULL,
 status text NOT NULL CHECK(status IN ('sent','skipped','failed')),
 detail text, push_requested boolean NOT NULL DEFAULT false,
 push_event_key text,
 message_id bigint REFERENCES legalflow.connect_messages(id) ON DELETE SET NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(event,event_key,recipient_id,channel,subject_id)
);
CREATE INDEX connect_automatic_history_created ON legalflow.connect_automatic_history(created_at DESC,id);
CREATE INDEX connect_automatic_history_event ON legalflow.connect_automatic_history(event,created_at DESC);
CREATE INDEX IF NOT EXISTS connect_automatic_push_event ON legalflow.push_outbox(event_key);
