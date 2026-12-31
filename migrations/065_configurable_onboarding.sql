CREATE TABLE legalflow.onboarding_policy (
 id boolean PRIMARY KEY DEFAULT true CHECK(id),
 settings jsonb NOT NULL DEFAULT '{"days":[3,7,10,14],"kpi":[0,2,2,5],"ppi":[0,2,2,5]}'::jsonb
);
INSERT INTO legalflow.onboarding_policy(id) VALUES(true);
CREATE TABLE legalflow.onboarding_requirements (
 id text PRIMARY KEY, code text UNIQUE NOT NULL, name text NOT NULL,
 kind text NOT NULL CHECK(kind IN ('questions','document')),
 questions jsonb NOT NULL DEFAULT '[]', required boolean NOT NULL DEFAULT true,
 active boolean NOT NULL DEFAULT true, position integer NOT NULL
);
-- Split the previous questionnaire into two editable starter applications.
INSERT INTO legalflow.onboarding_requirements(id,code,name,kind,questions,position)
SELECT 'app1','APP 1','Application 1','questions',jsonb_agg(q ORDER BY ord),1
FROM legalflow.onboarding_templates t, jsonb_array_elements(t.questions) WITH ORDINALITY AS a(q,ord)
WHERE t.id='junk-v1' AND ord<=28;
INSERT INTO legalflow.onboarding_requirements(id,code,name,kind,questions,position)
SELECT 'app2','APP 2','Application 2','questions',jsonb_agg(q ORDER BY ord),2
FROM legalflow.onboarding_templates t, jsonb_array_elements(t.questions) WITH ORDINALITY AS a(q,ord)
WHERE t.id='junk-v1' AND ord>28;
INSERT INTO legalflow.onboarding_requirements(id,code,name,kind,questions,position) VALUES
('interview','INT','Interview','questions','[{"id":"int1","section":"Interview","text":"Describe your experience, availability and interest in this role."}]',3),
('identity','ID','Identification','document','[]',4),
('resume','RES','Resume / Skill letter','document','[]',5),
('rev1','REV 1','Review 1','questions','[{"id":"rev1","section":"Review","text":"Explain your understanding of company attendance and communication expectations."}]',6),
('rev2','REV 2','Review 2','questions','[{"id":"rev2","section":"Review","text":"Explain your understanding of safe work procedures."}]',7),
('rev3','REV 3','Review 3','questions','[{"id":"rev3","section":"Review","text":"Explain your understanding of documentation and customer service expectations."}]',8),
('rev4','REV 4','Review 4','questions','[{"id":"rev4","section":"Review","text":"Describe any remaining training or support you need."}]',9);
CREATE TABLE legalflow.onboarding_enrollments (
 member text PRIMARY KEY REFERENCES legalflow.crew_onboarding(member) ON DELETE CASCADE,
 mode text NOT NULL DEFAULT 'automatic' CHECK(mode IN ('automatic','manual')),
 stage integer NOT NULL DEFAULT 0 CHECK(stage BETWEEN 0 AND 4),
 started_at timestamptz NOT NULL DEFAULT now(),
 next_from timestamptz NOT NULL DEFAULT now(),
 completed_at timestamptz, training jsonb NOT NULL DEFAULT '[]'
);
CREATE TABLE legalflow.onboarding_items (
 id text PRIMARY KEY, member text NOT NULL REFERENCES legalflow.onboarding_enrollments(member) ON DELETE CASCADE,
 requirement_id text NOT NULL REFERENCES legalflow.onboarding_requirements(id),
 code text NOT NULL, name text NOT NULL, kind text NOT NULL CHECK(kind IN ('questions','document')),
 questions jsonb NOT NULL DEFAULT '[]', required boolean NOT NULL, position integer NOT NULL,
 answers jsonb NOT NULL DEFAULT '{}', decisions jsonb NOT NULL DEFAULT '{}',
 status text NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Submitted','Changes requested','Approved')),
 note text NOT NULL DEFAULT '', reviewer text REFERENCES legalflow.users(id) ON DELETE SET NULL,
 approved_at timestamptz, file_name text, file_mime text, file_content bytea,
 UNIQUE(member,requirement_id)
);
CREATE TABLE legalflow.onboarding_reminders (
 member text NOT NULL REFERENCES legalflow.onboarding_enrollments(member) ON DELETE CASCADE,
 stage integer NOT NULL, kpi numeric NOT NULL, ppi numeric NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(member,stage)
);
