ALTER TABLE legalflow.crew_availability
 ADD COLUMN timezone text NOT NULL DEFAULT 'UTC',
 ADD COLUMN confirmed_at timestamptz,
 ADD COLUMN reminder_at timestamptz,
 ADD COLUMN reminded_at timestamptz;
