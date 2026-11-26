/**
 * Project report: status breakdown, workload per person, overdue and blocked issues,
 * milestone progress and hours logged over a period.
 */
import { z } from 'zod'
import { createRequire } from 'node:module'
import { parseDate } from './time.js'
import { closedStatusIds } from './me.js'

const require = createRequire(import.meta.url)
const tracker = require('@hcengineering/tracker').default

const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_PERIOD_DAYS = 30
const MAX_ISSUES = 5000
const MAX_LIST = 25

const round2 = (n) => Math.round(n * 100) / 100
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10)

/** Count items per key (async key function allowed). */
async function countBy(items, keyFn) {
  const counts = {}
  for (const item of items) {
    const key = (await keyFn(item)) ?? 'Unassigned'
    counts[key] = (counts[key] ?? 0) + 1
  }
  return counts
}

export function registerReportTools(server, ctx) {
  const { client, ok, guard, getProject, personName, statusLabel, issueRefs } = ctx

  server.tool(
    'project_report',
    'Project health report: open/closed counts, issues per status and per assignee, overdue and blocked issues, ' +
      `milestone progress, issues created and hours logged in a period (default last ${DEFAULT_PERIOD_DAYS} days, UTC).`,
    {
      project: z.string(),
      from: z.string().optional().describe('Period start, YYYY-MM-DD'),
      to: z.string().optional().describe('Period end inclusive, YYYY-MM-DD'),
    },
    guard(async ({ project, from, to }) => {
      const proj = await getProject(project)
      const today = Math.floor(Date.now() / DAY_MS) * DAY_MS
      const end = to === undefined ? today + DAY_MS : parseDate(to, 'to') + DAY_MS
      const start = from === undefined ? end - DEFAULT_PERIOD_DAYS * DAY_MS : parseDate(from, 'from')
      if (start >= end) throw new Error(`'from' must be before 'to'`)

      const [issues, closed, reports, milestones] = await Promise.all([
        client.findAll(tracker.class.Issue, { space: proj._id }, { limit: MAX_ISSUES, total: true }),
        closedStatusIds(client),
        client.findAll(tracker.class.TimeSpendReport, { space: proj._id, date: { $gte: start, $lt: end } }),
        client.findAll(tracker.class.Milestone, { space: proj._id }),
      ])
      const closedSet = new Set(closed)
      const open = issues.filter((i) => !closedSet.has(i.status))
      const openIds = new Set(open.map((i) => i._id))

      const overdue = open.filter((i) => i.dueDate != null && i.dueDate < today)
        .sort((a, b) => a.dueDate - b.dueDate)
      // blocked = open and waiting on at least one blocker that is still open
      const blocked = open.filter((i) => (i.blockedBy ?? []).some((b) => openIds.has(b._id)))
      const refs = await issueRefs(blocked.flatMap((i) => i.blockedBy.map((b) => b._id)))

      const hoursByPerson = {}
      for (const r of reports) {
        const name = await personName(r.employee)
        hoursByPerson[name] = round2((hoursByPerson[name] ?? 0) + r.value)
      }

      const milestoneRows = milestones.map((m) => {
        const inMs = issues.filter((i) => i.milestone === m._id)
        const done = inMs.filter((i) => closedSet.has(i.status)).length
        return {
          milestone: m.label,
          targetDate: m.targetDate ? isoDay(m.targetDate) : null,
          issues: inMs.length,
          done,
          progress: inMs.length > 0 ? `${Math.round((done / inMs.length) * 100)}%` : null,
        }
      }).filter((m) => m.issues > 0)

      return ok({
        project,
        period: { from: isoDay(start), to: isoDay(end - DAY_MS) },
        truncated: issues.total > issues.length,
        totals: { issues: issues.length, open: open.length, closed: issues.length - open.length },
        openByStatus: await countBy(open, (i) => statusLabel(i.status)),
        openByAssignee: await countBy(open, (i) => personName(i.assignee)),
        overdue: {
          count: overdue.length,
          issues: await Promise.all(overdue.slice(0, MAX_LIST).map(async (i) => ({
            issue: i.identifier, title: i.title, dueDate: isoDay(i.dueDate), assignee: await personName(i.assignee),
          }))),
        },
        blocked: {
          count: blocked.length,
          issues: await Promise.all(blocked.slice(0, MAX_LIST).map(async (i) => ({
            issue: i.identifier,
            title: i.title,
            assignee: await personName(i.assignee),
            blockedBy: i.blockedBy.filter((b) => openIds.has(b._id)).map((b) => refs.get(b._id)?.identifier ?? b._id),
          }))),
        },
        milestones: milestoneRows,
        period_activity: {
          issuesCreated: issues.filter((i) => i.createdOn >= start && i.createdOn < end).length,
          hoursLogged: round2(reports.reduce((s, r) => s + r.value, 0)),
          hoursByPerson,
        },
      })
    })
  )
}
