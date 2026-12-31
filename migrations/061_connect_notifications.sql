-- Mirror selected existing operational notifications into private, read-only
-- Status Notification threads. Do not mirror messages, incident reports or notes.
ALTER TABLE legalflow.connect_messages ADD COLUMN source_notification_id text UNIQUE;
CREATE FUNCTION legalflow.connect_mirror_status_notice() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE target uuid;
BEGIN
 IF NOT (NEW.kind IN ('task_assignment','task_review','crew-standing','availability_decision','travel','travel_review','travel_restriction')
   OR NEW.kind ~ '^(attendance|onboarding|training|withdrawal|ppi|kpi)[_-](approved|rejected|updated|submitted|completed|adjustment|adjusted|review|decision|paid|failed|certified)$')
 OR length(trim(COALESCE(NEW.text,'')))=0
 OR NOT EXISTS(SELECT 1 FROM legalflow.users WHERE id=NEW.user_id AND role='crew' AND status='Active' AND deleted_at IS NULL)
 THEN RETURN NEW; END IF;
 INSERT INTO legalflow.connect_threads(kind,thread_key,subject_id)
 VALUES('status','status:'||NEW.user_id,NEW.user_id)
 ON CONFLICT(thread_key) DO UPDATE SET thread_key=EXCLUDED.thread_key RETURNING id INTO target;
 INSERT INTO legalflow.connect_messages(thread_id,actor_id,client_id,body,author_role,sent_at,source_notification_id)
 VALUES(target,NULL,gen_random_uuid(),left(trim(NEW.text),4000),'system',NEW.at,NEW.id)
 ON CONFLICT(source_notification_id) DO NOTHING;
 RETURN NEW;
END $$;
CREATE TRIGGER connect_mirror_status_notice AFTER INSERT ON legalflow.notifications
 FOR EACH ROW EXECUTE FUNCTION legalflow.connect_mirror_status_notice();
