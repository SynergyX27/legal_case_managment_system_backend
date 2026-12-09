CREATE TABLE legalflow.set_shares(
  file_id text PRIMARY KEY REFERENCES legalflow.task_files(id) ON DELETE CASCADE,
  token uuid UNIQUE NOT NULL,
  approved_by text NOT NULL REFERENCES legalflow.users(id),
  approved_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE legalflow.field_location_access(
  member text NOT NULL REFERENCES legalflow.users(id) ON DELETE CASCADE,
  viewer text NOT NULL REFERENCES legalflow.users(id) ON DELETE CASCADE,
  granted_by text NOT NULL REFERENCES legalflow.users(id),
  granted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(member,viewer),
  CHECK(member<>viewer)
);
CREATE INDEX field_location_access_viewer ON legalflow.field_location_access(viewer,member);
