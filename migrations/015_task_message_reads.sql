CREATE TABLE legalflow.task_message_reads (
  assignment_id text NOT NULL REFERENCES legalflow.task_assignments(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES legalflow.users(id),
  last_read_id bigint NOT NULL,
  PRIMARY KEY (assignment_id, user_id)
);
