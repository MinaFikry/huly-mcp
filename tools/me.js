/**
 * Personal views: issues assigned to someone, and a one-call "my day" overview
 * (open issues, to-dos, inbox, time logged).
 */
import { z } from 'zod'
import { createRequire } from 'node:module'
import { todoRows } from './todos.js'
import { notificationRows } from './notifications.js'

const require = createRequire(import.meta.url)
const tracker = require('@hcengineering/tracker').default
const task = require('@hcengineering/task').default
const time = require('@hcengineering/time').default
const notification = require('@hcengineering/notification').default
const { SortingOrder } = require('@hcengineering/core')

const DAY_MS = 24 * 60 * 60 * 1000
const CLOSED_CATEGORIES = [task.statusCategory.Won, task.statusCategory.Lost]

const round2 = (n) => Math.round(n * 100) / 100
const utcDayStart = (ms) => Math.floor(ms / DAY_MS) * DAY_MS
/** Monday 00:00 UTC of the week containing ms. */
const utcWeekStart = (ms) => utcDayStart(ms) - ((new Date(ms).getUTCDay() + 6) % 7) * DAY_MS

/** Count rows per key value. */
const countBy = (rows, key) => rows.reduce((acc, r) => ({ ...acc, [r[key]]: (acc[r[key]] ?? 0) + 1 }), {})

let closedStatusPromise
/** Ids of statuses in a Done / Canceled category (custom statuses included). */
export function closedStatusIds(client) {
  closedStatusPromise ??= client.findAll(tracker.class.IssueStatus, { category: { $in: CLOSED_CATEGORIES } })
    .then((sts) => sts.map((s) => s._id))
    .catch((e) => { closedStatusPromise = undefined; throw e })
  return closedStatusPromise
}

/** Assigned issues for a person, newest activity first. */
async function assignedIssues(ctx, person, { status = 'open', project, limit }) {
  const query = { assignee: person._id }
  if (status !== 'all') {
    const closed = await closedStatusIds(ctx.client)
    query.status = status === 'open' ? { $nin: closed } : { $in: closed }
  }
  if (project !== undefined) query.space = (await ctx.getProject(project))._id
  const issues = await ctx.client.findAll(tracker.class.Issue, query, {
    limit, total: true, sort: { modifiedOn: SortingOrder.Descending },
  })
  const now = Date.now()
  const rows = await Promise.all(issues.map(async (i) => ({
    ...(await ctx.issueSummary(i)),
    overdue: i.dueDate != null && i.dueDate < utcDayStart(now),
  })))
  return { rows, total: issues.total }
}

/** Hours a person logged since a given time. */
async function hoursSince(client, person, since) {
  const reports = await client.findAll(tracker.class.TimeSpendReport, { employee: person._id, date: { $gte: since } })
  return round2(reports.reduce((s, r) => s + r.value, 0))
}

export function registerMeTools(server, ctx) {
  const { client, ok, guard, resolvePerson, myAccount } = ctx

  server.tool(
    'get_my_issues',
    'Issues assigned to you (or a teammate) across all projects. Open = not in a Done/Canceled status.',
    {
      person: z.string().optional().describe('Name of the person (default: you)'),
      status: z.enum(['open', 'closed', 'all']).default('open'),
      project: z.string().optional(),
      limit: z.number().int().positive().max(300).default(50),
    },
    guard(async ({ person, status, project, limit }) => {
      const owner = await resolvePerson(person)
      const { rows, total } = await assignedIssues(ctx, owner, { status, project, limit })
      return ok({
        person: owner.name,
        status,
        count: rows.length,
        totalMatching: total,
        truncated: total > rows.length,
        byStatus: countBy(rows, 'status'),
        overdue: rows.filter((r) => r.overdue).map((r) => r.identifier),
        issues: rows,
      })
    })
  )

  server.tool(
    'my_day',
    'One-call daily overview for you (or a teammate): open assigned issues (overdue / due today first), ' +
      'open to-dos, unread inbox (you only), and hours logged today and this week (UTC).',
    {
      person: z.string().optional().describe('Name of the person (default: you)'),
      limit: z.number().int().positive().max(50).default(10).describe('Max items per section'),
    },
    guard(async ({ person, limit }) => {
      const owner = await resolvePerson(person)
      const me = await resolvePerson()
      const isMe = owner._id === me._id
      const now = Date.now()
      const today = utcDayStart(now)

      const [issues, todos, hoursToday, hoursWeek, inbox] = await Promise.all([
        assignedIssues(ctx, owner, { status: 'open', limit: 300 }),
        client.findAll(time.class.ToDo, { user: owner._id, doneOn: null }, { limit, total: true, sort: { rank: SortingOrder.Ascending } }),
        hoursSince(client, owner, today),
        hoursSince(client, owner, utcWeekStart(now)),
        isMe
          ? myAccount().then((acc) => client.findAll(notification.class.InboxNotification,
            { user: acc.uuid, isViewed: false, archived: false },
            { limit, total: true, sort: { createdOn: SortingOrder.Descending } }))
          : Promise.resolve(undefined),
      ])

      const due = (r) => (r.dueDate ? Date.parse(r.dueDate) : Infinity)
      const focus = [...issues.rows].sort((a, b) => Number(b.overdue) - Number(a.overdue) || due(a) - due(b))
      return ok({
        person: owner.name,
        date: new Date(now).toISOString().slice(0, 10),
        issues: {
          open: issues.total,
          byStatus: countBy(issues.rows, 'status'),
          overdue: issues.rows.filter((r) => r.overdue).map((r) => r.identifier),
          dueToday: issues.rows.filter((r) => r.dueDate && Date.parse(r.dueDate) === today).map((r) => r.identifier),
          focus: focus.slice(0, limit),
        },
        todos: { open: todos.total, next: await todoRows(ctx, todos) },
        time: { hoursToday, hoursThisWeek: hoursWeek },
        inbox: inbox === undefined
          ? 'only available for yourself'
          : { unread: inbox.total, latest: await notificationRows(ctx, inbox) },
      })
    })
  )
}
