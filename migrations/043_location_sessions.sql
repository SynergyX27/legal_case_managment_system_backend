CREATE TABLE legalflow.shift_location_sessions (
 id uuid PRIMARY KEY,
 shift_id text NOT NULL REFERENCES legalflow.task_time(id) ON DELETE CASCADE,
 member text NOT NULL REFERENCES legalflow.users(id) ON DELETE CASCADE,
 started_at timestamptz NOT NULL DEFAULT now(),
 ended_at timestamptz
);
CREATE UNIQUE INDEX shift_location_session_open ON legalflow.shift_location_sessions(member) WHERE ended_at IS NULL;
CREATE INDEX shift_location_session_shift ON legalflow.shift_location_sessions(shift_id,started_at);
