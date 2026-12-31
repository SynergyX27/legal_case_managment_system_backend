-- Additive RELMM Connect foundation. Existing inbox, incident and notes are untouched.
CREATE TABLE legalflow.connect_boards (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 name text NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 100),
 kind text NOT NULL CHECK(kind IN ('crew','customer')),
 direction text NOT NULL CHECK(direction IN ('one_way','two_way')),
 archived_at timestamptz,
 created_by text NOT NULL REFERENCES legalflow.users(id),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE legalflow.connect_board_members (
 board_id uuid NOT NULL REFERENCES legalflow.connect_boards(id),
 user_id text NOT NULL REFERENCES legalflow.users(id),
 member_type text NOT NULL CHECK(member_type IN ('staff','participant')),
 added_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(board_id,user_id)
);
CREATE INDEX connect_board_member_user ON legalflow.connect_board_members(user_id);
CREATE TABLE legalflow.connect_threads (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 thread_key text NOT NULL UNIQUE,
 kind text NOT NULL CHECK(kind IN ('status','board','site','walkie')),
 board_id uuid REFERENCES legalflow.connect_boards(id),
 subject_id text REFERENCES legalflow.users(id),
 assignment_id text REFERENCES legalflow.task_assignments(id) ON DELETE SET NULL,
 peer_a text REFERENCES legalflow.users(id),
 peer_b text REFERENCES legalflow.users(id),
 closed_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 CHECK((kind='status' AND subject_id IS NOT NULL AND board_id IS NULL AND peer_a IS NULL AND peer_b IS NULL) OR
       (kind='board' AND subject_id IS NOT NULL AND board_id IS NOT NULL AND peer_a IS NULL AND peer_b IS NULL) OR
       (kind='site' AND subject_id IS NULL AND board_id IS NULL AND peer_a IS NULL AND peer_b IS NULL) OR
       (kind='walkie' AND subject_id IS NULL AND board_id IS NULL AND peer_a IS NOT NULL AND peer_b IS NOT NULL AND peer_a<>peer_b))
);
CREATE INDEX connect_threads_assignment ON legalflow.connect_threads(assignment_id);
CREATE INDEX connect_threads_board ON legalflow.connect_threads(board_id,subject_id);
CREATE INDEX connect_threads_subject ON legalflow.connect_threads(subject_id);
-- Snapshot only the final assignment participants when the assignment closes.
CREATE TABLE legalflow.connect_closed_members (
 thread_id uuid NOT NULL REFERENCES legalflow.connect_threads(id) ON DELETE CASCADE,
 user_id text NOT NULL REFERENCES legalflow.users(id),
 PRIMARY KEY(thread_id,user_id)
);
CREATE TABLE legalflow.connect_messages (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 thread_id uuid NOT NULL REFERENCES legalflow.connect_threads(id) ON DELETE CASCADE,
 actor_id text REFERENCES legalflow.users(id),
 author_role text NOT NULL CHECK(author_role IN ('system','owner','manager','staff','crew','customer')),
 client_id uuid NOT NULL,
 body text NOT NULL CHECK(length(trim(body)) BETWEEN 1 AND 4000),
 sent_at timestamptz NOT NULL DEFAULT now(),
 hidden_at timestamptz,
 UNIQUE(thread_id,client_id)
);
CREATE INDEX connect_messages_history ON legalflow.connect_messages(thread_id,id DESC);
CREATE TABLE legalflow.connect_reads (
 thread_id uuid NOT NULL REFERENCES legalflow.connect_threads(id) ON DELETE CASCADE,
 user_id text NOT NULL REFERENCES legalflow.users(id),
 through bigint NOT NULL DEFAULT 0,
 PRIMARY KEY(thread_id,user_id)
);
CREATE TABLE legalflow.connect_reports (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 message_id bigint NOT NULL REFERENCES legalflow.connect_messages(id),
 reporter_id text NOT NULL REFERENCES legalflow.users(id),
 reason text NOT NULL CHECK(length(trim(reason)) BETWEEN 1 AND 1000),
 created_at timestamptz NOT NULL DEFAULT now(),
 reviewed_by text REFERENCES legalflow.users(id),
 reviewed_at timestamptz,
 resolution text CHECK(resolution IN ('dismissed','hidden')),
 UNIQUE(message_id,reporter_id)
);
-- Use assignment ID as the site-group scope, including standalone services.
CREATE FUNCTION legalflow.connect_create_site_thread() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM legalflow.task_assignments a WHERE a.id=NEW.assignment_id
           AND COALESCE(a.data->>'status','') NOT IN ('Completed','Cancelled'))
 AND (SELECT count(DISTINCT user_id) FROM legalflow.task_crew WHERE assignment_id=NEW.assignment_id)>=2 THEN
   INSERT INTO legalflow.connect_threads(kind,thread_key,assignment_id)
   VALUES('site','site:'||NEW.assignment_id,NEW.assignment_id)
   ON CONFLICT(thread_key) DO NOTHING;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER connect_create_site AFTER INSERT ON legalflow.task_crew
 FOR EACH ROW EXECUTE FUNCTION legalflow.connect_create_site_thread();

CREATE FUNCTION legalflow.connect_close_assignment() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.data->>'status' IN ('Completed','Cancelled') AND
    COALESCE(OLD.data->>'status','') NOT IN ('Completed','Cancelled') THEN
   INSERT INTO legalflow.connect_closed_members(thread_id,user_id)
   SELECT t.id,tc.user_id FROM legalflow.connect_threads t
   JOIN legalflow.task_crew tc ON tc.assignment_id=t.assignment_id
   WHERE t.assignment_id=NEW.id AND t.closed_at IS NULL
     AND (t.kind='site' OR (t.kind='walkie' AND tc.user_id IN (t.peer_a,t.peer_b)))
   ON CONFLICT DO NOTHING;
   UPDATE legalflow.connect_threads SET closed_at=now()
   WHERE assignment_id=NEW.id AND closed_at IS NULL;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER connect_close_assignment AFTER UPDATE OF data ON legalflow.task_assignments
 FOR EACH ROW EXECUTE FUNCTION legalflow.connect_close_assignment();

-- Existing active assignments with multiple crew receive a new empty site chat.
INSERT INTO legalflow.connect_threads(kind,thread_key,assignment_id)
SELECT 'site','site:'||a.id,a.id FROM legalflow.task_assignments a
JOIN legalflow.task_crew tc ON tc.assignment_id=a.id
WHERE COALESCE(a.data->>'status','') NOT IN ('Completed','Cancelled')
GROUP BY a.id HAVING count(DISTINCT tc.user_id)>=2
ON CONFLICT(thread_key) DO NOTHING;
