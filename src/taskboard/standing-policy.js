export const DEFAULT_STARTING_KPI = 75;

export async function getStartingKpi(db) {
 const row=(await db.query("SELECT settings->>'startingKpi' AS value FROM legalflow.ppi_settings WHERE id=true")).rows[0];
 const value=row?.value == null ? NaN : Number(row.value);
 return Number.isFinite(value)&&value>=0&&value<=100 ? value : DEFAULT_STARTING_KPI;
}

export function standingState(base,adjustment,violations,lastActivity,days,now=Date.now(),startingKpi=DEFAULT_STARTING_KPI){
 const effectiveBase=base==null?startingKpi:Number(base);
 const score=Math.max(0,Math.min(100,Math.round((effectiveBase+Number(adjustment))*10)/10));
 const status=score<65?"Deactivated":violations>0?"Restricted":now-Number(new Date(lastActivity))>days*86400000?"Inactive":"Active";
 const color=score>=90?"#2563eb":score>=80?"#16834a":score>=74?"#b77900":score>=65?"#dc2626":"#171717";
 return {score,status,color,usingStartingKpi:base==null,startingKpi};
}
