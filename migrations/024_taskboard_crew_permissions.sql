-- Crew account management is handled from Task Board. Existing role and
-- personal permission records gain explicit, opt-in management permissions.
UPDATE legalflow.role_profiles
SET permissions = permissions ||
  CASE
    WHEN id IN ('super_admin', 'admin') THEN
      '{"crew.create": true, "crew.edit": true, "crew.delete": true}'::jsonb
    ELSE
      '{"crew.create": false, "crew.edit": false, "crew.delete": false}'::jsonb
  END,
  updated_at = now();

UPDATE legalflow.role_permissions
SET permissions = permissions || '{"crew.create": false, "crew.edit": false, "crew.delete": false}'::jsonb,
  updated_at = now();
