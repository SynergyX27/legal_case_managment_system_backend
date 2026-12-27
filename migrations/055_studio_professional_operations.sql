ALTER TABLE legalflow.studio_workspaces ADD COLUMN restricted boolean NOT NULL DEFAULT false,
 ADD COLUMN retention_days integer NOT NULL DEFAULT 0 CHECK(retention_days BETWEEN 0 AND 3650);
CREATE TABLE legalflow.studio_workspace_members (
 workspace_id text NOT NULL REFERENCES legalflow.studio_workspaces(id) ON DELETE CASCADE,
 user_id text NOT NULL REFERENCES legalflow.users(id) ON DELETE CASCADE,
 PRIMARY KEY(workspace_id,user_id)
);
ALTER TABLE legalflow.studio_envelopes
 ADD COLUMN field_rules jsonb NOT NULL DEFAULT '{}'::jsonb,
 ADD COLUMN scheduled_at timestamptz,
 ADD COLUMN dispatched_at timestamptz,
 ADD COLUMN terminal_at timestamptz,
 ADD COLUMN terminal_reason text,
 ADD COLUMN expiration_warning_days integer NOT NULL DEFAULT 0 CHECK(expiration_warning_days BETWEEN 0 AND 30),
 ADD COLUMN attach_completed_pdf boolean NOT NULL DEFAULT false,
 ADD COLUMN archived_at timestamptz;
ALTER TABLE legalflow.studio_signers
 ADD COLUMN prefill jsonb NOT NULL DEFAULT '{}'::jsonb,
 ADD COLUMN draft jsonb,
 ADD COLUMN signed_ip text,
 ADD COLUMN signed_agent text,
 ADD COLUMN identity_version integer NOT NULL DEFAULT 0;
ALTER TABLE legalflow.studio_mail_jobs DROP CONSTRAINT studio_mail_jobs_kind_check;
ALTER TABLE legalflow.studio_mail_jobs ADD CONSTRAINT studio_mail_jobs_kind_check CHECK(kind IN ('ready','reminder','completed','invitation','expiration','declined','cancelled'));
CREATE TABLE legalflow.studio_comments (
 id text PRIMARY KEY,
 envelope_id text NOT NULL REFERENCES legalflow.studio_envelopes(id),
 signer_id text NOT NULL REFERENCES legalflow.studio_signers(id),
 identity_version integer NOT NULL DEFAULT 0,
 author_kind text NOT NULL CHECK(author_kind IN ('office','signer')),
 author_name text NOT NULL,
 message text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX studio_comments_thread ON legalflow.studio_comments(envelope_id,signer_id,created_at);
CREATE INDEX studio_scheduled_due ON legalflow.studio_envelopes(scheduled_at) WHERE scheduled_at IS NOT NULL AND dispatched_at IS NULL;
CREATE INDEX studio_archive_due ON legalflow.studio_envelopes(workspace_id,archived_at);
