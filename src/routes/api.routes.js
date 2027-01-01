import automationRouter from "../controllers/document-automation.controller.js";
import {onboardingV2} from "../controllers/onboarding-v2.controller.js";
import * as studioDashboard from "../controllers/studio-dashboard.controller.js";
import {publicDeletionRouter,accountDeletionRouter} from "../controllers/account-deletion.controller.js";
import * as studio from "../controllers/studio.controller.js";
import * as signing from "../controllers/signing.controller.js";
import {registration,expoToken,registerDevice,unregisterDevice} from "../services/push.service.js";
import {pool} from "../config/database.js";
import {z} from "zod";
import {registerEmployee,onboardingRouter} from "../controllers/onboarding.controller.js";
import * as avatars from "../controllers/avatar.controller.js";
import {guestEvidence} from "../taskboard/evidence-sharing.js";
import { taskboard } from "../taskboard/routes.js";
import * as companyFiles from "../controllers/company-files.controller.js";
import { permissionPolicy } from "../middleware/permissions.js";
import * as fileManager from "../controllers/file-manager.controller.js";
import { exportCases } from "../controllers/case-export.controller.js";
import * as caseTeam from "../controllers/case-team.controller.js";
import * as publicInvoice from "../controllers/public-invoice.controller.js";
import * as publicServiceInvoice from "../controllers/service-invoice-delivery.controller.js";
import * as invoicePicker from "../controllers/invoice-picker.controller.js";
import * as invoiceDelivery from "../controllers/invoice-delivery.controller.js";
import * as inbox from "../controllers/email-conversations.controller.js";
import * as portfolios from "../controllers/workspaces.controller.js";
import * as singleReport from "../controllers/single-case-report.controller.js";
import * as addresses from "../controllers/addresses.controller.js";
import * as company from "../controllers/company.controller.js";
import * as caseImport from "../controllers/case-import.controller.js";
import * as caseReports from "../controllers/case-reports.controller.js";
import { nativeIdentity } from "../services/mobile-auth.service.js";
import * as mobile from "../controllers/mobile.controller.js";
import * as mail from "../controllers/email.controller.js";
import { Router } from "express";
import multer from "multer";
import { rateLimit } from "express-rate-limit";
import * as payments from "../controllers/payments.controller.js";
import * as auth from "../controllers/auth.controller.js";
import * as c from "../controllers/resources.controller.js";
import * as d from "../controllers/documents.controller.js";
import { csrf, requireAuth, authThrottle } from "../middleware/auth.js";
import { env } from "../config/env.js";
import {moderationRouter} from "../controllers/moderation.controller.js";
import {termsGuard,termsVersion,termsSections} from "../services/moderation.service.js";
import {connectRouter} from "../connect/routes.js";
export const api = Router();
api.use((req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});
api.get("/terms-of-use",(req,res)=>res.json({version:termsVersion,sections:termsSections}));
const mobileAuthLimit = rateLimit({
  windowMs: 15 * 60000,
  limit: 40,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Too many sign-in attempts" },
});
const employeePhoto=multer({storage:multer.memoryStorage(),limits:{fileSize:5*1024*1024,files:1,fields:7,fieldSize:4096}});
api.post("/mobile/auth/employee-register",mobileAuthLimit,authThrottle(10),employeePhoto.single("file"),registerEmployee);
api.post("/mobile/auth/login", mobileAuthLimit, authThrottle(), mobile.login);
api.post(
  "/mobile/auth/register",
  mobileAuthLimit,
  authThrottle(10),
  mobile.register,
);
api.get("/mobile/payments/return", mobile.paymentReturn);
api.get("/integrations/dropbox/callback", mobile.dropboxCallback);
const publicLimit = rateLimit({
  windowMs: 60000,
  limit: 90,
  standardHeaders: "draft-8",
  legacyHeaders: false,
});
const publicPayLimit = rateLimit({
  windowMs: 60000,
  limit: 8,
  standardHeaders: "draft-8",
  legacyHeaders: false,
});
api.get("/public/service-evidence/:token",publicLimit,guestEvidence);
api.use("/public/service-invoices", publicServiceInvoice.publicResponse, publicLimit);
api.post("/public/service-invoices/view", publicServiceInvoice.publicView);
api.post("/public/service-invoices/pdf", publicServiceInvoice.publicPdf);
api.post("/public/service-invoices/status", publicServiceInvoice.publicStatus);
api.post("/public/service-invoices/checkout", publicPayLimit, publicServiceInvoice.publicCheckout);
api.use("/public/invoices", publicInvoice.privateResponse, publicLimit);
api.post("/public/invoices/view", publicInvoice.view);
api.post("/public/invoices/logo", publicInvoice.logo);
api.post(
  "/public/invoices/pdf",
  rateLimit({
    windowMs: 60000,
    limit: 8,
    standardHeaders: "draft-8",
    legacyHeaders: false,
  }),
  publicInvoice.pdf,
);
api.post("/public/invoices/status", publicInvoice.status);
api.post("/public/invoices/checkout", publicPayLimit, publicInvoice.checkout);
const signingPublicLimit = rateLimit({ windowMs: 60000, limit: 45, standardHeaders: "draft-8", legacyHeaders: false });
const signingSubmitLimit = rateLimit({ windowMs: 60000, limit: 5, standardHeaders: "draft-8", legacyHeaders: false });
api.use("/public/signing", signingPublicLimit, signing.publicOrigin);
api.get("/public/signing", signing.publicView);
api.get("/public/signing/pdf", signing.publicPdf);
api.post("/public/signing/complete", signingSubmitLimit, signing.publicComplete);
const studioSubmitLimit=rateLimit({windowMs:60000,limit:20,standardHeaders:"draft-8",legacyHeaders:false});
api.use("/public/studio-signing", signingPublicLimit, signing.publicOrigin);
api.get("/public/studio-signing", studio.publicView);
api.get("/public/studio-signing/pdf", studio.publicPdf);
api.get("/public/studio-signing/certificate",studio.publicCertificate);
api.post("/public/studio-signing/complete", studioSubmitLimit, studio.publicComplete);
api.post("/public/studio-signing/decline", studioSubmitLimit, studio.publicDecline);
api.post("/public/studio-signing/draft",studioSubmitLimit,studio.publicDraft);
api.get("/public/studio-signing/comments",studio.publicComments);
api.post("/public/studio-signing/comments",studioSubmitLimit,studio.publicComments);

api.use("/public/account-deletion",publicDeletionRouter);
api.use(nativeIdentity);
api.get("/auth/session", auth.session);
api.use(csrf);
const ipAuth = rateLimit({
  windowMs: 15 * 60000,
  limit: 50,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Too many sign-in attempts. Try again later" },
});
api.post("/auth/login", ipAuth, authThrottle(), auth.login);
api.post("/auth/register", ipAuth, authThrottle(10), auth.register);
api.use(requireAuth);
api.use("/moderation",moderationRouter);
api.use("/account-deletion",accountDeletionRouter);
api.use(termsGuard);
api.use("/connect",connectRouter);
api.post("/push/devices",async(req,res)=>{
 if(!req.nativeSession)return res.status(403).json({error:"Mobile session required"});
 const v=registration.parse(req.body);
 await registerDevice(pool,req.user.id,req.nativeSession.id,v);res.json({ok:true});
});
api.delete("/push/devices",async(req,res)=>{
 const {token}=z.object({token:expoToken}).parse(req.body);
 await unregisterDevice(pool,req.user.id,token);res.json({ok:true});
});
api.use("/onboarding/v2",onboardingV2);
api.use("/onboarding",onboardingRouter);
const avatarUpload=multer({storage:multer.memoryStorage(),limits:{fileSize:5*1024*1024,files:1,fields:0}});
api.post("/profile/avatar",avatarUpload.single("file"),avatars.uploadAvatar);
api.delete("/profile/avatar",avatars.removeAvatar);
api.get("/profile/avatar/:id",avatars.getAvatar);
api.get("/profile/agreements/:member",studio.profileAgreements);
api.get("/profile/agreements/:member/:id/pdf",studio.profileAgreementPdf);
api.get("/profile/agreements/:member/:id/certificate",studio.profileAgreementCertificate);
api.use((req,res,next)=>{
 if(req.user.role==='crew' && !(/^\/file-manager\/cases\/[^/]+\/(collections|files)$/.test(req.path) && req.method==='GET') && !(req.path==='/file-manager/folders' && req.method==='GET') && !(/^\/crew-case-files\/[^/]+\/collections$/.test(req.path) && req.method==='POST') && !(req.path==='/documents' && req.method==='POST') && !(/^\/documents\/[^/]+\/(content|thumbnail)$/.test(req.path) && req.method==='GET') && !req.path.startsWith('/signing/inbox') && !req.path.startsWith('/taskboard') && !['/auth/profile','/auth/logout','/auth/password','/mobile/auth/me','/mobile/auth/logout','/workspace','/notifications/read'].includes(req.path)) return res.status(403).json({error:'Your crew account can access assigned work through Task Board. Ask the case manager for help with other records.'});
 next();
});
const signingUpload=multer({storage:multer.memoryStorage(),limits:{fileSize:12*1024*1024,files:1,fields:2,fieldSize:1024}});
api.post("/signing/send",rateLimit({windowMs:60000,limit:10}),signingUpload.single("file"),signing.sendRequest);
api.get("/signing/sent",signing.sent);
api.get("/signing/sent/:id/pdf",signing.sentPdf);
api.get("/signing/inbox",signing.inbox);
api.get("/signing/inbox/:id",signing.accountView);
api.get("/signing/inbox/:id/pdf",signing.accountPdf);
api.post("/signing/inbox/:id/complete",rateLimit({windowMs:60000,limit:10}),signing.accountComplete);
api.get("/signing/inbox-v2",studio.inbox);
api.get("/signing/inbox-v2/:id",studio.accountView);
api.get("/signing/inbox-v2/:id/pdf",studio.accountPdf);
api.get("/signing/inbox-v2/:id/certificate",studio.accountCertificate);
api.post("/signing/inbox-v2/:id/complete",studioSubmitLimit,studio.accountComplete);
api.post("/signing/inbox-v2/:id/decline",studioSubmitLimit,studio.accountDecline);
api.post("/signing/inbox-v2/:id/draft",studioSubmitLimit,studio.accountDraft);
api.get("/signing/inbox-v2/:id/comments",studio.accountComments);
api.post("/signing/inbox-v2/:id/comments",studioSubmitLimit,studio.accountComments);
const studioUpload=multer({storage:multer.memoryStorage(),limits:{fileSize:12*1024*1024,files:1,fields:1,fieldSize:65536}});
api.use("/document-automation",automationRouter);
api.use("/document-studio",studio.studioAccess);
api.get("/document-studio/options",studio.options);
api.get("/document-studio/dashboard",studioDashboard.dashboard);
api.get("/document-studio/dashboard/export",studioDashboard.exportDashboard);
api.get("/document-studio/workspaces/:id/policy",studio.getWorkspacePolicy);
api.put("/document-studio/workspaces/:id/policy",studio.workspacePolicy);
api.get("/document-studio/envelopes/:id/duplicate",studio.duplicateAgreement);
api.get("/document-studio/envelopes/:id/original",studio.originalAgreement);
api.patch("/document-studio/envelopes/:id/signers/:signerId",studio.correctSigner);
api.get("/document-studio/envelopes/:id/signers/:signerId/comments",studio.officeComments);
api.post("/document-studio/envelopes/:id/signers/:signerId/comments",studioSubmitLimit,studio.officeComments);
api.put("/document-studio/templates/:id",studioUpload.single("file"),studio.createTemplate);
api.get("/document-studio/workspaces",studio.listWorkspaces);
api.post("/document-studio/workspaces",studio.createWorkspace);
api.get("/document-studio/workspaces/:id",studio.workspaceDetail);
api.post("/document-studio/workspaces/:id/files",studioUpload.single("file"),studio.saveFile);
api.get("/document-studio/workspaces/:id/files/:fileId",studio.downloadFile);
api.post("/document-studio/send",rateLimit({windowMs:60000,limit:10}),studioUpload.single("file"),studio.sendEnvelope);
api.get("/document-studio/envelopes/:id/pdf",studio.finalPdf);
api.get("/document-studio/envelopes/:id/certificate",studio.officeCertificate);
api.get("/document-studio/templates",studio.listTemplates);
api.post("/document-studio/templates",rateLimit({windowMs:60000,limit:10}),studioUpload.single("file"),studio.createTemplate);
api.get("/document-studio/templates/:id",studio.templateDetail);
api.get("/document-studio/templates/:id/pdf",studio.templatePdf);
api.delete("/document-studio/templates/:id",studio.deleteTemplate);
api.post("/document-studio/envelopes/:id/cancel",studio.cancel);
api.post("/document-studio/envelopes/:id/signers/:signerId/remind",rateLimit({windowMs:60000,limit:10}),studio.remind);

api.use('/taskboard',taskboard);
api.get("/file-manager/folders",(req,res,next)=>req.user.role==="crew" ? fileManager.crewFolders(req,res).catch(next) : next());
api.post("/crew-case-files/:id/collections",fileManager.crewCollection);
api.use((req,res,next)=>req.user.role==="crew" ? next() : permissionPolicy(req,res,next));
api.get("/mobile/auth/me", (req, res) => res.json({ user: req.publicUser }));
api.post("/mobile/auth/logout", mobile.logout);
api.post("/mobile/integrations/dropbox/connect", mobile.dropboxConnect);
api.post("/auth/logout", auth.logout);
api.patch("/auth/profile", auth.profile);
api.get("/email/recipients", inbox.recipients);
api.get("/email/threads", inbox.list);
api.get("/email/threads/:id", inbox.messages);
api.post("/email/send", rateLimit({ windowMs: 60000, limit: 20 }), inbox.send);
api.post("/email/threads/:id/read", inbox.read);
api.get("/email/attachments/:id", inbox.attachment);
api.get("/email/incoming/status", inbox.status);
api.post("/email/incoming/retry-attachments", inbox.retryAttachments);
api.post(
  "/email/incoming/sync",
  rateLimit({ windowMs: 60000, limit: 2 }),
  inbox.sync,
);
api.get("/workspace", c.getWorkspace);
api.get("/workspaces", portfolios.list);
api.put("/workspaces/:id", portfolios.save);
api.post("/workspaces/:id/archive", portfolios.archive);
api.delete("/workspaces/:id", portfolios.remove);
api.put("/workspace-access", portfolios.access);
api.post("/workspaces/move-cases", portfolios.bulkAssign);
api.patch("/cases/:id/workspace", portfolios.assign);
api.get("/company/profile", company.get);
api.patch("/company/profile", company.update);
api.get("/company/profile/logo", company.logo);
api.get("/addresses/config", addresses.config);
const placesLimit = rateLimit({ windowMs: 60000, limit: 120 });
api.post("/addresses/suggest", placesLimit, addresses.suggest);
api.post("/addresses/details", placesLimit, addresses.details);
api.get("/email/status", mail.emailStatus);
const emailAdminLimit = rateLimit({
  windowMs: 60000,
  limit: 5,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Wait a minute before trying email diagnostics again" },
});
api.post("/email/verify", emailAdminLimit, mail.verifyEmail);
api.post("/email/retry", emailAdminLimit, mail.retryEmails);
api.get("/invoice-picker", invoicePicker.search);
api.get("/payments/config", payments.configuration);
api.put("/payments/mode", payments.setMode);
api.post("/invoices/:id/checkout", payments.checkout);
api.post("/invoices/:id/payment-status", payments.status);
api.post("/users", c.createUser);
api.put("/permissions/:role", c.updatePermissions);
api.patch("/users/:id/access", c.updateUser);
api.delete("/users/:id", c.deleteUser);
const importUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024,
    files: 1,
    fields: 1,
    fieldSize: 100000,
  },
});
const importLimit = rateLimit({
  windowMs: 60000,
  limit: 10,
  standardHeaders: "draft-8",
  legacyHeaders: false,
});
api.post(
  "/cases/import/preview",
  importLimit,
  importUpload.single("file"),
  caseImport.preview,
);
api.post("/cases/import/commit", importLimit, caseImport.commit);
api.post(
  "/reports/cases/email",
  rateLimit({ windowMs: 60000, limit: 5 }),
  caseReports.email,
);
api.post("/reports/cases/export", importLimit, exportCases);
api.patch("/cases/team", importLimit, caseTeam.assign);
api.patch("/cases/bulk", importLimit, caseImport.bulkUpdate);
api.get("/cases/:id/report/pdf", importLimit, singleReport.pdf);
api.post(
  "/cases/:id/report/email",
  rateLimit({ windowMs: 60000, limit: 5 }),
  singleReport.email,
);
api.put("/cases/:id", c.putCase);
api.delete("/cases/:id", c.deleteCase);
api.post("/cases/:id/comments", c.comment);
api.put("/clients/:id", c.putClient);
api.delete("/clients/:id", c.deleteClient);
api.post("/invoices/:id/public-link", publicInvoice.link);
api.delete("/invoices/:id/public-links", publicInvoice.revoke);
api.get("/invoices/:id/pdf", invoiceDelivery.pdf);
api.post("/invoices/:id/email", invoiceDelivery.email);
api.get("/cases/:id/invoices/pdf", invoiceDelivery.bundle);
api.put("/invoices/:id", c.putInvoice);
api.delete("/invoices/:id", c.deleteInvoice);
api.put("/events/:id", c.putEvent);
api.delete("/events/:id", c.deleteEvent);
api.patch("/preferences", c.preferences);
api.post("/notifications/read", c.readNotifications);
api.put("/custom-fields/:id", c.putField);
api.delete("/custom-fields/:id", c.deleteField);
api.post("/conversations", c.startChat);
api.post("/conversations/:id/messages", c.sendMessage);
api.post("/conversations/:id/read", c.readChat);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: env.MAX_FILE_MB * 1024 * 1024,
    files: 1,
    fields: 8,
    fieldSize: 200,
    parts: 9,
  },
});
const uploadLimit = rateLimit({
  windowMs: 60000,
  limit: 120,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Too many uploads. Try again in a minute" },
});
api.get("/company-folders", companyFiles.folders);
api.post("/company-folders", companyFiles.saveFolder);
api.patch("/company-folders/:id", companyFiles.saveFolder);
api.delete("/company-folders/:id", companyFiles.removeFolder);
api.get("/company-files", companyFiles.files);
api.post(
  "/company-files",
  uploadLimit,
  upload.single("file"),
  companyFiles.upload,
);
api.patch("/company-files/:id", companyFiles.editFile);
api.get("/company-files/:id/content", companyFiles.content);
api.get("/company-files/:id/thumbnail", companyFiles.thumbnail);
api.delete("/company-files/:id", companyFiles.removeFile);
api.get("/file-manager/review-queue", fileManager.reviewQueue);
api.get("/file-manager/folders", fileManager.folders);
api.get("/file-manager/cases/:id/collections", fileManager.collections);
api.get("/file-manager/cases/:id/files", fileManager.files);
api.put("/file-manager/collections/:id", fileManager.saveCollection);
api.delete("/file-manager/collections/:id", fileManager.removeCollection);
api.patch("/file-manager/files", fileManager.updateFiles);
api.post("/documents", uploadLimit, upload.single("file"), (req,res,next)=>{
  if(req.user.role==="crew" && !req.body.caseId) return res.status(403).json({error:"Choose an assigned case"});
  next();
}, d.upload);
api.get("/documents/:id/content", d.content);
api.get("/documents/:id/thumbnail", d.thumbnail);
api.delete("/documents/:id", d.remove);
api.get("/integrations/dropbox", d.status);
api.post("/integrations/dropbox/connect", d.connect);
api.get("/integrations/dropbox/callback", d.callback);
