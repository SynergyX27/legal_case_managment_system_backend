-- Private attachments follow their parent Connect message authorization.
CREATE TABLE legalflow.connect_message_attachments (
 message_id bigint PRIMARY KEY REFERENCES legalflow.connect_messages(id) ON DELETE CASCADE,
 name text NOT NULL,
 mime text NOT NULL,
 bytes integer NOT NULL CHECK(bytes BETWEEN 1 AND 10485760),
 sha256 text NOT NULL,
 dropbox_path text NOT NULL
);
