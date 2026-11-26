/**
 * Activity: an issue's change history, and a per-person daily standup for a project.
 */
import { z } from 'zod'
import { createRequire } from 'node:module'
import { parseDate } from './time.js'
import { closedStatusIds } from './me.js'
import { parseMarkup } from '../media.js'

const require = createRequire(import.meta.url)
const tracker = require('@hcengineering/tracker').default
const activity = require('@hcengineering/activity').default
const chunter = require('@hcengineering/chunter').default
const { SortingOrder } = require('@hcengineering/core')

const DAY_MS = 24 * 60 * 60 * 1000
const MAX_EVENTS = 2000
const PREVIEW_CHARS = 200

const shortClass = (cls) => (typeof cls === 'string' ? cls.split(':').pop() : String(cls))
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10)

function preview(markup) {
  try {
    const text = parseMarkup(markup).markdown.trim()
    return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text
  } catch {
    return ''
  }
}

/** Build a resolver that turns raw attribute values into readable ones. */
function valueResolver(ctx) {
  const { statusLabel, personName, issueRefs, PRIORITY_NAME } = ctx
  return async (key, values) => {
    const list = values ?? []
    switch (key) {
      case 'status': return Promise.all(list.map(statusLabel))
      case 'assignee': return Promise.all(list.map((v) => (v == null ? null : personName(v))))
      case 'priority': return list.map((v) => PRIORITY_NAME[v] ?? v)
      case 'dueDate': return list.map((v) => (v ? isoDay(v) : null))
      case 'blockedBy':
      case 'relations': {
        const refs = await issueRefs(list.map((r) => r?._id ?? r))
        return list.map((r) => refs.get(r?._id ?? r)?.identifier ?? r?._id ?? r)
      }
      case 'description': return list.length > 0 ? ['(text changed)'] : []
      default: return list.map((v) => (typeof v === 'string' && v.length > 120 ? `${v.slice(0, 120)}…` : v))
    }
  }
}

/** One DocUpdateMessage → readable event. */
async function describe(ctx, resolve, m) {
  const base = { when: new Date(m.createdOn).toISOString(), who: await ctx.authorName(m.createdBy) }
  const au = m.attributeUpdates
  if (m.action === 'update' && au !== undefined) {
    const [set, added, removed] = await Promise.all([resolve(au.attrKey, au.set), resolve(au.attrKey, au.added), resolve(au.attrKey, au.removed)])
    return {
      ...base,
      change: au.attrKey,
      ...(set.length > 0 ? { to: set.length === 1 ? set[0] : set } : {}),
      ...(added.length > 0 ? { added } : {}),
      ...(removed.length > 0 ? { removed } : {}),
    }
  }
  const what = m.objectClass === tracker.class.Issue && m.objectId === m.attachedTo ? 'issue' : shortClass(m.objectClass)
  return { ...base, change: `${m.action} ${what}` }
}

export function registerActivityTools(server, ctx) {
  const { client, ok, guard, getProject, getIssue, issueRefs, authorName, personName } = ctx
  const resolve = valueResolver(ctx)

  server.tool(
    'get_activity',
    'Change history of an issue: who changed what and when (status, assignee, priority, relations, files, time…), ' +
      'optionally merged with comments. Newest first.',
    {
      project: z.string(),
      identifier: z.string(),
      includeComments: z.boolean().default(true),
      limit: z.number().int().positive().max(500).default(50),
    },
    guard(async ({ project, identifier, includeComments, limit }) => {
      const issue = await getIssue(await getProject(project), identifier)
      const [updates, comments] = await Promise.all([
        client.findAll(activity.class.DocUpdateMessage, { attachedTo: issue._id }, { limit, total: true, sort: { createdOn: SortingOrder.Descending } }),
        includeComments
          ? client.findAll(chunter.class.ChatMessage, { attachedTo: issue._id }, { limit, sort: { createdOn: SortingOrder.Descending } })
          : Promise.resolve([]),
      ])
      const events = [
        ...(await Promise.all(updates.map((m) => describe(ctx, resolve, m)))),
        ...(await Promise.all(comments.map(async (c) => ({
          when: new Date(c.createdOn).toISOString(), who: await authorName(c.createdBy), change: 'comment', text: preview(c.message),
        })))),
      ].sort((a, b) => b.when.localeCompare(a.when)).slice(0, limit)
      return ok({ identifier, count: events.length, totalUpdates: updates.total, events })
    })
  )

  server.tool(
    'standup',
    'Daily standup for a project: per person, issues moved between statuses, issues created, comments and hours logged ' +
      'on a given day (default yesterday, UTC), plus open issues that are currently blocked.',
    {
      project: z.string(),
      date: z.string().optional().describe('Day to report, YYYY-MM-DD (default: yesterday)'),
    },
    guard(async ({ project, date }) => {
      const proj = await getProject(project)
      const start = date === undefined ? Math.floor(Date.now() / DAY_MS) * DAY_MS - DAY_MS : parseDate(date, 'date')
      const range = { $gte: start, $lt: start + DAY_MS }

      const [updates, comments, reports, blockedOpen, closed] = await Promise.all([
        client.findAll(activity.class.DocUpdateMessage, { space: proj._id, attachedToClass: tracker.class.Issue, createdOn: range }, { limit: MAX_EVENTS, total: true }),
        client.findAll(chunter.class.ChatMessage, { space: proj._id, attachedToClass: tracker.class.Issue, createdOn: range }, { limit: MAX_EVENTS }),
        client.findAll(tracker.class.TimeSpendReport, { space: proj._id, date: range }),
        client.findAll(tracker.class.Issue, { space: proj._id, 'blockedBy.0': { $exists: true } }),
        closedStatusIds(client),
      ])
      const refs = await issueRefs([
        ...updates.map((m) => m.attachedTo), ...comments.map((c) => c.attachedTo), ...reports.map((r) => r.attachedTo),
        ...blockedOpen.flatMap((i) => i.blockedBy.map((b) => b._id)),
      ])
      const ident = (id) => refs.get(id)?.identifier ?? id

      const people = new Map()
      const entry = (name) => {
        if (!people.has(name)) people.set(name, { moved: new Map(), created: [], commentedOn: new Set(), hours: 0 })
        return people.get(name)
      }
      // oldest first, so a card moved several times that day ends on its final status
      for (const m of [...updates].sort((a, b) => a.createdOn - b.createdOn)) {
        const who = entry(await authorName(m.createdBy))
        if (m.action === 'update' && m.attributeUpdates?.attrKey === 'status') {
          who.moved.set(ident(m.attachedTo), (await resolve('status', m.attributeUpdates.set))[0])
        } else if (m.action === 'create' && m.objectClass === tracker.class.Issue && m.objectId === m.attachedTo) {
          who.created.push(ident(m.attachedTo))
        }
      }
      for (const c of comments) entry(await authorName(c.createdBy)).commentedOn.add(ident(c.attachedTo))
      for (const r of reports) entry(await personName(r.employee)).hours += r.value

      const closedSet = new Set(closed)
      const blocked = []
      for (const i of blockedOpen.filter((x) => !closedSet.has(x.status))) {
        blocked.push({ issue: i.identifier, title: i.title, assignee: await personName(i.assignee), blockedBy: i.blockedBy.map((b) => ident(b._id)) })
      }
      return ok({
        project,
        date: isoDay(start),
        truncated: updates.total > updates.length,
        people: Object.fromEntries([...people].map(([name, p]) => [name, {
          moved: [...p.moved].map(([issue, to]) => ({ issue, to })), created: p.created, commentedOn: [...p.commentedOn], hours: Math.round(p.hours * 100) / 100,
        }])),
        blocked,
      })
    })
  )
}
