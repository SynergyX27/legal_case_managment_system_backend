CREATE TABLE legalflow.signing_requests (
 id text PRIMARY KEY,
 created_by text NOT NULL REFERENCES legalflow.users(id),
 recipient_user_id text REFERENCES legalflow.users(id) ON DELETE SET NULL,
 recipient_email text NOT NULL,
 title text NOT NULL,
 token_hash text NOT NULL UNIQUE,
 status text NOT NULL CHECK (status IN ('sending','pending','failed','completed')),
 source_pdf bytea NOT NULL,
 source_hash text NOT NULL,
 completed_pdf bytea,
 completed_hash text,
 signer_name text,
 consent_at timestamptz,
 completed_at timestamptz,
 expires_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX signing_requests_recipient ON legalflow.signing_requests(recipient_user_id,created_at DESC);
CREATE INDEX signing_requests_creator ON legalflow.signing_requests(created_by,created_at DESC);
