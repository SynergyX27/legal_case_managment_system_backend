-- One Connect site thread per assignment, including a single crew member.
-- Preserve existing site keys and private task_messages rows.
CREATE OR REPLACE FUNCTION legalflow.connect_create_site_thread() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM legalflow.task_assignments a WHERE a.id=NEW.assignment_id
           AND COALESCE(a.data->>'status','') NOT IN ('Completed','Cancelled')) THEN
   INSERT INTO legalflow.connect_threads(kind,thread_key,assignment_id)
   VALUES('site','site:'||NEW.assignment_id,NEW.assignment_id)
   ON CONFLICT(thread_key) DO NOTHING;
 END IF;
 RETURN NEW;
END $$;
INSERT INTO legalflow.connect_threads(kind,thread_key,assignment_id)
SELECT 'site','site:'||a.id,a.id FROM legalflow.task_assignments a
WHERE COALESCE(a.data->>'status','') NOT IN ('Completed','Cancelled')
AND EXISTS(SELECT 1 FROM legalflow.task_crew tc WHERE tc.assignment_id=a.id)
ON CONFLICT(thread_key) DO NOTHING;

-- Old shared (member_id IS NULL) assignment messages are distinct from private messages.
-- Keep original rows and preserve their provenance, author, moderation and attachments.
-- Do not infer closed crew membership for old completed assignments without a snapshot.
INSERT INTO legalflow.connect_threads(kind,thread_key,assignment_id,closed_at)
SELECT 'site','site:'||a.id,a.id,CASE WHEN a.data->>'status' IN ('Completed','Cancelled') THEN now() END
FROM legalflow.task_assignments a WHERE EXISTS(SELECT 1 FROM legalflow.task_messages m WHERE m.assignment_id=a.id AND m.member_id IS NULL)
ON CONFLICT(thread_key) DO NOTHING;
ALTER TABLE legalflow.connect_messages ADD COLUMN source_task_message_id bigint UNIQUE;
INSERT INTO legalflow.connect_messages(thread_id,actor_id,client_id,body,author_role,sent_at,hidden_at,source_task_message_id)
SELECT t.id,m.user_id,gen_random_uuid(),m.body,
 CASE WHEN u.role IN ('owner','manager','staff','crew','customer') THEN u.role ELSE 'system' END,
 m.sent_at,m.moderated_at,m.id
FROM legalflow.task_messages m
JOIN legalflow.connect_threads t ON t.thread_key='site:'||m.assignment_id
JOIN legalflow.users u ON u.id=m.user_id
WHERE m.member_id IS NULL AND length(trim(m.body))>0
ORDER BY m.id
ON CONFLICT(source_task_message_id) DO NOTHING;
INSERT INTO legalflow.connect_message_attachments(message_id,name,mime,bytes,sha256,dropbox_path)
SELECT m.id,f.name,f.mime,f.bytes,f.sha256,f.dropbox_path
FROM legalflow.connect_messages m JOIN legalflow.task_message_attachments f ON f.message_id=m.source_task_message_id
ON CONFLICT(message_id) DO NOTHING;
CREATE INDEX connect_message_time_history ON legalflow.connect_messages(thread_id,sent_at DESC,id DESC);
