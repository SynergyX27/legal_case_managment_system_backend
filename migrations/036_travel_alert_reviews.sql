ALTER TABLE legalflow.travel_alerts
 ADD COLUMN reviewed_at timestamptz,
 ADD COLUMN reviewed_by text REFERENCES legalflow.users(id),
 ADD COLUMN review_reason text,
 ADD COLUMN deducted_points integer;
CREATE INDEX travel_alerts_assignment_review ON legalflow.travel_alerts(assignment_id,created_at DESC);
