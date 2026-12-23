CREATE TABLE legalflow.office_message_attachments (
 message_id text PRIMARY KEY REFERENCES legalflow.messages(id) ON DELETE CASCADE,
 name text NOT NULL,
 mime text NOT NULL,
 bytes integer NOT NULL CHECK(bytes BETWEEN 1 AND 10485760),
 sha256 text NOT NULL,
 dropbox_path text NOT NULL
);
