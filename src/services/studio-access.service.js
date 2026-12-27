import {assert} from "../utils/errors.js";
export const workspaceScope=(user,alias="w",start=1)=>({sql:"($"+start+"::boolean OR NOT "+alias+".restricted OR "+alias+".created_by=$"+(start+1)+" OR EXISTS(SELECT 1 FROM legalflow.studio_workspace_members m WHERE m.workspace_id="+alias+".id AND m.user_id=$"+(start+1)+"))",values:[user.role==="owner",user.id]});
export async function accessibleWorkspace(db,user,wid){
 const scope=workspaceScope(user);const row=(await db.query("SELECT w.id,w.created_by,w.restricted,w.retention_days FROM legalflow.studio_workspaces w WHERE "+scope.sql+" AND w.id=$3",[...scope.values,wid])).rows[0];assert(row,404,"Workspace not found.");return row;
}
export async function accessibleEnvelope(db,user,eid){
 const row=(await db.query("SELECT workspace_id FROM legalflow.studio_envelopes WHERE id=$1",[eid])).rows[0];assert(row,404,"Agreement not found.");await accessibleWorkspace(db,user,row.workspace_id);return row;
}
