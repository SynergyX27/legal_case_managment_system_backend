ALTER TABLE legalflow.task_updates
  ADD COLUMN kind text NOT NULL DEFAULT 'crew update'
  CHECK (kind IN ('crew update', 'office note', 'progress update', 'completion note'));
