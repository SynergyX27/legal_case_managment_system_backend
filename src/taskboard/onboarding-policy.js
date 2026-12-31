// Only new enrollments use escalation. Legacy onboarding continues unchanged.
export async function onboardingAccess(db,member){
 const row=(await db.query("SELECT mode,stage,completed_at FROM legalflow.onboarding_enrollments WHERE member=$1",[member])).rows[0];
 if(row)return {modern:true,blocked:!row.completed_at&&row.mode==="automatic"&&row.stage===4,
  color:row.completed_at||row.mode==="manual"||row.stage<2?"Green":row.stage<4?"Yellow":"Red"};
 const legacy=(await db.query("SELECT status FROM legalflow.crew_onboarding WHERE member=$1",[member])).rows[0];
 return {modern:false,blocked:!!legacy&&legacy.status!=="Completed",color:legacy&&legacy.status!=="Completed"?"Red":"Green"};
}
