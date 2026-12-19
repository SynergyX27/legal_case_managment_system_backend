ALTER TABLE legalflow.task_files ADD COLUMN service_phase text
  CHECK (service_phase IS NULL OR (assignment_id IS NOT NULL AND work_item_id IS NULL AND photo_phase IS NULL AND service_phase IN ('before','after')));
CREATE INDEX task_files_service_phase ON legalflow.task_files(assignment_id,service_phase) WHERE state='ready';
