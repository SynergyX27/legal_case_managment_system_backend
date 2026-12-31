ALTER TABLE legalflow.onboarding_enrollments
 ADD COLUMN submission_status text NOT NULL DEFAULT 'Draft' CHECK(submission_status IN ('Draft','Submitted','Changes requested','Approved')),
 ADD COLUMN submission_note text NOT NULL DEFAULT '',
 ADD COLUMN submitted_at timestamptz,
 ADD COLUMN submission_revision integer NOT NULL DEFAULT 0;

-- Preserve completed enrollments. Existing fully submitted/approved packets remain actionable.
UPDATE legalflow.onboarding_enrollments e SET submission_status='Approved' WHERE completed_at IS NOT NULL;
UPDATE legalflow.onboarding_enrollments e SET submission_status='Submitted',submitted_at=now(),submission_revision=1
 WHERE e.completed_at IS NULL
 AND NOT EXISTS(SELECT 1 FROM legalflow.onboarding_items i WHERE i.member=e.member AND i.required AND i.status NOT IN ('Submitted','Approved'))
 AND EXISTS(SELECT 1 FROM legalflow.onboarding_items i WHERE i.member=e.member AND i.required);
-- Partial legacy submissions are saved drafts, never silently treated as final submissions.
UPDATE legalflow.onboarding_items i SET status='Pending'
 FROM legalflow.onboarding_enrollments e WHERE i.member=e.member AND e.submission_status='Draft' AND i.status='Submitted';
UPDATE legalflow.onboarding_enrollments e SET submission_status='Changes requested',
 submission_note=COALESCE((SELECT string_agg(i.code||': '||i.note,'; ' ORDER BY i.position) FROM legalflow.onboarding_items i WHERE i.member=e.member AND i.status='Changes requested'), '')
 WHERE e.submission_status='Draft' AND EXISTS(SELECT 1 FROM legalflow.onboarding_items i WHERE i.member=e.member AND i.status='Changes requested');
