CREATE TABLE legalflow.push_devices (
 id text PRIMARY KEY,
 user_id text NOT NULL REFERENCES legalflow.users(id) ON DELETE CASCADE,
 session_id text NOT NULL REFERENCES legalflow.mobile_sessions(id) ON DELETE CASCADE,
 token text NOT NULL UNIQUE,
 platform text NOT NULL CHECK(platform IN ('android','ios')),
 active boolean NOT NULL DEFAULT true,
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX push_devices_user ON legalflow.push_devices(user_id) WHERE active;
CREATE TABLE legalflow.push_outbox (
 id text PRIMARY KEY,
 device_id text NOT NULL REFERENCES legalflow.push_devices(id) ON DELETE CASCADE,
 user_id text NOT NULL REFERENCES legalflow.users(id) ON DELETE CASCADE,
 event_key text NOT NULL,
 payload jsonb NOT NULL,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','receipt','done','failed')),
 ticket_id text,
 attempts integer NOT NULL DEFAULT 0,
 next_at timestamptz NOT NULL DEFAULT now(),
 lease_until timestamptz,
 last_error text,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(device_id,event_key)
);
CREATE INDEX push_outbox_due ON legalflow.push_outbox(next_at) WHERE state IN ('pending','receipt');
