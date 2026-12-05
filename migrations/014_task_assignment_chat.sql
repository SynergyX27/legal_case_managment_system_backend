CREATE TABLE legalflow.task_messages (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  assignment_id text NOT NULL REFERENCES legalflow.task_assignments(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES legalflow.users(id),
  client_id uuid NOT NULL,
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
  sent_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (assignment_id, user_id, client_id)
);
CREATE INDEX task_messages_thread ON legalflow.task_messages (assignment_id, id DESC);
