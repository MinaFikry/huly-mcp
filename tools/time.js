/**
 * Time tracking: log time on issues and list time reports (timesheets).
 */
import { z } from 'zod'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const tracker = require('@hcengineering/tracker').default
const { SortingOrder } = require('@hcengineering/core')

const MAX_HOURS_PER_ENTRY = 24
const DAY_MS = 24 * 60 * 60 * 1000

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

/** Parse a YYYY-MM-DD date (UTC midnight) to epoch ms; throws on anything else. */
export function parseDate(value, field) {
  const ms = ISO_DATE.test(value) ? Date.parse(`${value}T00:00:00Z`) : NaN
  if (Number.isNaN(ms)) throw new Error(`Invalid ${field} '${value}', expected YYYY-MM-DD like 2026-11-26`)
  return ms
}

const round2 = (n) => Math.round(n * 100) / 100

/** Sum report hours per key. */
function totalsBy(rows, key) {
  const totals = {}
  for (const r of rows) totals[r[key]] = round2((totals[r[key]] ?? 0) + r.hours)
  return totals
}

export function registerTimeTools(server, ctx) {
  const { client, ok, guard, getProject, getIssue, resolvePerson, issueRefs, personName } = ctx

  server.tool(
    'log_time',
    'Log time spent on an issue (creates a time report, like "Add time" in Huly). Defaults to you and today.',
    {
      project: z.string(),
      identifier: z.string(),
      hours: z.number().positive().max(MAX_HOURS_PER_ENTRY).describe('Hours spent, e.g. 1.5 for 1h30m'),
      date: z.string().optional().describe('Day the work was done, YYYY-MM-DD (default: now)'),
      person: z.string().optional().describe('Name of who did the work (default: you)'),
      description: z.string().max(2000).optional(),
    },
    guard(async ({ project, identifier, hours, date, person, description }) => {
      const proj = await getProject(project)
      const issue = await getIssue(proj, identifier)
      const employee = await resolvePerson(person)
      const when = date === undefined ? Date.now() : parseDate(date, 'date')
      const id = await client.addCollection(
        tracker.class.TimeSpendReport, issue.space, issue._id, tracker.class.Issue, 'reports',
        { employee: employee._id, date: when, value: hours, description: description ?? '' }
      )
      // the report is already written — never fail (and invite a double-log retry) after this point
      const updated = await client.findOne(tracker.class.Issue, { _id: issue._id }).catch(() => undefined)
      return ok({
        identifier,
        logged: hours,
        person: employee.name,
        date: new Date(when).toISOString().slice(0, 10),
        issueReportedTime: updated?.reportedTime ?? null,
        _id: id,
      })
    })
  )

  server.tool(
    'list_time_reports',
    'List time reports (timesheet) filtered by project, issue, person and/or date range, with totals per person and issue.',
    {
      project: z.string().optional(),
      identifier: z.string().optional().describe('Issue identifier; requires project'),
      person: z.string().optional().describe('Name filter; use "me" for yourself'),
      from: z.string().optional().describe('Start date inclusive, YYYY-MM-DD (UTC days)'),
      to: z.string().optional().describe('End date inclusive, YYYY-MM-DD (UTC days)'),
      limit: z.number().int().positive().max(1000).default(200),
    },
    guard(async ({ project, identifier, person, from, to, limit }) => {
      if (identifier !== undefined && project === undefined) throw new Error('identifier requires project')
      const query = {}
      if (project !== undefined) {
        const proj = await getProject(project)
        query.space = proj._id
        if (identifier !== undefined) query.attachedTo = (await getIssue(proj, identifier))._id
      }
      if (person !== undefined) query.employee = (await resolvePerson(person === 'me' ? undefined : person))._id
      if (from !== undefined && to !== undefined && parseDate(from, 'from') > parseDate(to, 'to')) {
        throw new Error(`'from' (${from}) is after 'to' (${to})`)
      }
      if (from !== undefined || to !== undefined) {
        query.date = {
          ...(from !== undefined ? { $gte: parseDate(from, 'from') } : {}),
          // inclusive end: include the whole "to" day
          ...(to !== undefined ? { $lt: parseDate(to, 'to') + DAY_MS } : {}),
        }
      }
      const reports = await client.findAll(tracker.class.TimeSpendReport, query, {
        limit, sort: { date: SortingOrder.Descending }, total: true,
      })
      const refs = await issueRefs(reports.map((r) => r.attachedTo))
      const rows = []
      for (const r of reports) {
        rows.push({
          date: new Date(r.date).toISOString().slice(0, 10),
          hours: r.value,
          person: await personName(r.employee),
          issue: refs.get(r.attachedTo)?.identifier ?? r.attachedTo,
          title: refs.get(r.attachedTo)?.title ?? null,
          description: r.description || undefined,
          _id: r._id,
        })
      }
      return ok({
        count: rows.length,
        totalMatching: reports.total,
        // totals cover only the returned rows; raise limit when truncated
        truncated: reports.total > rows.length,
        totalHours: round2(rows.reduce((s, r) => s + r.hours, 0)),
        byPerson: totalsBy(rows, 'person'),
        byIssue: totalsBy(rows, 'issue'),
        reports: rows,
      })
    })
  )
}
