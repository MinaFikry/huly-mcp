/**
 * Comment reading: issue comments plus their thread replies, with media.
 */
import { z } from 'zod'
import { createRequire } from 'node:module'
import { parseMarkup, mediaOpts, mediaSources, mergeSources, loadMedia } from '../media.js'

const require = createRequire(import.meta.url)
const chunter = require('@hcengineering/chunter').default
const attachment = require('@hcengineering/attachment').default
const { SortingOrder } = require('@hcengineering/core')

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
