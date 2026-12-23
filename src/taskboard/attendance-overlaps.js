// Keep the displayed conflicts and the approval guard on the same interval rule.
// Adjacent records are allowed. Open records extend to the current time.
export const dayOverlapPredicate = (other, current) => `
  ${other}.user_id=${current}.user_id
  AND ${other}.assignment_id IS NULL
  AND ${other}.id<>${current}.id
  AND ${other}.started_at<COALESCE(${current}.ended_at,now())
  AND COALESCE(${other}.ended_at,now())>${current}.started_at`;

export const dayOverlapDetails = current => `CASE WHEN ${current}.assignment_id IS NULL THEN
  coalesce((SELECT json_agg(json_build_object('id',o.id,'start',o.started_at,
    'end',o.ended_at,'status',o.status,'breaks',o.breaks) ORDER BY o.started_at)
    FROM legalflow.task_time o WHERE ${dayOverlapPredicate("o",current)}),'[]'::json)
  ELSE '[]'::json END`;
