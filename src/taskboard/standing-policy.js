export function standingState(base,adjustment,violations,lastActivity,days,now=Date.now()){
 const score=base==null?null:Math.max(0,Math.min(100,Math.round((base+Number(adjustment))*10)/10));
 const status=score!==null&&score<65?"Deactivated":violations>0?"Restricted":now-Number(new Date(lastActivity))>days*86400000?"Inactive":"Active";
 const color=score==null?"#64748b":score>=90?"#2563eb":score>=80?"#16834a":score>=74?"#b77900":score>=65?"#dc2626":"#171717";
 return {score,status,color};
}
