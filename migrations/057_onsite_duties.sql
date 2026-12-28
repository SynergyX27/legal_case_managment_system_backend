-- Assignment-level evidence stays in task_files (independent of case documents).
ALTER TABLE legalflow.task_files ADD COLUMN IF NOT EXISTS onsite_duty_kind text;
ALTER TABLE legalflow.task_files ADD CONSTRAINT task_files_onsite_duty_kind_check CHECK (
  onsite_duty_kind IS NULL OR (
    assignment_id IS NOT NULL AND profile_id IS NULL
    AND work_item_id IS NULL AND photo_phase IS NULL AND service_phase IS NULL
    AND onsite_duty_kind IN ('site-group-photo','community-photo','communication-group-photo','paperwork-copy')
  )
);
-- Activate all open assignments. Never change historic completed/cancelled work.
UPDATE legalflow.task_assignments a
SET data = jsonb_set(a.data,'{onsiteDuties}',(
  SELECT jsonb_object_agg(kind,jsonb_build_object(
    'member',CASE WHEN EXISTS(SELECT 1 FROM legalflow.task_crew tc WHERE tc.assignment_id=a.id AND tc.user_id=a.data->>'leadId') THEN a.data->>'leadId' ELSE NULL END,
    'auto',true,'files','[]'::jsonb))
  FROM unnest(ARRAY['site-group-photo','community-photo','communication-group-photo','contact-management','contact-maintenance','speak-deputies','paperwork-copy']) AS kind
)), version=version+1, updated_at=now()
WHERE coalesce(a.data->>'status','Scheduled') NOT IN ('Completed','Cancelled') AND NOT (a.data ? 'onsiteDuties');

-- The existing case-date trigger also creates assignments without calling the API.
-- Give these newly created, not-yet-staffed services the same required duties.
CREATE OR REPLACE FUNCTION legalflow.initialize_onsite_duties() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF coalesce(NEW.data->>'status','Scheduled') NOT IN ('Completed','Cancelled')
    AND NOT (NEW.data ? 'onsiteDuties') THEN
   NEW.data := jsonb_set(NEW.data,'{onsiteDuties}',(
     SELECT jsonb_object_agg(kind,jsonb_build_object('member',NULL::text,'auto',true,'files','[]'::jsonb))
     FROM unnest(ARRAY['site-group-photo','community-photo','communication-group-photo','contact-management','contact-maintenance','speak-deputies','paperwork-copy']) AS kind
   ));
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER task_onsite_duties_initialization BEFORE INSERT ON legalflow.task_assignments
FOR EACH ROW EXECUTE FUNCTION legalflow.initialize_onsite_duties();
