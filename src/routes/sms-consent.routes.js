import express from "express";
import {rateLimit} from "express-rate-limit";
import {transaction} from "../config/database.js";
import {normalizeConsentPhone,recordWebConsent,smsConsentConfig,SMS_CONSENT_VERSION,SINGLE_STEP_CONSENT_VERSION} from "../services/sms-consent.service.js";
export function createSmsConsentRouter({config=smsConsentConfig,runTransaction=transaction}={}){
 const router=express.Router();
 router.use((req,res,next)=>{
  res.set("Cache-Control","no-store");
  const origin=req.get("Origin");
  if(!origin||!config().origins.includes(origin))return res.status(403).json({error:"Origin not permitted"});
  res.vary("Origin");res.set("Access-Control-Allow-Origin",origin);
  res.set("Access-Control-Allow-Methods","POST, OPTIONS");
  res.set("Access-Control-Allow-Headers","Content-Type");
  if(req.method==="OPTIONS")return res.status(204).end();
  next();
 });
 router.post("/",rateLimit({windowMs:15*60*1000,limit:12,standardHeaders:"draft-8",legacyHeaders:false,message:{error:"Please try again later"}}),
  express.json({limit:"2kb"}),async(req,res)=>{
   const cfg=config();
   if(!cfg.enabled)return res.status(503).json({error:"SMS consent is not configured"});
   if(!req.is("application/json")||!req.body||typeof req.body!=="object"||Array.isArray(req.body)||
    Object.keys(req.body).sort().join(",")!=="consent,phone,version"||
    req.body.consent!==true||!(req.body.version===SMS_CONSENT_VERSION||cfg.singleStep&&req.body.version===SINGLE_STEP_CONSENT_VERSION)||typeof req.body.phone!=="string")
     return res.status(422).json({error:"Valid phone and explicit consent required"});
   const phone=normalizeConsentPhone(req.body.phone);
   if(!phone)return res.status(422).json({error:"Enter a valid US mobile number"});
   await runTransaction(db=>recordWebConsent(db,phone,cfg,req.body.version));
   // Same response for every number (no account or consent-status disclosure).
   // No SMS is sent by the web endpoint; the recipient texts START themselves.
   res.json({ok:true,next:req.body.version===SINGLE_STEP_CONSENT_VERSION?"web-consent-recorded":"text-start",senderNumber:cfg.number});
  });
 router.all("/",(req,res)=>res.set("Allow","POST, OPTIONS").status(405).end());
 return router;
}
