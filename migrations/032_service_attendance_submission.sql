-- Stopped service timers await an explicit crew submission.
-- Existing pending and approved records retain their review state.
ALTER TABLE legalflow.task_time DROP CONSTRAINT IF EXISTS task_time_status_check;
ALTER TABLE legalflow.task_time ADD CONSTRAINT task_time_status_check
  CHECK (status IN ('Running','Draft','Pending','Approved'));
ALTER TABLE legalflow.task_time ADD COLUMN IF NOT EXISTS submitted_at timestamptz;
UPDATE legalflow.task_time SET submitted_at=ended_at
 WHERE assignment_id IS NOT NULL AND status IN ('Pending','Approved') AND submitted_at IS NULL;
CREATE INDEX IF NOT EXISTS task_time_attendance_queue ON legalflow.task_time(status, started_at DESC)
 WHERE assignment_id IS NOT NULL;
