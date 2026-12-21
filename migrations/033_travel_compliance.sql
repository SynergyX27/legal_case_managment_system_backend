CREATE TABLE legalflow.travel_policies (
 member text PRIMARY KEY REFERENCES legalflow.users(id) ON DELETE CASCADE,
 mode text NOT NULL DEFAULT 'warning' CHECK(mode IN ('off','warning','enforce')),
 grace_minutes integer NOT NULL DEFAULT 5 CHECK(grace_minutes BETWEEN 0 AND 60),
 missing_points integer NOT NULL DEFAULT 3 CHECK(missing_points BETWEEN 1 AND 5),
 late_max integer NOT NULL DEFAULT 5 CHECK(late_max BETWEEN 2 AND 5),
 require_incident boolean NOT NULL DEFAULT false,
 updated_by text REFERENCES legalflow.users(id),
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE legalflow.travel_etas (
 id uuid PRIMARY KEY, member text NOT NULL REFERENCES legalflow.users(id),
 assignment_id text NOT NULL REFERENCES legalflow.task_assignments(id) ON DELETE CASCADE,
 sent_at timestamptz NOT NULL DEFAULT now(), expected_at timestamptz NOT NULL,
 arrived_at timestamptz, planned_seconds integer NOT NULL,
 origin_lat double precision NOT NULL, origin_lng double precision NOT NULL,
 result jsonb, incident text, incident_at timestamptz,
 reviewed_by text REFERENCES legalflow.users(id), review_reason text, reviewed_at timestamptz
);
CREATE INDEX travel_etas_member ON legalflow.travel_etas(member,assignment_id,sent_at DESC);
CREATE TABLE legalflow.shift_positions (
 shift_id text NOT NULL REFERENCES legalflow.task_time(id) ON DELETE CASCADE,
 at timestamptz NOT NULL, lat double precision NOT NULL, lng double precision NOT NULL,
 accuracy double precision, PRIMARY KEY(shift_id,at)
);
CREATE TABLE legalflow.travel_alerts (
 id uuid PRIMARY KEY, member text NOT NULL REFERENCES legalflow.users(id),
 assignment_id text REFERENCES legalflow.task_assignments(id) ON DELETE SET NULL,
 shift_id text REFERENCES legalflow.task_time(id), kind text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(shift_id,assignment_id,kind)
);
ALTER TABLE legalflow.travel_policies ADD COLUMN restriction_hours integer NOT NULL DEFAULT 72 CHECK(restriction_hours BETWEEN 1 AND 720);
ALTER TABLE legalflow.travel_etas ADD COLUMN restriction_event uuid REFERENCES legalflow.crew_standing_events(id);
