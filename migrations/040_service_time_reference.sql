ALTER TABLE legalflow.task_time DROP CONSTRAINT IF EXISTS task_time_status_check;
ALTER TABLE legalflow.task_time ADD CONSTRAINT task_time_status_check
 CHECK (status IN ('Running','Draft','Pending','Approved','Recorded'));
UPDATE legalflow.task_time SET status='Recorded'
 WHERE assignment_id IS NOT NULL AND ended_at IS NOT NULL AND status IN ('Draft','Pending');
