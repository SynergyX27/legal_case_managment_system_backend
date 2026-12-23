CREATE TABLE legalflow.crew_creation_defaults (
 id boolean PRIMARY KEY DEFAULT true CHECK(id),
 pay jsonb NOT NULL DEFAULT '{"hourly":0,"mileage":0,"paidDrive":false,"paidBreak":false,"mpg":null,"gallon":null,"rank":"C1"}'::jsonb,
 updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO legalflow.crew_creation_defaults(id) VALUES(true);
