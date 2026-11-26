/**
 * Full-text search across the workspace (issues, comments, to-dos, documents…)
 * via the REST client, with hits grouped by the issue they belong to.
 */
import { z } from 'zod'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const tracker = require('@hcengineering/tracker').default

const shortClass = (cls) => (typeof cls === 'string' ? cls.split(':').pop() : String(cls))

/** The issue a search hit belongs to: the issue itself, or what the hit is attached to. */
function owningIssueId(doc) {
  if (doc._class === tracker.class.Issue) return doc._id
  if (doc.attachedToClass === tracker.class.Issue) return doc.attachedTo
  return undefined
}

/**
 * Group raw hits: issue-related hits collapse into one row per issue,
 * everything else is kept as its own row. Order follows best score.
 */
export function groupHits(docs) {
  const issues = new Map()
  const others = []
  for (const hit of docs) {
    const doc = hit.doc ?? {}
    const issueId = owningIssueId(doc)
    if (issueId === undefined) {
      others.push({ type: shortClass(doc._class), title: hit.title ?? null, score: hit.score, _id: doc._id ?? hit.id })
      continue
    }
    const prev = issues.get(issueId)
    const matchedIn = [...new Set([...(prev?.matchedIn ?? []), shortClass(doc._class)])]
    issues.set(issueId, {
      issueId,
      title: prev?.title ?? (doc._class === tracker.class.Issue ? hit.title : null),
      score: Math.max(prev?.score ?? 0, hit.score ?? 0),
      matchedIn,
    })
  }
  return { issues: [...issues.values()], others }
}

export function registerSearchTools(server, ctx) {
  const { ok, guard, getProject, getRest, issueRefs } = ctx

  server.tool(
    'fulltext_search',
    'Full-text search across the whole workspace: issue titles/descriptions, comments, to-dos, documents. ' +
      'Results are grouped by issue. Very recent changes may not be indexed yet.',
    {
      query: z.string().min(2).max(500),
      project: z.string().optional().describe('Restrict to one project'),
      limit: z.number().int().positive().max(200).default(30).describe('Max raw hits to fetch'),
    },
    guard(async ({ query, project, limit }) => {
      const spaces = project !== undefined ? [(await getProject(project))._id] : undefined
      const rest = await getRest()
      const res = await rest.searchFulltext({ query, ...(spaces ? { spaces } : {}) }, { limit })
      const { issues, others } = groupHits(res.docs ?? [])
      const refs = await issueRefs(issues.map((i) => i.issueId))
      return ok({
        query,
        totalHits: res.total,
        issues: issues.map((i) => ({
          identifier: refs.get(i.issueId)?.identifier ?? null,
          title: refs.get(i.issueId)?.title ?? i.title,
          matchedIn: i.matchedIn,
          score: Math.round(i.score * 100) / 100,
          _id: i.issueId,
        })),
        other: others,
      })
    })
  )
}
