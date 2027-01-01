import {generateNext} from "./services/document-automation.service.js";
import {transaction} from "./config/database.js";
import {processOnboardingReminders} from "./controllers/onboarding-v2.controller.js";
import {startStudioMailWorker} from "./services/studio-notifications.service.js";
import {startPushWorker} from "./services/push-worker.js";
import {syncPpiLedger} from "./taskboard/ppi.js";
import {recoverCrewStanding} from "./taskboard/standing.js";
import { startIncomingEmailWorker } from "./services/incoming-email.service.js";
import { startEmailWorker } from "./services/email.service.js";
import { createApp } from "./app.js";
import { pool } from "./config/database.js";
import { env } from "./config/env.js";
import {closeDisabledWorkdayGpsSessions} from "./taskboard/workday-gps-feature.js";
await pool.query("SELECT 1 FROM legalflow.migrations LIMIT 1");
await pool.query("SELECT 1 FROM legalflow.invoice_payments LIMIT 1");
await pool.query("SELECT manager_id,permissions FROM legalflow.users LIMIT 1");
await pool.query("SELECT deleted_at FROM legalflow.invoices LIMIT 1");
await pool.query("SELECT 1 FROM legalflow.email_outbox LIMIT 1");
await pool.query("SELECT 1 FROM legalflow.invoice_public_links LIMIT 1");
try {
  await pool.query(
    "SELECT approval,collection_id,upload_hash FROM legalflow.documents LIMIT 1",
  );
  await pool.query("SELECT 1 FROM legalflow.file_collections LIMIT 1");
} catch {
  throw new Error(
    "Run File_Manager_Database_Update.sql on the existing LegalFlow database before deploying this backend.",
  );
}
try {
  await pool.query("SELECT studio_envelope_id FROM legalflow.documents LIMIT 1");
  await pool.query("SELECT studio_agreements FROM legalflow.file_collections LIMIT 1");
} catch { throw new Error("Automatic agreement archives require migration 053. Back up the database and run npm run migrate before starting this API."); }
try { await pool.query("SELECT case_id,client_id FROM legalflow.studio_envelopes LIMIT 1"); }
catch { throw new Error("Agreement-level case links require migration 054. Back up the database and run npm run migrate before starting this API."); }
await pool.query("SELECT 1 FROM legalflow.mobile_sessions LIMIT 1");
if (!(await pool.query("SELECT 1 FROM legalflow.migrations WHERE name='040_service_time_reference.sql'")).rowCount)
  throw new Error("Run npm run migrate for service attendance reference support before starting this API.");

try { await pool.query("SELECT 1 FROM legalflow.ppi_invitations LIMIT 1"); }
catch { throw new Error("PPI requires migration 039. Back up the database and run npm run migrate before starting this API."); }
try {
  await pool.query("SELECT timezone,confirmed_at,reminder_at,reminded_at FROM legalflow.crew_availability LIMIT 1");
} catch {
  throw new Error("Daily availability requires migration 034. Back up the database and run npm run migrate before starting this API.");
}

try {
  await pool.query("SELECT attachments FROM legalflow.email_outbox LIMIT 1");
  await pool.query("SELECT last_value FROM legalflow.case_ref_numbers");
  await pool.query("SELECT 1 FROM legalflow.workspaces LIMIT 1");
  await pool.query("SELECT mail_headers FROM legalflow.email_outbox LIMIT 1");
} catch {
  throw new Error(
    "Run Combined_Database_Update.sql (migrations 006 and 007) on the LegalFlow database before starting this backend.",
  );
}
// Stop earlier workday sessions before accepting requests when this feature is disabled.
await closeDisabledWorkdayGpsSessions(pool);
let recoveryRunning=false;
const runRecovery=async()=>{
 if(recoveryRunning)return;
 recoveryRunning=true;
 try{await recoverCrewStanding();}catch(error){console.error("Crew recovery unavailable",error.message);}finally{recoveryRunning=false;}
};
let onboardingRunning=false;
const runOnboarding=async()=>{if(onboardingRunning)return;onboardingRunning=true;try{await processOnboardingReminders();}catch(e){console.error("Onboarding worker unavailable",e.message);}finally{onboardingRunning=false;}};
await pool.query("SELECT 1 FROM legalflow.onboarding_enrollments LIMIT 1");
const onboardingTimer=setInterval(()=>void runOnboarding(),60000);onboardingTimer.unref();void runOnboarding();
const recoveryTimer=setInterval(()=>void runRecovery(),60*60*1000);
recoveryTimer.unref();
void runRecovery();
const ppiTimer=setInterval(()=>void syncPpiLedger().catch(e=>console.error("PPI ledger unavailable",e.message)),900000);
ppiTimer.unref();
void syncPpiLedger().catch(e=>console.error("PPI ledger unavailable",e.message));
await pool.query("SELECT 1 FROM legalflow.push_outbox LIMIT 1");
await pool.query("SELECT 1 FROM legalflow.studio_mail_jobs LIMIT 1");
await pool.query("SELECT 1 FROM legalflow.automation_items LIMIT 1");
let automationRunning=false;
const automationTimer=setInterval(async()=>{if(automationRunning)return;automationRunning=true;try{for(let n=0;n<10;n++)if(!await transaction(generateNext))break;}catch(e){console.error("Document automation worker:",e.message);}finally{automationRunning=false;}},2000);automationTimer.unref();
const studioMailWorker=startStudioMailWorker();
const pushWorker=startPushWorker(pool);
const incomingWorker = startIncomingEmailWorker();
const emailWorker = startEmailWorker();
const server = createApp().listen(env.PORT, "0.0.0.0", () =>
  console.log(`LegalFlow API listening on port ${env.PORT}`),
);
server.requestTimeout = 120000;
server.headersTimeout = 65000;
let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(recoveryTimer);
  clearInterval(onboardingTimer);
  clearInterval(ppiTimer);
  clearInterval(automationTimer);
  const timer = setTimeout(() => process.exit(1), 15000).unref();
  server.close(async () => {
    await studioMailWorker.stop();
    await pushWorker.stop();
    await incomingWorker.stop();
    await emailWorker.stop();
    await pool.end();
    clearTimeout(timer);
    process.exit(0);
  });
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
