CREATE TABLE legalflow.travel_incident_reports (
 id uuid PRIMARY KEY,
 eta_id uuid NOT NULL REFERENCES legalflow.travel_etas(id) ON DELETE CASCADE,
 member text NOT NULL REFERENCES legalflow.users(id),
 reason text NOT NULL,
 submitted_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX travel_incident_reports_eta ON legalflow.travel_incident_reports(eta_id,submitted_at DESC);
INSERT INTO legalflow.travel_incident_reports(id,eta_id,member,reason,submitted_at)
 SELECT gen_random_uuid(),id,member,incident,coalesce(incident_at,sent_at)
 FROM legalflow.travel_etas WHERE incident IS NOT NULL;
