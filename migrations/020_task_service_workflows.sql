ALTER TABLE legalflow.task_assignments ALTER COLUMN case_id DROP NOT NULL;
ALTER TABLE legalflow.task_assignments ADD COLUMN standalone_manager_id text REFERENCES legalflow.users(id);
ALTER TABLE legalflow.task_assignments ADD COLUMN standalone_client_id text REFERENCES legalflow.clients(id);
ALTER TABLE legalflow.task_assignments ADD CONSTRAINT task_assignment_origin CHECK (
  (case_id IS NOT NULL AND standalone_manager_id IS NULL AND standalone_client_id IS NULL)
  OR (case_id IS NULL AND standalone_manager_id IS NOT NULL AND standalone_client_id IS NOT NULL)
);
ALTER TABLE legalflow.task_files ADD COLUMN work_item_id uuid;
ALTER TABLE legalflow.task_files ADD COLUMN photo_phase text;
ALTER TABLE legalflow.task_files ADD CONSTRAINT task_file_photo_phase CHECK (
  (work_item_id IS NULL AND photo_phase IS NULL)
  OR (assignment_id IS NOT NULL AND work_item_id IS NOT NULL AND photo_phase IS NOT NULL AND photo_phase IN ('before','after'))
);
CREATE TABLE legalflow.service_invoices (
  id text PRIMARY KEY,
  number bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  client_id text NOT NULL REFERENCES legalflow.clients(id),
  case_id text REFERENCES legalflow.cases(id),
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE legalflow.service_invoice_assignments (
  assignment_id text PRIMARY KEY REFERENCES legalflow.task_assignments(id),
  invoice_id text NOT NULL REFERENCES legalflow.service_invoices(id)
);
CREATE INDEX service_invoice_case ON legalflow.service_invoices(case_id);
