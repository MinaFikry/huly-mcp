/**
 * Issue relations: blocked-by / blocks / related.
 * Stored as RelatedDocument[] ({ _id, _class }) on Issue.blockedBy and Issue.relations.
 */
import { z } from 'zod'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const tracker = require('@hcengineering/tracker').default

const RELATION_TYPES = ['blocked-by', 'blocks', 'related']

const refOf = (issue) => ({ _id: issue._id, _class: issue._class })
const has = (list, id) => (list ?? []).some((r) => r._id === id)

/** { blockedBy, blocks, related } as issue identifiers, for get_issue. */
export async function issueRelations(ctx, issue) {
  const blocking = await ctx.client.findAll(tracker.class.Issue, { 'blockedBy._id': issue._id })
  const refs = await ctx.issueRefs([...(issue.blockedBy ?? []), ...(issue.relations ?? [])].map((r) => r._id))
  const ident = (r) => refs.get(r._id)?.identifier ?? r._id
  return {
    blockedBy: (issue.blockedBy ?? []).map(ident),
    blocks: blocking.map((i) => i.identifier),
    related: (issue.relations ?? []).map(ident),
  }
}

/**
 * Compute atomic server-side operations for adding/removing a relation.
 * Uses $push / $pull so concurrent edits to the same array are not overwritten.
 * Returns [{ issue, op }] — skips no-op writes (already linked / not linked).
 */
export function relationUpdates(type, issue, target, add) {
  const op = (owner, field, other) => {
    if (add && has(owner[field], other._id)) return []
    if (!add && !has(owner[field], other._id)) return []
    return [{ issue: owner, op: add ? { $push: { [field]: refOf(other) } } : { $pull: { [field]: { _id: other._id } } } }]
  }
  switch (type) {
    case 'blocked-by':
      return op(issue, 'blockedBy', target)
    case 'blocks':
      return op(target, 'blockedBy', issue)
    case 'related': // symmetric: record on both issues
      return [...op(issue, 'relations', target), ...op(target, 'relations', issue)]
    default:
      throw new Error(`Unknown relation type '${type}'`)
  }
}

export function registerRelationTools(server, ctx) {
  const { client, ok, guard, getProject, getIssue, findIssueAnywhere } = ctx

  const schema = {
    project: z.string(),
    identifier: z.string(),
    type: z.enum(RELATION_TYPES).describe(
      'blocked-by: this issue waits on target; blocks: target waits on this issue; related: plain link'
    ),
    target: z.string().describe('Identifier of the other issue, may be in another project, e.g. DESCO-12'),
  }

  async function apply({ project, identifier, type, target }, add) {
    const issue = await getIssue(await getProject(project), identifier)
    const other = await findIssueAnywhere(target)
    if (other._id === issue._id) throw new Error('An issue cannot be related to itself')
    const updates = relationUpdates(type, issue, other, add)
    const written = []
    for (const u of updates) {
      try {
        await client.updateDoc(u.issue._class, u.issue.space, u.issue._id, u.op)
        written.push(u.issue.identifier)
      } catch (e) {
        throw new Error(`${e.message} (updated so far: ${written.join(', ') || 'none'})`)
      }
    }
    return ok({
      identifier,
      [add ? 'added' : 'removed']: type,
      target: other.identifier,
      changed: updates.length > 0 ? written : 'nothing to do (already in that state)',
    })
  }

  server.tool(
    'add_relation',
    'Link two issues: blocked-by, blocks, or related.',
    schema,
    guard((a) => apply(a, true))
  )

  server.tool(
    'remove_relation',
    'Remove a blocked-by / blocks / related link between two issues.',
    schema,
    guard((a) => apply(a, false))
  )
}
