CREATE TABLE legalflow.ppi_settings (
 id boolean PRIMARY KEY DEFAULT true CHECK(id),
 settings jsonb NOT NULL DEFAULT '{}',
 updated_by text REFERENCES legalflow.users(id), updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO legalflow.ppi_settings(id) VALUES(true);
CREATE TABLE legalflow.ppi_member_settings (
 member text PRIMARY KEY REFERENCES legalflow.users(id) ON DELETE CASCADE,
 settings jsonb NOT NULL DEFAULT '{}', updated_by text REFERENCES legalflow.users(id), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE legalflow.ppi_events (
 id uuid PRIMARY KEY, member text NOT NULL REFERENCES legalflow.users(id) ON DELETE CASCADE,
 day date NOT NULL, occurred_at timestamptz NOT NULL DEFAULT now(),
 kind text NOT NULL, points numeric(9,2) NOT NULL, score_after numeric(9,2) NOT NULL,
 kpi numeric(6,2), source_key text NOT NULL UNIQUE, reason text NOT NULL,
 actor text REFERENCES legalflow.users(id), assignment_id text REFERENCES legalflow.task_assignments(id) ON DELETE SET NULL
);
CREATE INDEX ppi_events_member_day ON legalflow.ppi_events(member,day,occurred_at DESC);
CREATE TABLE legalflow.ppi_slots (
 member text NOT NULL REFERENCES legalflow.users(id) ON DELETE CASCADE,
 day date NOT NULL, slot_start timestamptz NOT NULL, slot_end timestamptz NOT NULL,
 worked_seconds numeric NOT NULL, eligible_seconds numeric NOT NULL, ppi numeric NOT NULL,
 kpi numeric, threshold numeric, hourly_rate numeric NOT NULL, base_amount numeric NOT NULL,
 incentive_amount numeric NOT NULL, approved boolean NOT NULL, settings jsonb NOT NULL,
 PRIMARY KEY(member,slot_start)
);
CREATE INDEX ppi_slots_member_day ON legalflow.ppi_slots(member,day);
CREATE TABLE legalflow.ppi_audit (
 id uuid PRIMARY KEY, member text REFERENCES legalflow.users(id) ON DELETE CASCADE,
 actor text REFERENCES legalflow.users(id), reason text NOT NULL, data jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE legalflow.ppi_period_settings (
 scope text NOT NULL, period text NOT NULL CHECK(period IN ('day','week')), starts date NOT NULL,
 settings jsonb NOT NULL, updated_by text REFERENCES legalflow.users(id), updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(scope,period,starts)
);
CREATE TABLE legalflow.ppi_invitations (
 assignment_id text NOT NULL REFERENCES legalflow.task_assignments(id) ON DELETE CASCADE,
 member text NOT NULL REFERENCES legalflow.users(id) ON DELETE CASCADE,
 assigned_at timestamptz NOT NULL DEFAULT now(), accepted_at timestamptz,
 PRIMARY KEY(assignment_id,member)
);
INSERT INTO legalflow.ppi_invitations(assignment_id,member,assigned_at)
 SELECT tc.assignment_id,tc.user_id,a.created_at FROM legalflow.task_crew tc JOIN legalflow.task_assignments a ON a.id=tc.assignment_id;
CREATE FUNCTION legalflow.ppi_invite() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO legalflow.ppi_invitations(assignment_id,member) VALUES(NEW.assignment_id,NEW.user_id)
 ON CONFLICT DO NOTHING;
 RETURN NEW;
END $$;
CREATE TRIGGER ppi_invite AFTER INSERT ON legalflow.task_crew FOR EACH ROW EXECUTE FUNCTION legalflow.ppi_invite();
CREATE FUNCTION legalflow.ppi_uninvite() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 DELETE FROM legalflow.ppi_invitations WHERE assignment_id=OLD.assignment_id AND member=OLD.user_id;
 RETURN OLD;
END $$;
CREATE TRIGGER ppi_uninvite AFTER DELETE ON legalflow.task_crew FOR EACH ROW EXECUTE FUNCTION legalflow.ppi_uninvite();
