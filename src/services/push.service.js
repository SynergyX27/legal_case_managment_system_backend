import {randomUUID} from "node:crypto";
import {z} from "zod";
export const expoToken=z.string().max(255).regex(/^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]+\]$/);
export const registration=z.object({token:expoToken,platform:z.enum(["android","ios"])});
export async function registerDevice(db,userId,sessionId,{token,platform}){
 await db.query(`INSERT INTO legalflow.push_devices(id,user_id,session_id,token,platform) VALUES($1,$2,$5,$3,$4)
 ON CONFLICT(token) DO UPDATE SET user_id=excluded.user_id,session_id=excluded.session_id,platform=excluded.platform,active=true,updated_at=now()`,
 [randomUUID(),userId,token,platform,sessionId]);
}
export async function unregisterDevice(db,userId,token){
 await db.query("UPDATE legalflow.push_devices SET active=false,updated_at=now() WHERE user_id=$1 AND token=$2",[userId,token]);
}
// Called inside the same transaction as the business event. No network calls here.
export async function enqueuePush(db,users,eventKey,{title,body,data,channelId}){
 const ids=[...new Set(users.filter(Boolean))];
 if(!ids.length)return;
 await db.query(`INSERT INTO legalflow.push_outbox(id,device_id,user_id,event_key,payload)
 SELECT gen_random_uuid()::text,d.id,d.user_id,$2,$3::jsonb FROM legalflow.push_devices d
 JOIN legalflow.users u ON u.id=d.user_id WHERE d.user_id=ANY($1::text[]) AND d.active
 AND u.status='Active' AND u.deleted_at IS NULL
 ON CONFLICT(device_id,event_key) DO NOTHING`,[ids,eventKey,JSON.stringify({title,body,data,channelId})]);
}
