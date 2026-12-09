BEGIN;
SELECT pg_advisory_xact_lock(hashtext('legalflow-migrations'));
CREATE SCHEMA IF NOT EXISTS legalflow;
CREATE TABLE IF NOT EXISTS legalflow.migrations(name text PRIMARY KEY, applied_at timestamptz DEFAULT now());

CREATE TABLE IF NOT EXISTS legalflow.set_shares(
  file_id text PRIMARY KEY REFERENCES legalflow.task_files(id) ON DELETE CASCADE,
  token uuid UNIQUE NOT NULL,
  approved_by text NOT NULL REFERENCES legalflow.users(id),
  approved_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS legalflow.field_location_access(
  member text NOT NULL REFERENCES legalflow.users(id) ON DELETE CASCADE,
  viewer text NOT NULL REFERENCES legalflow.users(id) ON DELETE CASCADE,
  granted_by text NOT NULL REFERENCES legalflow.users(id),
  granted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(member,viewer),
  CHECK(member<>viewer)
);
CREATE INDEX IF NOT EXISTS field_location_access_viewer ON legalflow.field_location_access(viewer,member);
INSERT INTO legalflow.migrations(name) VALUES('022_field_review_and_location_access.sql') ON CONFLICT(name) DO NOTHING;
COMMIT;

SELECT name,applied_at FROM legalflow.migrations WHERE name='022_field_review_and_location_access.sql';
