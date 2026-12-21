export function latePoints(seconds,grace=5,max=5){
 const minutes=Math.max(0,seconds/60-grace);
 return minutes<=0?0:Math.min(max,minutes<=10?2:minutes<=25?3:minutes<=40?4:5);
}
