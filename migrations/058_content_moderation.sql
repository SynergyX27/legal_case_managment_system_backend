-- Versioned terms, private two-way messaging blocks and auditable reports.
CREATE TABLE legalflow.content_terms_acceptances (
 user_id text NOT NULL REFERENCES legalflow.users(id) ON DELETE CASCADE,
 version text NOT NULL,
 accepted_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(user_id,version)
);
CREATE TABLE legalflow.content_user_blocks (
 blocker_id text NOT NULL REFERENCES legalflow.users(id) ON DELETE CASCADE,
 blocked_id text NOT NULL REFERENCES legalflow.users(id) ON DELETE CASCADE,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(blocker_id,blocked_id),
 CHECK(blocker_id <> blocked_id)
);
CREATE INDEX content_user_blocks_reverse ON legalflow.content_user_blocks(blocked_id,blocker_id);
ALTER TABLE legalflow.messages ADD COLUMN moderated_at timestamptz;
ALTER TABLE legalflow.task_messages ADD COLUMN moderated_at timestamptz;
CREATE TABLE legalflow.content_reports (
 id uuid PRIMARY KEY,
 reporter_id text NOT NULL REFERENCES legalflow.users(id),
 reported_user_id text NOT NULL REFERENCES legalflow.users(id),
 kind text NOT NULL CHECK(kind IN ('user','message','property_message')),
 content_id text NOT NULL,
 context_id text,
 reason text NOT NULL CHECK(reason IN ('harassment','hate','threat','sexual','spam','privacy','other')),
 details text NOT NULL DEFAULT '',
 evidence jsonb NOT NULL DEFAULT '{}',
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','in_review','resolved','dismissed')),
 action text CHECK(action IN ('none','hide_message')),
 reviewer_id text REFERENCES legalflow.users(id),
 review_note text,
 reviewed_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 CHECK(reporter_id <> reported_user_id)
);
CREATE INDEX content_reports_queue ON legalflow.content_reports(status,created_at DESC);
CREATE UNIQUE INDEX content_reports_open_unique ON legalflow.content_reports(reporter_id,kind,content_id) WHERE status IN ('pending','in_review');
CREATE TABLE legalflow.content_report_events (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 report_id uuid NOT NULL REFERENCES legalflow.content_reports(id),
 actor_id text NOT NULL REFERENCES legalflow.users(id),
 status text NOT NULL,
 action text,
 note text,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE FUNCTION legalflow.content_pair_blocked(a text,b text) RETURNS boolean
 LANGUAGE sql STABLE AS $$
 SELECT EXISTS(SELECT 1 FROM legalflow.content_user_blocks WHERE (blocker_id=a AND blocked_id=b) OR (blocker_id=b AND blocked_id=a))
 $$;
CREATE FUNCTION legalflow.content_message_visible(viewer text,author text,hidden timestamptz) RETURNS boolean
 LANGUAGE sql STABLE AS $$
 SELECT hidden IS NULL AND NOT legalflow.content_pair_blocked(viewer,author)
 $$;
