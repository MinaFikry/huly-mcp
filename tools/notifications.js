/**
 * Inbox: list your notifications and mark them read / archived.
 */
import { z } from 'zod'
import { createRequire } from 'node:module'
import { parseMarkup } from '../media.js'

const require = createRequire(import.meta.url)
const notification = require('@hcengineering/notification').default
const chunter = require('@hcengineering/chunter').default
const tracker = require('@hcengineering/tracker').default
const { SortingOrder } = require('@hcengineering/core')

const MAX_MARK_PER_CALL = 500
const PREVIEW_CHARS = 300
const MESSAGE_CLASSES = new Set([chunter.class.ChatMessage, chunter.class.ThreadMessage])

/** 'tracker:string:IssueNotificationChanged' → 'IssueNotificationChanged' */
const lastPart = (key) => (typeof key === 'string' ? key.split(':').pop() : undefined)

async function messagePreview(client, n) {
  if (!MESSAGE_CLASSES.has(n.attachedToClass)) return undefined
  const msg = await client.findOne(n.attachedToClass, { _id: n.attachedTo })
  if (msg?.message == null) return undefined
  try {
    const text = parseMarkup(msg.message).markdown.trim()
    return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text
  } catch {
    return undefined
  }
}

/** Format InboxNotification docs for output. */
export async function notificationRows({ client, issueRefs }, items) {
  const refs = await issueRefs(items.filter((n) => n.objectClass === tracker.class.Issue).map((n) => n.objectId))
  const rows = []
  for (const n of items) {
    const p = n.intlParams ?? {}
    rows.push({
      createdOn: n.createdOn ? new Date(n.createdOn).toISOString() : null,
      read: n.isViewed,
      from: p.senderName ?? null,
      issue: refs.get(n.objectId)?.identifier ?? null,
      title: p.title ?? p.issueTitle ?? refs.get(n.objectId)?.title ?? null,
      event: lastPart(n.body) ?? lastPart(n._class),
      changed: lastPart(n.intlParamsNotLocalized?.property),
      message: await messagePreview(client, n),
      objectClass: n.objectClass,
      _id: n._id,
    })
  }
  return rows
}

export function registerNotificationTools(server, ctx) {
  const { client, ok, guard, getProject, getIssue, myAccount } = ctx

  server.tool(
    'list_notifications',
    'List your Huly inbox notifications (newest first), with the issue they are about and a preview of comment text.',
    {
      unreadOnly: z.boolean().default(true),
      includeArchived: z.boolean().default(false),
      limit: z.number().int().positive().max(200).default(30),
    },
    guard(async ({ unreadOnly, includeArchived, limit }) => {
      const account = await myAccount()
      const query = { user: account.uuid }
      if (unreadOnly) query.isViewed = false
      if (!includeArchived) query.archived = false
      const items = await client.findAll(notification.class.InboxNotification, query, {
        limit, total: true, sort: { createdOn: SortingOrder.Descending },
      })
      const unreadTotal = unreadOnly && !includeArchived
        ? items.total
        : (await client.findAll(notification.class.InboxNotification,
          { user: account.uuid, isViewed: false, archived: false }, { limit: 1, total: true })).total
      const rows = await notificationRows(ctx, items)
      return ok({ unreadTotal, count: rows.length, totalMatching: items.total, notifications: rows })
    })
  )

  server.tool(
    'mark_notifications_read',
    `Mark inbox notifications as read, or archive them. Target exactly one of: ids, project + identifier, or all: true. ` +
      `At most ${MAX_MARK_PER_CALL} per call — the result says how many remain.`,
    {
      ids: z.array(z.string()).min(1).max(MAX_MARK_PER_CALL).optional().describe('Notification _ids from list_notifications'),
      project: z.string().optional(),
      identifier: z.string().optional().describe('All notifications about this issue; requires project'),
      all: z.boolean().default(false).describe('Every unread notification (or every inbox item when archiving)'),
      archive: z.boolean().default(false).describe('Archive (remove from inbox) instead of only marking read'),
    },
    guard(async ({ ids, project, identifier, all, archive }) => {
      const byIssue = project !== undefined || identifier !== undefined
      const modes = [ids !== undefined, byIssue, all].filter(Boolean).length
      if (modes !== 1) throw new Error('Pass exactly one of: ids, project + identifier, or all: true')
      if (byIssue && (project === undefined || identifier === undefined)) {
        throw new Error('project and identifier must be given together')
      }

      const account = await myAccount()
      // read: only touch unread items; archive: only touch items still in the inbox
      const query = { user: account.uuid, ...(archive ? { archived: false } : { isViewed: false }) }
      if (ids !== undefined) query._id = { $in: ids }
      if (byIssue) query.objectId = (await getIssue(await getProject(project), identifier))._id

      const items = await client.findAll(notification.class.InboxNotification, query, {
        limit: MAX_MARK_PER_CALL, total: true, sort: { createdOn: SortingOrder.Descending },
      })
      const update = archive ? { isViewed: true, archived: true } : { isViewed: true }
      let updated = 0
      try {
        for (const n of items) {
          await client.updateDoc(n._class, n.space, n._id, update)
          updated++
        }
      } catch (e) {
        throw new Error(`${e.message} (updated ${updated} of ${items.length} before failing)`)
      }

      // move a document's "last viewed" marker only once nothing unread is left there, as the UI does
      const now = Date.now()
      for (const ctxId of new Set(items.map((n) => n.docNotifyContext).filter(Boolean))) {
        const stillUnread = await client.findOne(notification.class.InboxNotification,
          { user: account.uuid, docNotifyContext: ctxId, isViewed: false })
        if (stillUnread !== undefined) continue
        const dnc = await client.findOne(notification.class.DocNotifyContext, { _id: ctxId })
        if (dnc !== undefined) await client.updateDoc(dnc._class, dnc.space, dnc._id, { lastViewedTimestamp: now })
      }
      return ok({ updated, mode: archive ? 'archived' : 'read', remaining: Math.max(0, items.total - updated) })
    })
  )
}
