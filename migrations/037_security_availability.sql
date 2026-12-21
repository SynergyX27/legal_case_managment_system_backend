ALTER TABLE legalflow.crew_availability ADD COLUMN gps_lat double precision, ADD COLUMN gps_lng double precision, ADD COLUMN gps_at timestamptz;
CREATE TABLE legalflow.availability_requests (
 id uuid PRIMARY KEY, member text NOT NULL REFERENCES legalflow.users(id),
 day date NOT NULL, start_time time, end_time time, off boolean NOT NULL, timezone text NOT NULL,
 lat double precision NOT NULL, lng double precision NOT NULL, reason text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), status text NOT NULL DEFAULT 'Pending',
 decided_by text REFERENCES legalflow.users(id), decided_at timestamptz, decision_reason text
);
CREATE UNIQUE INDEX availability_request_pending ON legalflow.availability_requests(member,day) WHERE status='Pending';
CREATE TABLE legalflow.security_visits (
 id uuid PRIMARY KEY, member text NOT NULL REFERENCES legalflow.users(id),
 assignment_id text NOT NULL REFERENCES legalflow.task_assignments(id), entered_at timestamptz NOT NULL,
 exited_at timestamptz, lat double precision, lng double precision, unexpected boolean NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX security_visit_open ON legalflow.security_visits(member,assignment_id) WHERE exited_at IS NULL;
CREATE TABLE legalflow.gps_gap_reports (
 id uuid PRIMARY KEY, member text NOT NULL REFERENCES legalflow.users(id),
 gap_start timestamptz NOT NULL, gap_end timestamptz NOT NULL, reason text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), reviewed_by text REFERENCES legalflow.users(id),
 reviewed_at timestamptz, decision_reason text
);
CREATE TABLE legalflow.security_visit_candidates (
 member text NOT NULL REFERENCES legalflow.users(id), assignment_id text NOT NULL REFERENCES legalflow.task_assignments(id),
 inside_since timestamptz NOT NULL, last_at timestamptz NOT NULL, PRIMARY KEY(member,assignment_id)
);
ALTER TABLE legalflow.gps_gap_reports ALTER COLUMN reason DROP NOT NULL;
ALTER TABLE legalflow.gps_gap_reports ADD COLUMN reported_at timestamptz;
CREATE UNIQUE INDEX gps_gap_start ON legalflow.gps_gap_reports(member,gap_start);
