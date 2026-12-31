import {randomUUID} from "node:crypto";
import {enqueuePush} from "../services/push.service.js";
const def=(category,label,title,template,variables=[],tone="info",push=false)=>({category,label,title,template,variables,tone,enabled:true,crew:true,office:false,push});
export const events={
 kpi_recovery:def("KPI","Daily KPI recovery","Daily KPI recovery","Good news! Your KPI has increased by {points} points through daily recovery. Keep up the good work!",["points"],"success"),
 kpi_adjustment:def("KPI","KPI adjustment","KPI score updated","Your KPI has been adjusted by {points} points. Reason: {reason}.",["points","reason"]),
 kpi_restriction:def("KPI","KPI restriction","Action required","A restriction has been recorded: {category}. {reason}. KPI deduction: {points} points. Please review the required items in your dashboard.",["category","reason","points"],"warning"),
 eta_submitted:def("Travel","ETA submitted","ETA received","Your estimated arrival time for {assignment} has been recorded: {eta}.",["assignment","eta"]),
 eta_updated:def("Travel","ETA updated","ETA updated","Your estimated arrival time for {assignment} is now {eta}.",["assignment","eta"]),
 arrival_early:def("Travel","Early arrival","Great job arriving early!","You arrived at {assignment} before your estimated arrival time. Thank you for being punctual.",["assignment"],"success"),
 arrival_on_time:def("Travel","On-time arrival","Arrival recorded","Your arrival at {assignment} was within the permitted ETA grace period. No KPI deduction is needed.",["assignment"],"success"),
 arrival_late:def("Travel","Late arrival","Arrival after ETA","You arrived at {assignment} about {minutes} minutes after your ETA. {reason}",["assignment","minutes","reason"],"warning"),
 missing_eta:def("Travel","Missing ETA","ETA reminder","Your arrival at {assignment} was recorded without an ETA. Please submit your ETA before arriving at your next service. {reason}",["assignment","reason"],"warning"),
 travel_return:def("Travel","Possible return to site","Travel update","A possible return to {assignment} was recorded. Management may review the GPS history.",["assignment"],"info"),
 travel_overdue:def("Travel","Overdue travel report","Travel report required","Your travel incident report is overdue. Please submit the report and contact your manager to clear the restriction.",[],"warning"),
 travel_review:def("Travel","Travel review","Travel review completed","Management reviewed your travel record. KPI deduction: {points} points. Reason: {reason}.",["points","reason"]),
 missing_eta_review:def("Travel","Missing ETA review","ETA review completed","Management reviewed your missing ETA. KPI deduction: {points} points. Reason: {reason}.",["points","reason"]),
 travel_incident:def("Travel","Incident submitted","Travel report received","Your travel incident report has been submitted for management review.",[]),
 assignment_new:def("Assignments","New assignment","New service assignment","You have been assigned to {assignment}. Open your assignments to review the details.",["assignment"],"info",true),
 assignment_updated:def("Assignments","Assignment updated","Service assignment updated","The details for {assignment} have been updated. Please review the latest information.",["assignment"]),
 assignment_linked:def("Assignments","Assignment linked to case","Service assignment updated","Your service {assignment} has been linked to a case.",["assignment"]),
 service_accepted:def("Assignments","Service accepted","Work accepted","Great work! Management accepted your work on {assignment}.",["assignment"],"success"),
 service_changes:def("Assignments","Service changes requested","Changes requested","Management requested changes to {assignment}. Feedback: {reason}.",["assignment","reason"],"warning"),
 attendance_approved:def("Attendance","Attendance approved","Attendance approved","Your attendance for {date} has been approved by management.",["date"],"success"),
 attendance_corrected:def("Attendance","Attendance corrected","Attendance updated","Management corrected your attendance record for {date}. Reason: {reason}. Please review the updated hours.",["date","reason"]),
 availability_approved:def("Availability","Availability approved","Availability approved","Your availability request for {date} was approved. {reason}",["date","reason"],"success"),
 availability_rejected:def("Availability","Availability rejected","Availability request declined","Your availability request for {date} was not approved. Reason: {reason}.",["date","reason"],"warning"),
 account_approved:def("Onboarding","Account approved","Welcome to RELMM!","Your account has been approved. Sign in to complete your onboarding.",[],"success"),
 onboarding_approved:def("Onboarding","Onboarding approved","Onboarding approved","Congratulations! Management approved your onboarding. You can now set your availability.",[],"success"),
 onboarding_item_approved:def("Onboarding","Requirement approved","Requirement approved","Management approved {item}. Open ONB | Onboarding to check your remaining requirements.",["item"],"success"),
 onboarding_reminder_1:def("Onboarding","First reminder","Onboarding reminder","Please finish your outstanding onboarding requirements. No points were deducted. The next reminder will deduct {next_kpi} KPI and {next_ppi} PPI points.",["next_kpi","next_ppi"],"info",true),
 onboarding_reminder_2:def("Onboarding","Second reminder","Onboarding warning","Your onboarding is overdue. This reminder applies a {kpi} KPI and {ppi} PPI point deduction. Please complete your requirements.",["kpi","ppi"],"warning",true),
 onboarding_reminder_3:def("Onboarding","Third reminder","Final onboarding warning","Your onboarding is still overdue. This reminder applies a {kpi} KPI and {ppi} PPI point deduction. The next reminder restricts work access.",["kpi","ppi"],"warning",true),
 onboarding_reminder_4:def("Onboarding","Fourth reminder","Onboarding access restricted","Your onboarding is overdue. This reminder applies a {kpi} KPI and {ppi} PPI point deduction. Work access is restricted until approval. Open ONB to resolve outstanding requirements.",["kpi","ppi"],"warning",true),
 onboarding_changes:def("Onboarding","Onboarding changes requested","Onboarding update required","Management requested changes to your onboarding. Feedback: {reason}.",["reason"],"warning"),
 ppi_score:{...def("PPI","PPI score changed","PPI score updated","Your PPI score changed by {points} points and is now {score}. Reason: {reason}.",["points","score","reason"]),enabled:false},
 ppi_approved:{...def("PPI","Approved PPI earnings","PPI earnings approved","Your approved attendance for {date} includes ${amount} in PPI earnings. Open your earnings dashboard for details.",["amount","date"],"success"),enabled:false},
 agreement_requested:def("Agreements","Signature requested","New agreement","An agreement is available for you to review and sign. Open DOC | Studio to continue.",[],"info",true),
 agreement_ready:def("Agreements","Your turn to sign","Your turn to sign","An agreement is ready for your signature. Open DOC | Studio to continue.",[],"info",true),
 agreement_completed:def("Agreements","Agreement completed","Agreement completed","Your signed agreement is available in DOC | Studio.",[],"success",true)
};
export const render=(template,values)=>template.replace(/\{([a-z_]+)\}/g,(_,key)=>String(values[key]??"").slice(0,2000)).trim();
export function validTemplate(template,allowed){return !/[{}]/.test(template.replace(/\{([a-z_]+)\}/g,(_,key)=>allowed.includes(key)?"":"{}"));}
export const formatDay=value=>new Date(value).toLocaleDateString("en-US",{timeZone:"America/New_York",year:"numeric",month:"long",day:"numeric"});
export const formatEta=value=>new Date(value).toLocaleString("en-US",{timeZone:"America/New_York",timeZoneName:"short"});
const row=async(db,sql,args)=> (await db.query(sql,args)).rows[0];
export async function listAutomatic(db){
 const configured=(await db.query("SELECT * FROM legalflow.connect_automatic_settings")).rows;
 return Object.entries(events).map(([event,defaults])=>({...defaults,...configured.find(x=>x.event===event),event}));
}
// Only call within a business transaction; savepoint isolates notification errors from business rules.
export async function automatic(db,event,key,member,values={},options={}){
 if(!member)return;
 const defaults=events[event];if(!defaults)throw Error("Unknown automatic event: "+event);
 const subject=await row(db,"SELECT id,name,role,status FROM legalflow.users WHERE id=$1 AND deleted_at IS NULL",[member]);
 if(!subject||subject.role!=="crew")return;
 const cfg={...defaults,...await row(db,"SELECT * FROM legalflow.connect_automatic_settings WHERE event=$1",[event])};
 const title=render(cfg.title,values).slice(0,120)||defaults.title;
 const body=render(cfg.template,values).slice(0,3500)||"Please review your RELMM dashboard.";
 const manager=cfg.office?await row(db,`SELECT u.id FROM legalflow.crew_profiles p JOIN legalflow.users u ON u.id=p.manager_id AND u.status='Active' AND u.deleted_at IS NULL AND u.role IN ('owner','manager') WHERE p.user_id=$1`,[member]):null;
 const officeAlreadyNotified=options.officeAlreadyNotified||options.officeRecipients?.includes(manager?.id);
 const targets=[{recipient:member,channel:"status",allowed:cfg.crew&&subject.status==="Active",why:subject.status!=="Active"?"Inactive account":"Crew delivery disabled"}];
 if(cfg.office)targets.push({recipient:manager?.id||member,channel:"office",allowed:!!manager&&!officeAlreadyNotified,why:officeAlreadyNotified?"Existing management alert preserved":"No active assigned manager"});
 for(const t of targets){
  const allowed=cfg.enabled&&t.allowed;
  const h=await row(db,`INSERT INTO legalflow.connect_automatic_history(event,event_key,subject_id,recipient_id,assignment_id,channel,title,body,status,detail,push_requested)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT(event,event_key,recipient_id,channel,subject_id) DO NOTHING RETURNING id`,
 [event,String(key),member,t.recipient,options.assignmentId??null,t.channel,title,body,allowed?"sent":"skipped",allowed?null:!cfg.enabled?"Event disabled":t.why,allowed&&cfg.push]);
  if(!h&&t.channel==="status")return; // A completed/skipped event is never replayed after settings change.
  if(!h||!allowed)continue;
  await db.query("SAVEPOINT automatic_delivery");
  try{
   let threadId=null,messageId=null;
   if(t.channel==="status"){
    const thread=await row(db,`INSERT INTO legalflow.connect_threads(kind,thread_key,subject_id) VALUES('status',$1,$2)
 ON CONFLICT(thread_key) DO UPDATE SET thread_key=EXCLUDED.thread_key RETURNING id`,["status:"+member,member]);
    threadId=thread.id;
    const m=await row(db,`INSERT INTO legalflow.connect_messages(thread_id,actor_id,client_id,author_role,body,automatic_title,automatic_tone,automatic_event)
 VALUES($1,NULL,$2,'system',$3,$4,$5,$6) RETURNING id`,[threadId,h.id,body,title,defaults.tone,event]);
    messageId=m.id;
   }else{
    await db.query("INSERT INTO legalflow.notifications(id,user_id,kind,text,link) VALUES($1,$2,'automatic-office',$3,$4)",[randomUUID(),t.recipient,subject.name+": "+title+" — "+body,"/task-board"]);
   }
   const pushKey=cfg.push?(t.channel==="status"&&options.pushKey?options.pushKey:"automatic:"+h.id):null;
   if(pushKey)await enqueuePush(db,[t.recipient],pushKey,{title,body:"Open RELMM to view the update.",channelId:t.channel==="status"&&options.pushChannelId?options.pushChannelId:"messages",data:t.channel==="status"&&options.pushData?options.pushData:threadId?{type:"connect",threadId}:options.assignmentId?{type:"assignment",assignmentId:options.assignmentId}:{type:"automatic"}});
   await db.query("UPDATE legalflow.connect_automatic_history SET message_id=$2,push_event_key=$3 WHERE id=$1",[h.id,messageId,pushKey]);
   await db.query("RELEASE SAVEPOINT automatic_delivery");
  }catch(error){
   await db.query("ROLLBACK TO SAVEPOINT automatic_delivery");
   await db.query("RELEASE SAVEPOINT automatic_delivery");
   await db.query("UPDATE legalflow.connect_automatic_history SET status='failed',detail='Delivery could not be recorded',push_requested=false WHERE id=$1",[h.id]);
   console.error("Automatic message delivery failed",event,error.code||error.name);
  }
 }
}

// Keep the existing agreement push for non-crew signers; crew uses the configurable event.
export async function automaticAgreement(db,event,key,ids,legacyPush){
 const others=[];
 for(const member of new Set(ids.filter(Boolean))){
  const u=await row(db,"SELECT role FROM legalflow.users WHERE id=$1",[member]);
  if(u?.role==="crew")await automatic(db,event,key,member,{}, {pushKey:key,pushData:legacyPush.data,pushChannelId:legacyPush.channelId});
  else others.push(member);
 }
 if(others.length)await enqueuePush(db,others,key,legacyPush);
}
