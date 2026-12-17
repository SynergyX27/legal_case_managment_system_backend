CREATE TABLE legalflow.user_avatars (
 user_id text PRIMARY KEY REFERENCES legalflow.users(id) ON DELETE CASCADE,
 content bytea NOT NULL,
 mime text NOT NULL CHECK (mime IN ('image/png','image/jpeg','image/webp')),
 version text NOT NULL,
 updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE legalflow.users ADD COLUMN avatar_version text;
