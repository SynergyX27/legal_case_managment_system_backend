CREATE TABLE legalflow.crew_onboarding_documents (
 id text PRIMARY KEY,
 member text NOT NULL UNIQUE REFERENCES legalflow.users(id) ON DELETE CASCADE,
 filename text NOT NULL,
 content bytea NOT NULL,
 approved_at timestamptz NOT NULL,
 reviewer text REFERENCES legalflow.users(id) ON DELETE SET NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
