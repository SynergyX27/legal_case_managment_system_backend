# RELMM Connect release — 2026-12-31

Source: user's uploaded morning backup backend(1).zip; no unrelated controller files replaced. Integrates the Connect router after authentication and terms guard, before the crew-only route restriction. Existing Document Studio, SMS consent, moderation and other routes remain.

## Install
- Back up source and database. Merge/copy this full source into the existing repository (keep your .git, local environment settings and secrets).
- Run npm ci, npm run check, node --test test/connect-policy.test.js and npm run migrate against the intended database. In staging, node --test test/connect-app.test.js exercises the real app with an isolated PGlite database and real mobile sessions. Optional: node test/connect-smoke/run.mjs for isolated module tests.
- Added migrations: 060_connect.sql and 061_connect_notifications.sql. Existing 060_sms_recipient_consent.sql remains untouched. The migration runner tracks complete filenames, so the distinct names are compatible; retain filenames if previously installed. The new migrations are additive; no manual rerun on an already-migrated DB.
- Commit the source files (not the ZIP) to the existing repo, deploy backend on Render, make sure the migration runs against the intended DB. Check /api/connect/admin/users and /api/connect/admin/boards from an authenticated Owner: 200 and JSON lists.
- Use the matching frontend and mobile releases.

## Scope
Private per-crew Status Notification (system and manually targeted PSA); configurable regional Compliance and private customer boards; office authors masked as Compliance to crew; actual sender recorded internally; automatic multi-crew assignment groups; assignment-scoped private text messaging (Walkie Talkie); completed history read-only; unread, reports and existing push enqueue. Existing legacy messages, property inbox, Incidents and Notes retained. Connect conversations support text, files and photos using the existing private Dropbox storage. All assigned crew and leads can send in active assignment chats. Closed assignment histories are not reopened. Notification mirroring is for listed operational kinds in 061, not historical notifications.

## Verification
All 59 migration files applied successfully to an isolated PGlite database. JavaScript syntax check, seven policy tests, isolated HTTP/SQL smoke test, actual application route and authentication integration test, and existing account-deletion regression passed. No live production data, actual push delivery, or deployment was tested. No real payments or SMS sent.

## Attachment update
Added 062_connect_attachments.sql. Run npm run migrate before deploying the updated web and mobile builds. The existing 060/061 Connect and SMS migrations are unchanged. File uploads reuse the established file validator, 10 MB per file, and existing Dropbox connection. Metadata is stored per message. Only authorized participants can fetch it; block, moderation and completed-assignment restrictions apply. Completed history permits downloads, not uploads. Status Notification and announcement delivery remain text-only and one-way. The actual app integration test now applies all 60 SQL migrations and tests file and PNG uploads using fake Dropbox responses, byte-identical downloads, retry idempotence, blocked/hidden/other-user denials and completed-history read access. Real Dropbox delivery, webcam/device camera and production deployment are not tested here.
