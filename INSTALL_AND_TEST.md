# RELMM — Document Studio API route repair

## Problem
The Document Studio listing calls GET /api/document-studio/dashboard. In the previously delivered account-deletion/content-moderation router, professional Document Studio routes were missing even though the newer Document Studio controllers implement them. An unmatched request can produce the "This action is not available" error and leave the dashboard blank; the workspace listing is a separate API call.

## Installation (Windows / VS Code)
1. Extract this ZIP. Copy **restore-studio-routes.mjs** to the root of your current backend project (the folder that contains package.json and src).
2. Open a terminal in that backend project. Run:
   ```powershell
   node restore-studio-routes.mjs . --dry-run
   ```
   It should list any missing routes. If it reports a missing controller/export/service or an unexpected route, STOP. That means your backend differs from the validated version. Do not copy an old entire api.routes.js file over your current code. Send the current backend source (without .env, service account keys, or production data).
3. If the dry run succeeds:
   ```powershell
   node restore-studio-routes.mjs .
   npm run check
   git diff -- src/routes/api.routes.js
   ```
   The repair inserts only missing Document Studio route registrations and one import, retaining the current file and existing authentication, moderation, account deletion and other APIs. It saves a timestamped .bak copy alongside the original route file. Re-running it is safe (no route duplication).
4. Commit the changed route file, not the temporary installer or backup:
   ```powershell
   git add src/routes/api.routes.js
   git commit -m "Restore Document Studio API routes"
   git push
   ```
   Deploy that backend commit on Render and wait for the deployment to succeed. No frontend/mobile changes or new app build are needed for this route-only regression.
5. Confirm your existing migrations 055_studio_professional_operations.sql and 056_studio_sms_delivery.sql have been installed through your standard migration workflow. The repair itself does not create or run any SQL.

## Browser verification
- Open Document Studio as the owner, use Ctrl+F5 and verify agreement totals, charts and recent agreements.
- In Developer Tools > Network, GET /api/document-studio/dashboard should return HTTP 200 JSON. The export API should return an Excel file.
- Ensure signer/date/status and archived filters work; verify a restricted workspace remains inaccessible to unauthorized users.
- Check Messaging moderation and Account Deletion still work. Their route registrations are not modified.
- If the request still fails, send its actual HTTP status and response body (remove credentials, tokens and personal data) and the matching Render log entry. A 500 can indicate an unrelated configuration or migration problem; if all routes already exist, the route omission isn't the cause in your deployed version.

## What is restored
- Dashboard and Excel export (2 routes).
- Workspace access policies (2 routes).
- Agreement duplicate and original source document (2 routes).
- Signer correction and office comments (3 routes).
- Template editing (1 route).
- Public and authenticated signer draft/comment routes (6 routes).

No agreement, signature, document, account, or other database record is deleted or changed by the installer. The local backup enables rollback before deployment (restore it to src/routes/api.routes.js, or revert the route-only commit).

This repair was prepared against prior project packages and tested on an isolated copy, not the live server. It assumes your deployment already has the newer corresponding controllers and services. It intentionally does not overwrite them or automatically deploy.
