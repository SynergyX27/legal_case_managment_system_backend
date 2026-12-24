import {randomUUID} from "node:crypto";
// A lease allows another instance to recover work after a restart.
export function startPushWorker(pool){
 let running=false,stopped=false,current=Promise.resolve();
 const headers={"Content-Type":"application/json",...(process.env.EXPO_ACCESS_TOKEN?{Authorization:"Bearer "+process.env.EXPO_ACCESS_TOKEN}:{})};
 async function post(url,body){
  const r=await fetch(url,{method:"POST",headers,body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});
  if(!r.ok){const e=new Error("Expo HTTP "+r.status);e.permanent=r.status>=400&&r.status<500&&r.status!==429;throw e;}
  return (await r.json()).data;
 }
 async function processOne(){
  const lease=randomUUID();
  const row=(await pool.query(`UPDATE legalflow.push_outbox SET lease_until=now()+interval '90 seconds',last_error=$1
   WHERE id=(SELECT id FROM legalflow.push_outbox WHERE state IN ('pending','receipt') AND next_at<=now()
    AND (lease_until IS NULL OR lease_until<now()) ORDER BY next_at FOR UPDATE SKIP LOCKED LIMIT 1)
   RETURNING *`,[lease])).rows[0];
  if(!row)return false;
  async function finish(state,error=null,delay=0,ticket=null,attempts=row.attempts){
   await pool.query(`UPDATE legalflow.push_outbox SET state=$2,last_error=$3,next_at=now()+($4::int * interval '1 second'),
    ticket_id=coalesce($5,ticket_id),attempts=$6,lease_until=NULL WHERE id=$1 AND last_error=$7`,
    [row.id,state,error,delay,ticket,attempts,lease]);
  }
  async function disable(){
   await pool.query("UPDATE legalflow.push_devices SET active=false,updated_at=now() WHERE id=$1 AND user_id=$2",[row.device_id,row.user_id]);
  }
  try{
   const device=(await pool.query(`SELECT d.token FROM legalflow.push_devices d JOIN legalflow.users u ON u.id=d.user_id
    JOIN legalflow.mobile_sessions s ON s.id=d.session_id AND s.user_id=d.user_id AND s.expires_at>now()
    WHERE d.id=$1 AND d.user_id=$2 AND d.active AND u.status='Active' AND u.deleted_at IS NULL`,[row.device_id,row.user_id])).rows[0];
   if(!device){await finish("failed","Device no longer active");return true;}
   if(row.state==="pending"){
    const tickets=await post("https://exp.host/--/api/v2/push/send",[{to:device.token,...row.payload,priority:"high"}]);
    const ticket=Array.isArray(tickets)?tickets[0]:tickets;
    if(ticket?.status==="ok"&&ticket.id){await finish("receipt",null,900,ticket.id,row.attempts+1);}
    else {
     const code=ticket?.details?.error||"Invalid push ticket";
     if(code==="DeviceNotRegistered")await disable();
     if(code==="MessageRateExceeded"&&row.attempts<5)await finish("pending",code,60,null,row.attempts+1);
     else await finish("failed",code);
    }
   }else{
    const receipts=await post("https://exp.host/--/api/v2/push/getReceipts",{ids:[row.ticket_id]});
    const receipt=receipts?.[row.ticket_id];
    if(receipt?.status==="ok")await finish("done");
    else if(receipt?.status==="error"){
     const code=receipt.details?.error||"Receipt error";
     if(code==="DeviceNotRegistered")await disable();
     await finish("failed",code);
    }else if(Date.now()-new Date(row.created_at)<24*3600000)await finish("receipt","Receipt not ready",300);
    else await finish("failed","Receipt expired");
   }
  }catch(e){
   const attempts=row.attempts+1;
   if(e.permanent||attempts>8)await finish("failed",String(e.message).slice(0,200));
   else await finish(row.state,String(e.message).slice(0,200),Math.min(900,15*2**attempts),null,attempts);
  }
  return true;
 }
 function tick(){
  if(running||stopped)return;
  running=true;
  current=(async()=>{try{for(let i=0;i<50&&!stopped;i++)if(!await processOne())break;}
   catch(e){console.error("Push worker unavailable",e.message);}finally{running=false;}})();
 }
 const timer=setInterval(tick,5000);timer.unref();tick();
 return {async stop(){stopped=true;clearInterval(timer);await current;}};
}
