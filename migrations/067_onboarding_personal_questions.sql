ALTER TABLE legalflow.onboarding_enrollments ADD COLUMN question_revision integer NOT NULL DEFAULT 0;
CREATE TABLE legalflow.onboarding_question_changes (
 id text PRIMARY KEY, member text NOT NULL REFERENCES legalflow.onboarding_enrollments(member) ON DELETE CASCADE,
 item_id text NOT NULL REFERENCES legalflow.onboarding_items(id) ON DELETE CASCADE,
 reviewer text REFERENCES legalflow.users(id) ON DELETE SET NULL,
 previous_questions jsonb NOT NULL, previous_answers jsonb NOT NULL, previous_decisions jsonb NOT NULL,
 change_set jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
