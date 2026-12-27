-- Workspaces are reusable folders; case/client associations belong to an
-- individual signing envelope. Keep the legacy workspace columns for historical
-- reference only. The application no longer reads or sets them.
ALTER TABLE legalflow.studio_envelopes
  ADD COLUMN case_id text REFERENCES legalflow.cases(id) ON DELETE SET NULL,
  ADD COLUMN client_id text REFERENCES legalflow.clients(id) ON DELETE SET NULL;
CREATE INDEX studio_envelopes_case ON legalflow.studio_envelopes(case_id) WHERE case_id IS NOT NULL;

-- Preserve the actual archived case if a completed document is already filed.
-- Otherwise carry forward the case/client that applied at workspace level.
UPDATE legalflow.studio_envelopes e
 SET case_id=COALESCE((SELECT d.case_id FROM legalflow.documents d WHERE d.studio_envelope_id=e.id),w.case_id),
     client_id=w.client_id
 FROM legalflow.studio_workspaces w WHERE w.id=e.workspace_id;
UPDATE legalflow.studio_envelopes e SET client_id=c.client_id
 FROM legalflow.cases c WHERE c.id=e.case_id;

-- Ensure the managed folder exists for each linked agreement, reusing an
-- existing case-specific folder. Never remove old files or empty folders.
UPDATE legalflow.file_collections f SET studio_agreements=true
 WHERE f.id IN (
 SELECT DISTINCT ON (c.case_id) c.id FROM legalflow.file_collections c
 WHERE c.case_id IS NOT NULL AND c.section='docs' AND lower(trim(c.name))='agreements'
 AND EXISTS(SELECT 1 FROM legalflow.studio_envelopes e WHERE e.case_id=c.case_id)
 AND NOT EXISTS(SELECT 1 FROM legalflow.file_collections m WHERE m.case_id=c.case_id AND m.studio_agreements)
 ORDER BY c.case_id,c.position,c.id
);
INSERT INTO legalflow.file_collections(id,name,section,case_id,position,studio_agreements)
 SELECT 'studio-agreements-'||md5(e.case_id),'Agreements','docs',e.case_id,6,true
 FROM (SELECT DISTINCT case_id FROM legalflow.studio_envelopes WHERE case_id IS NOT NULL) e
 WHERE NOT EXISTS(SELECT 1 FROM legalflow.file_collections f WHERE f.case_id=e.case_id AND f.studio_agreements)
 ON CONFLICT DO NOTHING;

-- Reconcile any missing completed archive references. Existing document IDs,
-- original PDF bytes, audit data and signed-at timestamps are not modified.
INSERT INTO legalflow.documents(id,case_id,name,mime,bytes,kind,dropbox_path,uploaded_by,state,
 collection_id,approval,upload_hash,created_at,updated_at,studio_envelope_id)
 SELECT 'studio-agreement-'||e.id,e.case_id,left(regexp_replace(regexp_replace(replace(e.title,chr(92),'_'),'[[:cntrl:]/]','_','g'),'[.]pdf$','','i'),210)||' - signed.pdf',
 'application/pdf',octet_length(e.working_pdf),'pdf','studio://'||e.id,e.created_by,'ready',
 f.id,'approved',e.completed_hash,e.completed_at,e.completed_at,e.id
 FROM legalflow.studio_envelopes e
 JOIN legalflow.file_collections f ON f.case_id=e.case_id AND f.studio_agreements
 WHERE e.status='completed' AND e.completed_at IS NOT NULL AND e.completed_hash IS NOT NULL
 ON CONFLICT DO NOTHING;
