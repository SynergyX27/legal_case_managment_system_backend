export const defaults={
 startingKpi:75, timezone:"America/New_York", multiplier:[2,1.75,1.5,1.25], rob:[0.10,0.15,0.20],
 thresholdOverride:null, increment:1, rounding:"proportional", dailyHours:8, weeklyHours:40, fraction:1,
 points:{accept30:15,accept60:7,accept120:0,arrivalOnTime:5,arrivalLate:-5,dutySubmitted:0,reviewAccepted:10,reviewChanges:-10,missingPhotos:-10,violation:-10},
 dutyPoints:{"SET-1":2,"SET-2":2,TRA:2,VAL:2,LOC:2},
 kpiAccept:[5,2,-1], bonusEnabled:false
};
export function threshold(kpi,multipliers=defaults.multiplier){
 if(kpi==null||!Number.isFinite(Number(kpi))||Number(kpi)<65)return null;
 const k=Number(kpi), band=k>=80?0:k>=75?1:k>=70?2:3;
 return Math.round((100-k)*Number(multipliers[band])*100)/100;
}
export function incentive(score,kpi,rank,s){
 const t=threshold(kpi,s.multiplier)===null?null:(s.thresholdOverride??threshold(kpi,s.multiplier));
 if(t===null||!["C1","C2","C3"].includes(rank))return {threshold:t,rate:0};
 let units=Math.max(0,Number(score)-t)/s.increment;
 if(s.rounding==="whole")units=Math.floor(units+1e-9);
 return {threshold:t,rate:Math.round(units*s.rob[Number(rank[1])-1]*10000)/10000};
}
// Union overlapping attendance intervals and subtract breaks without double counting.
export function overlapSeconds(intervals,breaks,start,end){
 const points=[];
 const add=(list,type)=>{for(const [a,b] of list){const x=Math.max(start,+new Date(a)),y=Math.min(end,+new Date(b));if(y>x)points.push([x,type,1],[y,type,-1]);}};
 add(intervals,0);add(breaks,1);points.sort((a,b)=>a[0]-b[0]);
 let work=0,br=0,last=start,total=0;
 for(const [at,type,d] of points){if(work&&!br)total+=at-last;if(type===0)work+=d;else br+=d;last=at;}
 return total/1000;
}
export function eligibleSeconds(worked,dayUsed,weekUsed,s){
 return Math.max(0,Math.min(worked*s.fraction,Math.min(s.dailyHours,12)*3600*s.fraction-dayUsed,s.weeklyHours*3600-weekUsed));
}
export function bonusRate(avg){
 if(avg==null)return 0;
 const n=avg/20;return n>=4.5?.15:n>=3.5?.10:n>=2.5?.05:n>=1.5?.02:0;
}
