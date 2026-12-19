ALTER TABLE legalflow.file_collections ADD COLUMN case_id text REFERENCES legalflow.cases(id) ON DELETE CASCADE;
CREATE INDEX file_collections_case ON legalflow.file_collections(case_id);
