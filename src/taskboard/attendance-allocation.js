// Allocate each ledger interval once, using the same union-of-work minus breaks
// rule as the PPI ledger. Prefer approved records if legacy records overlap.
export function allocateAttendance(slots,records){
 const result=new Map(records.map(r=>[r.id,{base:0,incentive:0,approvedBase:0,approvedIncentive:0,worked:0}]));
 const toMs=v=>+new Date(v);
 const spans=records.map(r=>({id:r.id,start:toMs(r.started_at),end:r.ended_at?toMs(r.ended_at):Date.now(),approved:r.status==="Approved"}))
  .sort((a,b)=>Number(b.approved)-Number(a.approved)||a.start-b.start||a.id.localeCompare(b.id));
 const breaks=records.flatMap(r=>[...(r.breaks||[]).filter(b=>b.start&&b.end).map(b=>[toMs(b.start),toMs(b.end)]),
  ...(r.break_started_at?[[toMs(r.break_started_at),r.ended_at?toMs(r.ended_at):Date.now()]]:[])]);
 for(const slot of slots){
  const a=toMs(slot.slot_start),b=toMs(slot.slot_end);
  const active=spans.filter(r=>r.start<b&&r.end>a);
  if(!active.length)continue;
  const pauses=breaks.filter(([x,y])=>x<b&&y>a);
  const cuts=[...new Set([a,b,...active.flatMap(r=>[Math.max(a,r.start),Math.min(b,r.end)]),
   ...pauses.flatMap(([x,y])=>[Math.max(a,x),Math.min(b,y)])])].sort((x,y)=>x-y);
  const seconds=new Map();
  for(let i=1;i<cuts.length;i++){
   const x=cuts[i-1],y=cuts[i];if(y<=x||pauses.some(([p,q])=>p<y&&q>x))continue;
   const owner=active.find(r=>r.start<y&&r.end>x);if(owner)seconds.set(owner.id,(seconds.get(owner.id)||0)+(y-x)/1000);
  }
  const total=[...seconds.values()].reduce((n,v)=>n+v,0);
  if(!total)continue;
  for(const [id,secs] of seconds){
   const item=result.get(id),fraction=secs/total;
   item.worked+=Number(slot.worked_seconds)*fraction;
   item.base+=Number(slot.base_amount)*fraction;
   item.incentive+=Number(slot.incentive_amount)*fraction;
   if(slot.approved){item.approvedBase+=Number(slot.base_amount)*fraction;item.approvedIncentive+=Number(slot.incentive_amount)*fraction;}
  }
 }
 return result;
}
