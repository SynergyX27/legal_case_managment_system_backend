ALTER TABLE legalflow.gps_gap_reports
 ADD COLUMN completed_by text REFERENCES legalflow.users(id),
 ADD COLUMN completed_at timestamptz,
 ADD COLUMN completion_reason text;
CREATE INDEX gps_gap_review_queue ON legalflow.gps_gap_reports(completed_at,gap_start DESC);
