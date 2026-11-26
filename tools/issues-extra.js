/**
 * Issue organisation: bulk updates, parent / sub-issues, and issue templates.
 */
import { z } from 'zod'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const tracker = require('@hcengineering/tracker').default
const tags = require('@hcengineering/tags').default
const { SortingOrder } = require('@hcengineering/core')

const MAX_BULK = 100
const PRIORITIES = ['NoPriority', 'Urgent', 'High', 'Medium', 'Low']

/** Issue ids under `root` (any depth), via the parents chain stored on each descendant. */
async function descendants(client, root) {
  return client.findAll(tracker.class.Issue, { 'parents.parentId': root._id })
}

export function registerIssueExtraTools(server, ctx) {
  const {
    client, ok, guard, getProject, getIssue, issueSummary, buildIssueUpdate, createIssue,
    attachTag, parentsOf, statusLabel, personName, PRIORITY_NAME,
  } = ctx

  server.tool(
    'bulk_update_issues',
    `Apply the same change to many issues in one project (max ${MAX_BULK}): status, assignee, priority, component, milestone, due date. ` +
      'Use dryRun to preview.',
    {
      project: z.string(),
      identifiers: z.array(z.string()).min(1).max(MAX_BULK),
      status: z.string().optional(),
      assignee: z.string().nullable().optional().describe('Name substring, null to unassign'),
      priority: z.enum(PRIORITIES).optional(),
      component: z.string().nullable().optional(),
      milestone: z.string().nullable().optional(),
      dueDate: z.string().nullable().optional().describe('ISO date, null to clear'),
      dryRun: z.boolean().default(false).describe('Only show what would change'),
    },
    guard(async ({ project, identifiers, dryRun, ...fields }) => {
      const proj = await getProject(project)
      const unique = [...new Set(identifiers)]
      const issues = await client.findAll(tracker.class.Issue, { space: proj._id, identifier: { $in: unique } })
      const missing = unique.filter((id) => !issues.some((i) => i.identifier === id))
      if (missing.length > 0) throw new Error(`Not found in ${project}: ${missing.join(', ')}`)
      const update = await buildIssueUpdate(proj, fields)
      if (Object.keys(update).length === 0) throw new Error('Nothing to update: pass at least one field')

      if (dryRun) {
        return ok({ dryRun: true, fields: Object.keys(update), issues: await Promise.all(issues.map(issueSummary)) })
      }
      const updated = []
      const failed = []
      for (const issue of issues) {
        try {
          await client.updateDoc(issue._class, issue.space, issue._id, update)
          updated.push(issue.identifier)
        } catch (e) {
          failed.push({ identifier: issue.identifier, error: e.message })
        }
      }
      return ok({ fields: Object.keys(update), updated, failed })
    })
  )

  server.tool(
    'list_sub_issues',
    'List the sub-issues of an issue with status and assignee (direct children, or all levels).',
    {
      project: z.string(),
      identifier: z.string(),
      allLevels: z.boolean().default(false).describe('Include grand-children and deeper'),
    },
    guard(async ({ project, identifier, allLevels }) => {
      const issue = await getIssue(await getProject(project), identifier)
      const children = allLevels
        ? await descendants(client, issue)
        : await client.findAll(tracker.class.Issue, { attachedTo: issue._id }, { sort: { rank: SortingOrder.Ascending } })
      const rows = await Promise.all(children.map(async (c) => ({
        ...(await issueSummary(c)),
        parent: c.parents?.at(-1)?.identifier ?? null,
        depth: c.parents?.length ?? 0,
      })))
      const byStatus = rows.reduce((acc, r) => ({ ...acc, [r.status]: (acc[r.status] ?? 0) + 1 }), {})
      return ok({ identifier, count: rows.length, byStatus, subIssues: rows })
    })
  )

  server.tool(
    'set_parent',
    'Make an issue a sub-issue of another issue in the same project, or pass parent: null to make it top-level.',
    {
      project: z.string(),
      identifier: z.string(),
      parent: z.string().nullable().describe('Parent issue identifier, or null to detach'),
    },
    guard(async ({ project, identifier, parent }) => {
      const proj = await getProject(project)
      const issue = await getIssue(proj, identifier)
      const newParent = parent === null ? undefined : await getIssue(proj, parent)
      if (newParent !== undefined) {
        if (newParent._id === issue._id) throw new Error('An issue cannot be its own parent')
        if ((newParent.parents ?? []).some((p) => p.parentId === issue._id)) {
          throw new Error(`${parent} is a sub-issue of ${identifier}; that would create a loop`)
        }
      }
      await client.updateDoc(issue._class, issue.space, issue._id, {
        attachedTo: newParent?._id ?? tracker.ids.NoParent,
        attachedToClass: tracker.class.Issue,
        collection: 'subIssues',
        parents: newParent ? parentsOf(newParent) : [],
      })
      // keep the stored parents chain of this issue's own sub-issues in sync
      const moved = { ...issue, parents: newParent ? parentsOf(newParent) : [] }
      for (const child of await descendants(client, issue)) {
        const idx = child.parents.findIndex((p) => p.parentId === issue._id)
        const chain = [...parentsOf(moved), ...child.parents.slice(idx + 1)]
        await client.updateDoc(child._class, child.space, child._id, { parents: chain })
      }
      return ok({ identifier, parent: newParent?.identifier ?? null })
    })
  )

  server.tool(
    'create_issue_from_template',
    'Create an issue (plus its sub-issues) from a project issue template. Call without template to list templates.',
    {
      project: z.string(),
      template: z.string().optional().describe('Template title (substring) or _id; omit to list templates'),
      title: z.string().optional().describe('Override the template title, e.g. replace "x" with the real name'),
      parent: z.string().optional().describe('Create under this parent issue'),
    },
    guard(async ({ project, template, title, parent }) => {
      const proj = await getProject(project)
      const templates = await client.findAll(tracker.class.IssueTemplate, { space: proj._id })
      if (template === undefined) {
        return ok({
          project,
          templates: await Promise.all(templates.map(async (t) => ({
            title: t.title,
            priority: PRIORITY_NAME[t.priority] ?? t.priority,
            assignee: await personName(t.assignee),
            labels: (t.labels ?? []).length,
            subIssues: (t.children ?? []).length,
            _id: t._id,
          }))),
        })
      }
      const q = template.toLowerCase()
      const matches = templates.filter((t) => t._id === template || t.title.toLowerCase().includes(q))
      if (matches.length === 0) throw new Error(`No template matching '${template}' in ${project}`)
      if (matches.length > 1) throw new Error(`'${template}' matches several templates: ${matches.map((t) => t.title).join(' | ')}`)
      const tpl = matches[0]
      const parentIssue = parent ? await getIssue(proj, parent) : undefined

      const fromTemplate = (t, overrideTitle, parentDoc) => createIssue(proj, {
        title: overrideTitle ?? t.title,
        description: t.description ? { markup: t.description } : undefined,
        assignee: t.assignee ?? null,
        component: t.component ?? null,
        milestone: t.milestone ?? null,
        priority: t.priority,
        estimation: t.estimation ?? 0,
        dueDate: t.dueDate ?? null,
        parentIssue: parentDoc,
      })

      const created = await fromTemplate(tpl, title, parentIssue)
      const issue = await client.findOne(tracker.class.Issue, { _id: created.issueId })
      const labelEls = (tpl.labels ?? []).length > 0
        ? await client.findAll(tags.class.TagElement, { _id: { $in: tpl.labels } })
        : []
      for (const el of labelEls) await attachTag(issue, el)
      const children = []
      for (const child of tpl.children ?? []) {
        const sub = await fromTemplate(child, undefined, issue)
        children.push(sub.identifier)
      }
      return ok({
        template: tpl.title,
        identifier: created.identifier,
        title: issue.title,
        status: await statusLabel(issue.status),
        labels: labelEls.map((el) => el.title),
        subIssues: children,
      })
    })
  )
}
