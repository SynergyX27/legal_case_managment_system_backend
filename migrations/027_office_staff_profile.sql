INSERT INTO legalflow.role_profiles(id,base_role,permissions)
VALUES ('office_staff','staff','{"cases.view":true,"cases.details":true,"cases.update_progress":true,"files.view":true,"files.upload":true,"chat.use":true}'::jsonb)
ON CONFLICT(id) DO NOTHING;
