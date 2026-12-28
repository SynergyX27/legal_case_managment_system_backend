-- User-initiated erasure, separate from office account deactivation.
CREATE TABLE legalflow.account_deletion_requests (
  id uuid PRIMARY KEY,
  user_id text NOT NULL REFERENCES legalflow.users(id),
  verified_at timestamptz,
  verification_method text CHECK (verification_method IN ('password','manual')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','completed','closed')),
  requested_at timestamptz NOT NULL DEFAULT now(),
  reviewed_at timestamptz,
  reviewer_id text REFERENCES legalflow.users(id),
  verification_note text,
  retention_note text,
  retention_review_on date,
  cleanup_note text,
  close_reason text
);
CREATE UNIQUE INDEX account_deletion_one_pending ON legalflow.account_deletion_requests(user_id) WHERE status='pending';
CREATE INDEX account_deletion_queue ON legalflow.account_deletion_requests(status,requested_at);
ALTER TABLE legalflow.users ADD COLUMN account_erased_at timestamptz;
