-- Additive Task Board schema. Run using the existing migration runner.
ALTER TABLE legalflow.users DROP CONSTRAINT users_role_check;
ALTER TABLE legalflow.users ADD CONSTRAINT users_role_check CHECK(role IN ('owner','manager','staff','customer','crew'));
CREATE TABLE legalflow.crew_profiles(user_id text PRIMARY KEY REFERENCES legalflow.users(id), manager_id text NOT NULL REFERENCES legalflow.users(id), data jsonb NOT NULL DEFAULT '{}', updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE legalflow.crew_groups(id text PRIMARY KEY,name text NOT NULL,manager_id text NOT NULL REFERENCES legalflow.users(id),members jsonb NOT NULL DEFAULT '[]',lead_id text REFERENCES legalflow.users(id));
CREATE TABLE legalflow.task_assignments(id text PRIMARY KEY,case_id text NOT NULL REFERENCES legalflow.cases(id) ON DELETE CASCADE,data jsonb NOT NULL,version integer NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX task_case ON legalflow.task_assignments(case_id);
CREATE INDEX task_date ON legalflow.task_assignments((data->>'date'));
CREATE TABLE legalflow.task_crew(assignment_id text NOT NULL REFERENCES legalflow.task_assignments(id) ON DELETE CASCADE,user_id text NOT NULL REFERENCES legalflow.users(id),PRIMARY KEY(assignment_id,user_id));
CREATE INDEX task_crew_user ON legalflow.task_crew(user_id);
CREATE TABLE legalflow.task_time(id text PRIMARY KEY,user_id text NOT NULL REFERENCES legalflow.users(id),assignment_id text REFERENCES legalflow.task_assignments(id),started_at timestamptz NOT NULL DEFAULT now(),ended_at timestamptz,break_started_at timestamptz,breaks jsonb NOT NULL DEFAULT '[]',status text NOT NULL DEFAULT 'Running' CHECK(status IN ('Running','Pending','Approved')),reviewed_by text REFERENCES legalflow.users(id),reviewed_at timestamptz, CHECK(ended_at IS NULL OR ended_at>=started_at));
CREATE UNIQUE INDEX task_one_day ON legalflow.task_time(user_id) WHERE assignment_id IS NULL AND ended_at IS NULL;
CREATE UNIQUE INDEX task_one_case ON legalflow.task_time(user_id) WHERE assignment_id IS NOT NULL AND ended_at IS NULL;
CREATE TABLE legalflow.task_updates(id text PRIMARY KEY,assignment_id text NOT NULL REFERENCES legalflow.task_assignments(id) ON DELETE CASCADE,user_id text NOT NULL REFERENCES legalflow.users(id),text text NOT NULL,at timestamptz NOT NULL DEFAULT now());
CREATE TABLE legalflow.task_files(id text PRIMARY KEY,assignment_id text REFERENCES legalflow.task_assignments(id),profile_id text REFERENCES legalflow.users(id),document_id text UNIQUE REFERENCES legalflow.documents(id) ON DELETE SET NULL,name text NOT NULL,mime text NOT NULL,bytes bigint NOT NULL,dropbox_path text NOT NULL UNIQUE,upload_hash text NOT NULL,uploaded_by text NOT NULL REFERENCES legalflow.users(id),state text NOT NULL DEFAULT 'uploading',at timestamptz NOT NULL DEFAULT now(),CHECK((assignment_id IS NULL)<>(profile_id IS NULL)));
CREATE TABLE legalflow.task_incidents(id text PRIMARY KEY,crew_id text NOT NULL REFERENCES legalflow.users(id),created_by text NOT NULL REFERENCES legalflow.users(id),text text NOT NULL,at timestamptz NOT NULL DEFAULT now());
CREATE TABLE legalflow.task_audit(id text PRIMARY KEY,user_id text NOT NULL REFERENCES legalflow.users(id),record_id text NOT NULL,action text NOT NULL,before_data jsonb,after_data jsonb,at timestamptz NOT NULL DEFAULT now());
-- Synchronise dates without modifying the existing case controller.
CREATE FUNCTION legalflow.sync_case_tasks() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF NEW.data->>'serviceDate' ~ '^\d{4}-\d{2}-\d{2}$' THEN
  INSERT INTO legalflow.task_assignments(id,case_id,data) VALUES('case-service-'||NEW.id,NEW.id,jsonb_build_object('title',COALESCE(NEW.data->>'type','Case service'),'date',NEW.data->>'serviceDate','time',COALESCE(NEW.data->>'serviceTime','09:00'),'status','Scheduled','followCase',true,'minutes',60,'instructions','','checklist','[{"text":"Confirm arrival with office","done":false},{"text":"Upload service evidence","done":false},{"text":"Submit completion notes","done":false}]'::jsonb)) ON CONFLICT(id) DO NOTHING;
 END IF;
 IF TG_OP='UPDATE' AND (NEW.data->>'serviceDate',NEW.data->>'serviceTime') IS DISTINCT FROM (OLD.data->>'serviceDate',OLD.data->>'serviceTime') THEN
  UPDATE legalflow.task_assignments SET data=data||jsonb_build_object('date',NEW.data->>'serviceDate','time',COALESCE(NEW.data->>'serviceTime','09:00')),version=version+1,updated_at=now() WHERE case_id=NEW.id AND data->>'followCase'='true';
  INSERT INTO legalflow.notifications(id,user_id,kind,text,link)
  SELECT md5(random()::text||clock_timestamp()::text||tc.user_id),tc.user_id,'task_assignment','Case service date changed. Check your Task Board.','/task-board'
  FROM legalflow.task_crew tc JOIN legalflow.task_assignments a ON a.id=tc.assignment_id WHERE a.case_id=NEW.id AND a.data->>'followCase'='true';
 END IF; RETURN NEW; END $$;
CREATE TRIGGER task_case_sync AFTER INSERT OR UPDATE OF data ON legalflow.cases FOR EACH ROW EXECUTE FUNCTION legalflow.sync_case_tasks();
INSERT INTO legalflow.task_assignments(id,case_id,data) SELECT 'case-service-'||id,id,jsonb_build_object('title',COALESCE(data->>'type','Case service'),'date',data->>'serviceDate','time',COALESCE(data->>'serviceTime','09:00'),'status','Scheduled','followCase',true,'minutes',60,'instructions','','checklist','[{"text":"Confirm arrival with office","done":false},{"text":"Upload service evidence","done":false},{"text":"Submit completion notes","done":false}]'::jsonb) FROM legalflow.cases WHERE data->>'serviceDate' ~ '^\d{4}-\d{2}-\d{2}$';

CREATE UNIQUE INDEX task_file_assignment_hash ON legalflow.task_files(assignment_id,upload_hash) WHERE assignment_id IS NOT NULL AND state<>'deleted';
CREATE UNIQUE INDEX task_file_profile_hash ON legalflow.task_files(profile_id,upload_hash) WHERE profile_id IS NOT NULL AND state<>'deleted';
CREATE FUNCTION legalflow.task_document_removed() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 UPDATE legalflow.task_files SET state='deleted' WHERE id=OLD.id;
 RETURN NEW; END $$;
CREATE TRIGGER task_document_removed AFTER UPDATE OF state ON legalflow.documents FOR EACH ROW WHEN(NEW.state='deleting') EXECUTE FUNCTION legalflow.task_document_removed();
