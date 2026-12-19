-- Stable collections for property duty evidence.
INSERT INTO legalflow.file_collections(id,name,section,position) VALUES
 ('set-1','SET-1','visuals',10),('set-2','SET-2','visuals',11),
 ('tra','TRA','visuals',12),('val','VAL','visuals',13),('loc','LOC','visuals',14)
ON CONFLICT(id) DO NOTHING;

-- Only classify files explicitly referenced by a service duty.
-- Preserve existing approvals and avoid changing manually classified documents.
WITH duties AS (
 SELECT a.case_id, f.id, lower(d.key) AS collection_id
 FROM legalflow.task_assignments a
 CROSS JOIN LATERAL jsonb_each(coalesce(a.data->'duties','{}'::jsonb)) d
 CROSS JOIN LATERAL jsonb_array_elements_text(coalesce(d.value->'files','[]'::jsonb)) f(id)
 WHERE a.case_id IS NOT NULL AND d.key IN ('SET-1','SET-2','TRA','VAL','LOC')
), evidence AS (
 SELECT DISTINCT ON (f.id) f.*, d.case_id, d.collection_id
 FROM duties d JOIN legalflow.task_files f ON f.id=d.id
 WHERE f.state='ready' ORDER BY f.id,d.collection_id
)
INSERT INTO legalflow.documents(id,case_id,name,mime,bytes,kind,dropbox_path,uploaded_by,state,approval,collection_id)
SELECT id,case_id,name,mime,bytes,'image',dropbox_path,uploaded_by,'ready','pending',collection_id
FROM evidence WHERE document_id IS NULL
ON CONFLICT DO NOTHING;

WITH duties AS (
 SELECT f.id,lower(d.key) AS collection_id
 FROM legalflow.task_assignments a
 CROSS JOIN LATERAL jsonb_each(coalesce(a.data->'duties','{}'::jsonb)) d
 CROSS JOIN LATERAL jsonb_array_elements_text(coalesce(d.value->'files','[]'::jsonb)) f(id)
 WHERE a.case_id IS NOT NULL AND d.key IN ('SET-1','SET-2','TRA','VAL','LOC')
)
UPDATE legalflow.documents doc SET collection_id=d.collection_id,updated_at=now()
FROM duties d JOIN legalflow.task_files f ON f.id=d.id
WHERE doc.id=coalesce(f.document_id,f.id) AND doc.collection_id IS NULL;

UPDATE legalflow.task_files f SET document_id=doc.id
FROM legalflow.documents doc WHERE f.id=doc.id AND f.document_id IS NULL AND f.state='ready';
