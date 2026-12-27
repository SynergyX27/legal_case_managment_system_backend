-- Persistent studio workspaces and multi-recipient signature envelopes.
CREATE TABLE legalflow.studio_workspaces (
 id text PRIMARY KEY,
 name text NOT NULL,
 client_id text REFERENCES legalflow.clients(id) ON DELETE SET NULL,
 case_id text REFERENCES legalflow.cases(id) ON DELETE SET NULL,
 created_by text NOT NULL REFERENCES legalflow.users(id),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE legalflow.studio_files (
 id text PRIMARY KEY,
 workspace_id text NOT NULL REFERENCES legalflow.studio_workspaces(id) ON DELETE RESTRICT,
 name text NOT NULL,
 mime text NOT NULL,
 contents bytea NOT NULL,
 created_by text NOT NULL REFERENCES legalflow.users(id),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX studio_files_workspace ON legalflow.studio_files(workspace_id,created_at DESC);
CREATE TABLE legalflow.studio_envelopes (
 id text PRIMARY KEY,
 workspace_id text NOT NULL REFERENCES legalflow.studio_workspaces(id) ON DELETE RESTRICT,
 file_id text NOT NULL REFERENCES legalflow.studio_files(id) ON DELETE RESTRICT,
 title text NOT NULL,
 created_by text NOT NULL REFERENCES legalflow.users(id),
 ordered boolean NOT NULL DEFAULT true,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','completed','declined','cancelled')),
 source_hash text NOT NULL,
 working_pdf bytea NOT NULL,
 completed_hash text,
 created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL DEFAULT now()+interval '7 days',
 completed_at timestamptz
);
CREATE INDEX studio_envelopes_workspace ON legalflow.studio_envelopes(workspace_id,created_at DESC);
CREATE TABLE legalflow.studio_signers (
 id text PRIMARY KEY,
 envelope_id text NOT NULL REFERENCES legalflow.studio_envelopes(id) ON DELETE RESTRICT,
 user_id text REFERENCES legalflow.users(id) ON DELETE SET NULL,
 email text NOT NULL,
 display_name text NOT NULL,
 position integer NOT NULL CHECK(position>0),
 field_names jsonb NOT NULL,
 token_hash text NOT NULL UNIQUE,
 delivery text NOT NULL DEFAULT 'sending' CHECK(delivery IN ('sending','sent','failed')),
 viewed_at timestamptz,
 signed_at timestamptz,
 declined_at timestamptz,
 signer_name text,
 consent_at timestamptz,
 signed_hash text,
 UNIQUE(envelope_id,position),
 UNIQUE(envelope_id,email)
);
CREATE INDEX studio_signers_user ON legalflow.studio_signers(user_id);
