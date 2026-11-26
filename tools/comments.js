/**
 * Comment reading: issue comments plus their thread replies, with media.
 */
import { z } from 'zod'
import { createRequire } from 'node:module'
import { parseMarkup, mediaOpts, mediaSources, mergeSources, loadMedia } from '../media.js'

const require = createRequire(import.meta.url)
const chunter = require('@hcengineering/chunter').default
const attachment = require('@hcengineering/attachment').default
const tracker = require('@hcengineering/tracker').default
const { SortingOrder, generateId } = require('@hcengineering/core')
const { markdownToMarkup } = require('@hcengineering/text-markdown')
const { jsonToMarkup } = require('@hcengineering/text')
import { attachFiles, validateFiles, MAX_FILES_PER_CALL } from '../uploads.js'

const toMarkup = (markdown) => jsonToMarkup(markdownToMarkup(markdown))
const filePathsOpt = z.array(z.string()).max(MAX_FILES_PER_CALL).optional()
  .describe('Absolute paths of local files (images, PDFs, …) to attach to the message')

/**
 * Turn a ChatMessage / ThreadMessage into { entry, sources }.
 * Legacy messages store a collaborator blob ref instead of inline markup.
 */
async function readMessage(ctx, m, kind) {
  let text = m.message
  let media = {}
  try {
    ;({ markdown: text, ...media } = parseMarkup(m.message))
  } catch {
    try {
      const markup = await ctx.client.fetchMarkup(m._class, m._id, 'message', m.message, 'markup')
      ;({ markdown: text, ...media } = parseMarkup(markup))
    } catch { /* return raw as last resort */ }
  }
  const author = await ctx.authorName(m.createdBy)
  const createdOn = m.createdOn ? new Date(m.createdOn).toISOString() : null
  const atts = (m.attachments ?? 0) > 0
    ? await ctx.client.findAll(attachment.class.Attachment, { attachedTo: m._id })
    : []
  const who = `${kind} by ${author ?? 'unknown'} at ${createdOn ?? '?'}`
  return {
    entry: {
      author,
      message: text,
      attachments: atts.map((a) => ({ name: a.name, type: a.type, size: a.size })),
      createdOn,
      _id: m._id,
    },
    sources: mediaSources(media, atts, who, { commentId: m._id }),
  }
}

export function registerCommentTools(server, ctx) {
  const { client, ok, okWithMedia, guard, getProject, getIssue, getStorage } = ctx

  server.tool(
    'add_comment',
    'Add a markdown comment to an issue, optionally with attached files (shown inside the comment).',
    {
      project: z.string(),
      identifier: z.string(),
      message: z.string().min(1).describe('Markdown comment body'),
      filePaths: filePathsOpt,
    },
    guard(async ({ project, identifier, message, filePaths = [] }) => {
      const issue = await getIssue(await getProject(project), identifier)
      await validateFiles(filePaths)
      const commentId = generateId()
      await client.addCollection(
        chunter.class.ChatMessage, issue.space, issue._id, tracker.class.Issue, 'comments',
        { message: toMarkup(message), attachments: 0 },
        commentId
      )
      const attached = await attachFiles(ctx, { _id: commentId, _class: chunter.class.ChatMessage, space: issue.space }, filePaths)
      return ok({ identifier, commentId, attached })
    })
  )

  server.tool(
    'reply_to_comment',
    'Reply inside the thread of an existing issue comment (commentId from list_comments), optionally with files.',
    {
      project: z.string(),
      identifier: z.string(),
      commentId: z.string().describe('_id of the comment to reply to'),
      message: z.string().min(1).describe('Markdown reply body'),
      filePaths: filePathsOpt,
    },
    guard(async ({ project, identifier, commentId, message, filePaths = [] }) => {
      const issue = await getIssue(await getProject(project), identifier)
      const parent = await client.findOne(chunter.class.ChatMessage, { _id: commentId, attachedTo: issue._id })
      if (parent === undefined) throw new Error(`Comment '${commentId}' not found on ${identifier}`)
      await validateFiles(filePaths)
      const replyId = generateId()
      await client.addCollection(
        chunter.class.ThreadMessage, issue.space, parent._id, chunter.class.ChatMessage, 'replies',
        { message: toMarkup(message), attachments: 0, objectId: issue._id, objectClass: tracker.class.Issue },
        replyId
      )
      const attached = await attachFiles(ctx, { _id: replyId, _class: chunter.class.ThreadMessage, space: issue.space }, filePaths)
      return ok({ identifier, commentId, replyId, attached })
    })
  )

  /** A comment or reply on this issue, written by the current user. */
  async function ownMessage(issue, commentId) {
    const m = await client.findOne(chunter.class.ChatMessage, { _id: commentId })
    if (m === undefined || (m.attachedTo !== issue._id && m.objectId !== issue._id)) {
      throw new Error(`Comment '${commentId}' not found on ${issue.identifier}`)
    }
    const account = await ctx.myAccount()
    if (!(account.socialIds ?? []).includes(m.createdBy)) throw new Error('You can only change your own comments')
    return m
  }

  server.tool(
    'update_comment',
    'Edit the text of one of your own comments or replies (commentId from list_comments).',
    {
      project: z.string(),
      identifier: z.string(),
      commentId: z.string(),
      message: z.string().min(1).describe('New markdown text (replaces the old text)'),
    },
    guard(async ({ project, identifier, commentId, message }) => {
      const issue = await getIssue(await getProject(project), identifier)
      const m = await ownMessage(issue, commentId)
      await client.updateDoc(m._class, m.space, m._id, { message: toMarkup(message), editedOn: Date.now() })
      return ok({ identifier, commentId, updated: true })
    })
  )

  server.tool(
    'delete_comment',
    'Delete one of your own comments or replies. A comment that has replies needs deleteReplies: true.',
    {
      project: z.string(),
      identifier: z.string(),
      commentId: z.string(),
      deleteReplies: z.boolean().default(false).describe('Also delete the replies under this comment'),
    },
    guard(async ({ project, identifier, commentId, deleteReplies }) => {
      const issue = await getIssue(await getProject(project), identifier)
      const m = await ownMessage(issue, commentId)
      const replies = m._class === chunter.class.ChatMessage && (m.replies ?? 0) > 0
        ? await client.findAll(chunter.class.ThreadMessage, { attachedTo: m._id })
        : []
      if (replies.length > 0 && !deleteReplies) {
        throw new Error(`This comment has ${replies.length} replies; pass deleteReplies: true to delete them too`)
      }
      const remove = (d) => client.removeCollection(d._class, d.space, d._id, d.attachedTo, d.attachedToClass, d.collection)
      for (const r of replies) await remove(r)
      await remove(m)
      return ok({ identifier, deleted: commentId, repliesDeleted: replies.length })
    })
  )

  server.tool(
    'list_comments',
    'List comments on an issue (markdown), each with its thread replies. ' +
      'Images in comments/replies are returned as viewable images; PDFs as extracted text.',
    {
      project: z.string(),
      identifier: z.string(),
      limit: z.number().int().positive().max(100).default(30),
      includeReplies: z.boolean().default(true).describe('Include thread replies under each comment'),
      ...mediaOpts,
    },
    guard(async ({ project, identifier, limit, includeReplies, ...opts }) => {
      const proj = await getProject(project)
      const issue = await getIssue(proj, identifier)
      const msgs = await client.findAll(
        chunter.class.ChatMessage,
        { attachedTo: issue._id },
        { limit, total: true, sort: { createdOn: SortingOrder.Ascending } }
      )
      const truncated = msgs.total > msgs.length
      const replies = includeReplies && msgs.some((m) => (m.replies ?? 0) > 0)
        ? await client.findAll(
          chunter.class.ThreadMessage,
          { attachedTo: { $in: msgs.map((m) => m._id) } },
          { sort: { createdOn: SortingOrder.Ascending } }
        )
        : []

      const out = []
      const sourceSets = []
      for (const m of msgs) {
        const { entry, sources } = await readMessage(ctx, m, 'comment')
        sourceSets.push(sources)
        const thread = []
        for (const r of replies.filter((x) => x.attachedTo === m._id)) {
          const reply = await readMessage(ctx, r, 'reply')
          sourceSets.push(reply.sources)
          thread.push(reply.entry)
        }
        out.push(includeReplies ? { ...entry, replies: thread } : entry)
      }

      const { blocks, reports } = await loadMedia(getStorage, mergeSources(sourceSets), opts)
      if (reports.images === undefined && reports.pdfs === undefined && !truncated) return ok(out)
      const meta = truncated ? { totalComments: msgs.total, truncated: `showing oldest ${msgs.length}; raise limit for more` } : {}
      return okWithMedia({ ...meta, comments: out, ...reports }, blocks)
    })
  )
}
