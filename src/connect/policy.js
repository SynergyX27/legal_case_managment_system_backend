// Pure authorization rules; caller obtains verified membership/status from DB.
export const officeRole = user => ["owner","manager","staff"].includes(user.role);
export const boardAdmin = user => user.role === "owner" || (user.role==="manager" && user.permissions?.["connect.manage"] === true);
export const closedStatus = status => ["Completed","Cancelled"].includes(status);
export function access(user, context) {
  const {thread:t,board,staff=false,subjectMember=false,assigned=false,
    closedMember=false,peerAssigned=false,assignmentOffice=false,officeCanSend=false,assignmentStatus,assignmentExists=true}=context;
  if (t.kind === "status") return {read:t.subject_id===user.id,send:false};
  if (t.kind === "board") {
    const asStaff=officeRole(user)&&(user.role==="owner"||staff);
    const asParticipant=t.subject_id===user.id&&subjectMember&&
      ((board?.kind==="crew"&&user.role==="crew")||(board?.kind==="customer"&&user.role==="customer"));
    const read=!!board&&(asStaff||asParticipant);
    return {read,send:read&&subjectMember&&!board.archived_at&&(asStaff||(asParticipant&&board.direction==="two_way"))};
  }
  if(t.kind==="site" && assignmentOffice) return {read:true,send:officeCanSend && assignmentExists && !t.closed_at && !closedStatus(assignmentStatus)};
  if (!["site","walkie"].includes(t.kind)||user.role!=="crew") return {read:false,send:false};
  const closed=!!t.closed_at||closedStatus(assignmentStatus)||!assignmentExists;
  const isPeer=t.kind==="site"||[t.peer_a,t.peer_b].includes(user.id);
  const read=isPeer&&(closed?closedMember:assigned);
  return {read,send:read&&!closed&&(t.kind==="site"||peerAssigned)};
}
export function publishedIdentity({kind,actorId,actorName,actorRole,viewerId}) {
  const own=actorId===viewerId;
  if(kind==="status")return {authorName:"RELMM",own:false};
  if(kind==="board"&&["owner","manager","staff"].includes(actorRole))
    return {authorName:"Compliance",own};
  return {authorName:actorName||"Former participant",own};
}
export function walkieKey(assignment,a,b){
  if(a===b)throw Error("Choose another crew member");
  return "walkie:"+JSON.stringify([assignment,...[a,b].sort()]);
}
