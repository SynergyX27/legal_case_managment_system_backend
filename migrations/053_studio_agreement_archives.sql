-- A case agreement is a read-only reference to the original completed Studio PDF,
-- not a separate Dropbox upload. All existing signature records remain unchanged.
ALTER TABLE legalflow.file_collections ADD COLUMN studio_agreements boolean NOT NULL DEFAULT false;
ALTER TABLE legalflow.documents ADD COLUMN studio_envelope_id text UNIQUE REFERENCES legalflow.studio_envelopes(id) ON DELETE RESTRICT;
ALTER TABLE legalflow.documents ADD CONSTRAINT studio_document_ready CHECK(
 studio_envelope_id IS NULL OR (case_id IS NOT NULL AND state='ready' AND approval='approved' AND kind='pdf')
);
CREATE UNIQUE INDEX studio_agreement_folder_case ON legalflow.file_collections(case_id) WHERE studio_agreements;
CREATE INDEX studio_signers_completed_profile ON legalflow.studio_signers(user_id,envelope_id) WHERE signed_at IS NOT NULL;

-- Adopt an existing case-specific Agreements folder if present, rather than create a duplicate.
UPDATE legalflow.file_collections f SET studio_agreements=true
 WHERE f.id IN (
 SELECT DISTINCT ON (c.case_id) c.id FROM legalflow.file_collections c
 WHERE c.case_id IS NOT NULL AND c.section='docs' AND lower(trim(c.name))='agreements'
 AND EXISTS(SELECT 1 FROM legalflow.studio_workspaces w WHERE w.case_id=c.case_id)
 ORDER BY c.case_id,c.position,c.id
);
INSERT INTO legalflow.file_collections(id,name,section,case_id,position,studio_agreements)
 SELECT 'studio-agreements-'||md5(w.case_id),'Agreements','docs',w.case_id,6,true
 FROM (SELECT DISTINCT case_id FROM legalflow.studio_workspaces WHERE case_id IS NOT NULL) w
 WHERE NOT EXISTS(SELECT 1 FROM legalflow.file_collections f WHERE f.case_id=w.case_id AND f.studio_agreements)
 ON CONFLICT DO NOTHING;

-- Backfill only fully completed, case-linked envelopes; never publish a partial agreement.
INSERT INTO legalflow.documents(id,case_id,name,mime,bytes,kind,dropbox_path,uploaded_by,state,
 collection_id,approval,upload_hash,created_at,updated_at,studio_envelope_id)
 SELECT 'studio-agreement-'||e.id,w.case_id,left(regexp_replace(regexp_replace(replace(e.title,chr(92),'_'),'[[:cntrl:]/]','_','g'),'[.]pdf$','','i'),210)||' - signed.pdf',
 'application/pdf',octet_length(e.working_pdf),'pdf','studio://'||e.id,e.created_by,'ready',
 f.id,'approved',e.completed_hash,e.completed_at,e.completed_at,e.id
 FROM legalflow.studio_envelopes e JOIN legalflow.studio_workspaces w ON w.id=e.workspace_id
 JOIN legalflow.file_collections f ON f.case_id=w.case_id AND f.studio_agreements
 WHERE e.status='completed' AND e.completed_at IS NOT NULL AND e.completed_hash IS NOT NULL
 ON CONFLICT DO NOTHING;
