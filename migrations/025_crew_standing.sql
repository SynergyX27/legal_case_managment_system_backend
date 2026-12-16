CREATE TABLE legalflow.crew_standing (
 member text PRIMARY KEY REFERENCES legalflow.users(id) ON DELETE CASCADE,
 rank text CHECK(rank IN ('C1','C2','C3','L1','L2','L3')),
 recovery numeric(3,1) NOT NULL DEFAULT 0.5 CHECK(recovery BETWEEN 0.1 AND 1),
 inactivity_days integer NOT NULL DEFAULT 30 CHECK(inactivity_days BETWEEN 1 AND 365),
 adjustment numeric(8,2) NOT NULL DEFAULT 0,
 recovery_day date NOT NULL DEFAULT (now() AT TIME ZONE 'UTC')::date,
 last_activity timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE legalflow.crew_standing_events (
 id uuid PRIMARY KEY, member text NOT NULL REFERENCES legalflow.users(id) ON DELETE CASCADE,
 kind text NOT NULL CHECK(kind IN ('adjustment','recovery','violation','resolved','settings','notice')),
 amount numeric(8,2) NOT NULL DEFAULT 0,
 category text, reason text NOT NULL, requirements jsonb NOT NULL DEFAULT '[]',
 resolved_at timestamptz, resolution text, actor text REFERENCES legalflow.users(id),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX crew_standing_events_member ON legalflow.crew_standing_events(member,created_at DESC);
INSERT INTO legalflow.crew_standing(member,last_activity)
 SELECT p.user_id,coalesce(u.last_login,now()) FROM legalflow.crew_profiles p JOIN legalflow.users u ON u.id=p.user_id;
CREATE TABLE legalflow.crew_availability (
 member text NOT NULL REFERENCES legalflow.users(id) ON DELETE CASCADE,
 day date NOT NULL, start_time time, end_time time, off boolean NOT NULL DEFAULT false,
 PRIMARY KEY(member,day), CHECK(off OR (start_time IS NOT NULL AND end_time>start_time))
);
