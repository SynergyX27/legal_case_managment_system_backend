import { summary } from "./field-reports.js";
import { standingState, getStartingKpi } from "./standing-policy.js";
import { z } from "zod";
import { pool } from "../config/database.js";
import { assert } from "../utils/errors.js";
import { can } from "../services/access.service.js";

// Office-only aggregates. Each query scopes records to the manager's own crew
// or assignments; no GPS coordinates or private message content are returned.
export function insightRoutes(router) {
  router.get("/insights", async (req, res) => {
    const u = req.user;
    assert(["owner", "manager"].includes(u.role) && can(u, "reports.export"), 403, "Report access unavailable.");
    const { start, end, section } = z.object({
      start: z.string().date(), end: z.string().date(), section: z.enum(["overview","services","crew","violations","attendance","gps","productivity","profitability"]).default("overview"),
    }).refine(x => x.end > x.start && Date.parse(x.end)-Date.parse(x.start)<=366*86400000,
      "Choose a range up to 366 days.").parse(req.query);
    const args = [u.role === "owner", u.id, start, end];
    const { rows: people } = await pool.query(`
      WITH people AS (
        SELECT p.user_id,u.name,s.rank,s.adjustment FROM legalflow.crew_profiles p
        JOIN legalflow.users u ON u.id=p.user_id
        LEFT JOIN legalflow.crew_standing s ON s.member=p.user_id
        WHERE u.deleted_at IS NULL AND ($1 OR p.manager_id=$2)
      ), jobs AS (
        SELECT tc.user_id,count(DISTINCT a.id)::int AS assignments,
          count(DISTINCT a.id) FILTER(WHERE a.data->>'status'='Completed')::int AS completed
        FROM legalflow.task_crew tc JOIN legalflow.task_assignments a ON a.id=tc.assignment_id
        LEFT JOIN legalflow.cases c ON c.id=a.case_id
        WHERE ($1 OR coalesce(c.manager_id,a.standalone_manager_id)=$2)
          AND a.data->>'status'<>'Cancelled' AND a.data->>'date'>=$3::date::text AND a.data->>'date'<$4::date::text
        GROUP BY tc.user_id
      ), shifts AS (
        SELECT user_id,count(*)::int AS shifts,
          count(*) FILTER(WHERE status='Pending')::int AS pending,
          count(*) FILTER(WHERE status='Approved')::int AS approved,
          sum(extract(epoch FROM (least(coalesce(ended_at,now()),$4::date::timestamptz)-greatest(started_at,$3::date::timestamptz))))/3600 AS hours
        FROM legalflow.task_time WHERE assignment_id IS NULL AND started_at<$4::date
          AND coalesce(ended_at,now())>$3::date
        GROUP BY user_id
      ), drives AS (
        SELECT user_id,count(*)::int AS drives,
          sum(extract(epoch FROM (coalesce(ended_at,now())-started_at)))/60 AS drive_minutes
        FROM legalflow.field_drives WHERE started_at >= $3::date AND started_at < $4::date GROUP BY user_id
      ), violations AS (
        SELECT member,count(*)::int AS violations,
          count(*) FILTER(WHERE resolved_at IS NULL)::int AS open_violations,
          sum(amount) AS violation_points
        FROM legalflow.crew_standing_events WHERE kind='violation' AND created_at >= $3::date AND created_at < $4::date GROUP BY member
      )
      SELECT p.user_id AS id,p.name,p.rank,coalesce(p.adjustment,0) AS adjustment,
        coalesce(j.assignments,0) AS assignments,coalesce(j.completed,0) AS completed,
        coalesce(s.shifts,0) AS shifts,coalesce(s.pending,0) AS pending,coalesce(s.approved,0) AS approved,
        coalesce(s.hours,0) AS hours,coalesce(d.drives,0) AS drives,coalesce(d.drive_minutes,0) AS drive_minutes,
        coalesce(v.violations,0) AS violations,coalesce(v.open_violations,0) AS open_violations,
        coalesce(v.violation_points,0) AS violation_points
      FROM people p LEFT JOIN jobs j ON j.user_id=p.user_id LEFT JOIN shifts s ON s.user_id=p.user_id
      LEFT JOIN drives d ON d.user_id=p.user_id LEFT JOIN violations v ON v.member=p.user_id ORDER BY p.name,p.user_id
    `, args);
    const { rows: violations } = await pool.query(`
      SELECT e.category,count(*)::int AS count FROM legalflow.crew_standing_events e
      JOIN legalflow.crew_profiles p ON p.user_id=e.member JOIN legalflow.users u ON u.id=p.user_id
      WHERE u.deleted_at IS NULL AND ($1 OR p.manager_id=$2) AND e.kind='violation'
        AND e.created_at >= $3::date AND e.created_at < $4::date GROUP BY e.category ORDER BY count(*) DESC
    `, args);
    let profitability = [];
    if (section === "profitability") {
      const result = await pool.query(`
        SELECT g.id,g.name,count(f.day)::int AS days,sum(f.revenue) AS revenue,
          sum(f.supplies) AS supplies,sum(f.other) AS other
        FROM legalflow.crew_groups g LEFT JOIN legalflow.field_costs f
          ON f.group_id=g.id AND f.day >= $3::date AND f.day < $4::date
        WHERE ($1 OR g.manager_id=$2) GROUP BY g.id,g.name ORDER BY g.name
      `,args);
      profitability=result.rows;
    }
    if (section === "crew") {
      // The standing KPI uses a rolling 30-day window, independent of report dates.
      const now = new Date(), since = new Date(+now - 30 * 86400000);
      const startingKpi=await getStartingKpi(pool);
      const { rows: settings } = await pool.query(`
        SELECT p.user_id,s.adjustment,s.rank,s.last_activity,s.inactivity_days,
          p.data->>'performance' AS legacy,
          (SELECT count(*)::int FROM legalflow.crew_standing_events e WHERE e.member=p.user_id AND e.kind='violation' AND e.resolved_at IS NULL) AS open
        FROM legalflow.crew_profiles p JOIN legalflow.users u ON u.id=p.user_id
        LEFT JOIN legalflow.crew_standing s ON s.member=p.user_id
        WHERE u.deleted_at IS NULL AND ($1 OR p.manager_id=$2)
      `, [u.role === "owner", u.id]);
      for (let i=0;i<settings.length;i+=4) {
        await Promise.all(settings.slice(i,i+4).map(async p => {
          const report = await summary(p.user_id,since,now);
          const state = standingState(report.kpi.score,Number(p.adjustment||0)+(Number(p.legacy)||0),p.open,p.last_activity||now,p.inactivity_days||30,+now,startingKpi);
          const person = people.find(x=>x.id===p.user_id);
          if (person) Object.assign(person,{score:state.score,status:state.status});
        }));
      }
    }
    res.set("Cache-Control","private, no-store").json({people,violations,profitability,start,end});
  });
}
