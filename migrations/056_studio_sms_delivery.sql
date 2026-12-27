-- Additive delivery settings. Every legacy request remains email-only.
ALTER TABLE legalflow.studio_signers ALTER COLUMN email DROP NOT NULL;
ALTER TABLE legalflow.studio_signers
 ADD COLUMN phone text,
 ADD COLUMN delivery_method text NOT NULL DEFAULT 'email' CHECK(delivery_method IN ('email','sms','both')),
 ADD COLUMN sms_consent_at timestamptz,
 ADD COLUMN email_delivery text CHECK(email_delivery IN ('sending','sent','failed')),
 ADD COLUMN sms_delivery text CHECK(sms_delivery IN ('sending','sent','failed'));
UPDATE legalflow.studio_signers SET email_delivery=delivery;
ALTER TABLE legalflow.studio_signers ADD CONSTRAINT studio_signers_channel_contact_check CHECK(
 (delivery_method NOT IN ('email','both') OR (email IS NOT NULL AND length(trim(email))>0)) AND
 (delivery_method NOT IN ('sms','both') OR (phone IS NOT NULL AND phone ~ '^[+]1[2-9][0-9]{2}[2-9][0-9]{6}$' AND sms_consent_at IS NOT NULL))
);
ALTER TABLE legalflow.studio_mail_jobs ADD COLUMN channel text NOT NULL DEFAULT 'email' CHECK(channel IN ('email','sms'));
CREATE INDEX studio_mail_jobs_channel_due ON legalflow.studio_mail_jobs(channel,next_at) WHERE state='pending';
