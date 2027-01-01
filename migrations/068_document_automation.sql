CREATE TABLE legalflow.automation_templates (
 id text PRIMARY KEY, owner_id text NOT NULL REFERENCES legalflow.users(id), name text NOT NULL,
 blocks jsonb NOT NULL, layout jsonb NOT NULL, mappings jsonb NOT NULL DEFAULT '{}', updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE legalflow.automation_collections (
 id text PRIMARY KEY, owner_id text NOT NULL REFERENCES legalflow.users(id), name text NOT NULL, template_ids jsonb NOT NULL
);
CREATE TABLE legalflow.automation_signatures (
 id text PRIMARY KEY, owner_id text NOT NULL REFERENCES legalflow.users(id), name text NOT NULL,
 value text NOT NULL, grants jsonb NOT NULL DEFAULT '[]', created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE legalflow.automation_jobs (
 id text PRIMARY KEY, owner_id text NOT NULL REFERENCES legalflow.users(id), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE legalflow.automation_items (
 id text PRIMARY KEY, job_id text NOT NULL REFERENCES legalflow.automation_jobs(id) ON DELETE CASCADE,
 case_id text REFERENCES legalflow.cases(id) ON DELETE CASCADE, name text NOT NULL, blocks jsonb NOT NULL, layout jsonb NOT NULL,
 field_values jsonb NOT NULL, recipient text, status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','ready','failed','approved')),
 position integer NOT NULL DEFAULT 0, signing_envelope_id text REFERENCES legalflow.studio_envelopes(id) ON DELETE SET NULL, pdf bytea, error text, approved_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX automation_items_job ON legalflow.automation_items(job_id);
CREATE INDEX automation_items_queue ON legalflow.automation_items(created_at) WHERE status='queued';
ALTER TABLE legalflow.documents ADD COLUMN automation_item_id text UNIQUE REFERENCES legalflow.automation_items(id) ON DELETE CASCADE;
