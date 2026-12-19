-- Keep legacy crew links for historical access while allowing unassigned profiles.
ALTER TABLE legalflow.crew_profiles ALTER COLUMN manager_id DROP NOT NULL;
-- Existing services inherit their case/standalone manager until explicitly changed.
