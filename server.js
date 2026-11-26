#!/usr/bin/env node
/**
 * Self-owned Huly MCP server — developer / tester / PM toolkit.
 *
 * Auth: prefers HULY_TOKEN; falls back to HULY_EMAIL + HULY_PASSWORD.
 * Env:  HULY_URL, HULY_WORKSPACE, HULY_TOKEN | (HULY_EMAIL, HULY_PASSWORD)
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { createRequire } from 'node:module'

// Huly packages are CJS — import via require
const require = createRequire(import.meta.url)
const { connect, connectStorage, connectRest, NodeWebSocketFactory } = require('@hcengineering/api-client')
const tracker = require('@hcengineering/tracker').default
const contact = require('@hcengineering/contact').default
const attachment = require('@hcengineering/attachment').default
const tags = require('@hcengineering/tags').default
const core = require('@hcengineering/core').default
const { SortingOrder, generateId } = require('@hcengineering/core')
const { makeRank } = require('@hcengineering/rank')
import { parseMarkup, mediaOpts, mediaSources, loadMedia } from './media.js'
import { attachFiles, validateFiles } from './uploads.js'
import { registerCommentTools } from './tools/comments.js'
import { registerTimeTools } from './tools/time.js'
import { registerTodoTools } from './tools/todos.js'
import { registerRelationTools, issueRelations } from './tools/relations.js'
import { registerNotificationTools } from './tools/notifications.js'
import { registerSearchTools } from './tools/search.js'
import { registerMeTools } from './tools/me.js'
import { registerIssueExtraTools } from './tools/issues-extra.js'
import { registerFileTools } from './tools/files.js'
import { registerActivityTools } from './tools/activity.js'
import { registerReportTools } from './tools/reports.js'

const HULY_URL = process.env.HULY_URL
const WORKSPACE = process.env.HULY_WORKSPACE
if (!HULY_URL || !WORKSPACE) {
  console.error('Missing HULY_URL or HULY_WORKSPACE')
  process.exit(1)
}

const auth = process.env.HULY_TOKEN
  ? { token: process.env.HULY_TOKEN, workspace: WORKSPACE }
  : { email: process.env.HULY_EMAIL, password: process.env.HULY_PASSWORD, workspace: WORKSPACE }

const client = await connect(HULY_URL, {
  ...auth,
  socketFactory: NodeWebSocketFactory,
  connectionTimeout: 30000,
})

/** Memoize an async factory, but forget failures so the next call retries. */
function lazy(factory) {
  let promise
  return () => {
    promise ??= factory().catch((e) => {
      promise = undefined
      throw e
    })
    return promise
  }
}

// storage client is lazy — only needed for attachments
const getStorage = lazy(() => connectStorage(HULY_URL, auth))
// REST client is lazy — only needed for full-text search
const getRest = lazy(() => connectRest(HULY_URL, auth))

// ---------- constants ----------

const PRIORITY = { NoPriority: 0, Urgent: 1, High: 2, Medium: 3, Low: 4 }
const PRIORITY_NAME = Object.fromEntries(Object.entries(PRIORITY).map(([k, v]) => [v, k]))

// ---------- helpers ----------

const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] })
// JSON summary first, then image / PDF-text blocks so the model can read them
const okWithMedia = (data, blocks) => ({
  content: [{ type: 'text', text: JSON.stringify(data, null, 2) }, ...blocks],
})
const fail = (msg) => ({ content: [{ type: 'text', text: `Error: ${msg}` }], isError: true })

async function getProject(identifier) {
  const project = await client.findOne(tracker.class.Project, { identifier })
  if (project === undefined) throw new Error(`Project '${identifier}' not found`)
  return project
}

async function getIssue(proj, identifier) {
  const issue = await client.findOne(tracker.class.Issue, { space: proj._id, identifier })
  if (issue === undefined) throw new Error(`Issue '${identifier}' not found`)
  return issue
}

async function findPerson(nameOrEmail) {
  // Huly stores names as "LastName,FirstName" — match substring, case-insensitive
  const persons = await client.findAll(contact.class.Person, {})
  const q = nameOrEmail.toLowerCase()
  const match = persons.find((p) => p.name?.toLowerCase().includes(q))
  if (match === undefined) throw new Error(`Person '${nameOrEmail}' not found`)
  return match
}

async function findComponent(proj, label) {
  const comps = await client.findAll(tracker.class.Component, { space: proj._id })
  const match = comps.find((c) => c.label.toLowerCase().includes(label.toLowerCase()))
  if (match === undefined) throw new Error(`Component '${label}' not found in '${proj.identifier}'`)
  return match
}

async function findMilestone(proj, label) {
  const milestones = await client.findAll(tracker.class.Milestone, { space: proj._id })
  const match = milestones.find((m) => m.label.toLowerCase().includes(label.toLowerCase()))
  if (match === undefined) throw new Error(`Milestone '${label}' not found in '${proj.identifier}'`)
  return match
}

async function findStatus(proj, name) {
  // statuses valid for this project live on its type's task types; match by name
  const statuses = await client.findAll(tracker.class.IssueStatus, {})
  const match = statuses.find((s) => s.name.toLowerCase() === name.toLowerCase())
  if (match === undefined) throw new Error(`Status '${name}' not found`)
  return match
}

const personCache = new Map()
async function personName(ref) {
  if (ref == null) return null
  if (!personCache.has(ref)) {
    const p = await client.findOne(contact.class.Person, { _id: ref })
    personCache.set(ref, p?.name ?? String(ref))
  }
  return personCache.get(ref)
}

const statusCache = new Map()
async function statusLabel(ref) {
  if (!statusCache.has(ref)) {
    const st = await client.findOne(core.class.Status, { _id: ref })
    statusCache.set(ref, st?.name ?? String(ref))
  }
  return statusCache.get(ref)
}

const componentCache = new Map()
async function componentLabel(ref) {
  if (ref == null) return null
  if (!componentCache.has(ref)) {
    const c = await client.findOne(tracker.class.Component, { _id: ref })
    componentCache.set(ref, c?.label ?? String(ref))
  }
  return componentCache.get(ref)
}

async function issueSummary(i) {
  return {
    identifier: i.identifier,
    title: i.title,
    status: await statusLabel(i.status),
    priority: PRIORITY_NAME[i.priority] ?? i.priority,
    assignee: await personName(i.assignee),
    component: await componentLabel(i.component),
    dueDate: i.dueDate ? new Date(i.dueDate).toISOString().slice(0, 10) : null,
    modifiedOn: i.modifiedOn,
    _id: i._id,
  }
}

// current account / person (cached for the connection's lifetime)
const myAccount = lazy(() => client.getAccount())
const myPerson = lazy(async () => {
  const acc = await myAccount()
  const p = await client.findOne(contact.class.Person, { personUuid: acc.uuid })
  if (p === undefined) throw new Error('Could not find your Person record')
  return p
})

/** Person by name substring, or the current user when name is omitted. */
const resolvePerson = (name) => (name === undefined ? myPerson() : findPerson(name))

/** Issue by identifier in any project, e.g. DESCO-12. */
async function findIssueAnywhere(identifier) {
  const issue = await client.findOne(tracker.class.Issue, { identifier })
  if (issue === undefined) throw new Error(`Issue '${identifier}' not found`)
  return issue
}

/** Map issue _id → { identifier, title } for a batch of ids. */
async function issueRefs(ids) {
  const unique = [...new Set(ids.filter(Boolean))]
  if (unique.length === 0) return new Map()
  const issues = await client.findAll(tracker.class.Issue, { _id: { $in: unique } })
  return new Map(issues.map((i) => [i._id, { identifier: i.identifier, title: i.title }]))
}

// createdBy is a social id — resolve via SocialIdentity → Person
const authorCache = new Map()
async function authorName(socialId) {
  if (socialId == null) return null
  if (!authorCache.has(socialId)) {
    const social = await client.findOne(contact.class.SocialIdentity, { _id: socialId })
    const person = social != null
      ? await client.findOne(contact.class.Person, { _id: social.attachedTo })
      : await client.findOne(contact.class.Person, { personUuid: socialId })
    authorCache.set(socialId, person?.name ?? socialId)
  }
  return authorCache.get(socialId)
}

/**
 * Field updates shared by update_issue and bulk_update_issues
 * (everything except description, which needs the issue id to upload).
 */
async function buildIssueUpdate(proj, a) {
  const update = {}
  if (a.title !== undefined) update.title = a.title
  if (a.assignee !== undefined) update.assignee = a.assignee === null ? null : (await findPerson(a.assignee))._id
  if (a.status !== undefined) update.status = (await findStatus(proj, a.status))._id
  if (a.priority !== undefined) update.priority = PRIORITY[a.priority]
  if (a.component !== undefined) {
    update.component = a.component === null ? null : (await findComponent(proj, a.component))._id
  }
  if (a.milestone !== undefined) {
    update.milestone = a.milestone === null ? null : (await findMilestone(proj, a.milestone))._id
  }
  if (a.dueDate !== undefined) update.dueDate = a.dueDate === null ? null : new Date(a.dueDate).getTime()
  if (a.estimation !== undefined) update.estimation = a.estimation
  return update
}

/** Attach an existing label (TagElement) to an issue. */
async function attachTag(issue, el) {
  await client.addCollection(
    tags.class.TagReference, issue.space, issue._id, tracker.class.Issue, 'labels',
    { title: el.title, tag: el._id, color: el.color ?? 0 }
  )
}

/** The parents chain stored on a sub-issue of parentIssue. */
const parentsOf = (parentIssue) => [
  ...(parentIssue.parents || []),
  { parentId: parentIssue._id, parentTitle: parentIssue.title, space: parentIssue.space, identifier: parentIssue.identifier },
]

/**
 * Create an issue from already-resolved refs.
 * description: { markdown } or { markup } (inline ProseMirror JSON string).
 * @returns {Promise<{ identifier: string, issueId: string }>}
 */
async function createIssue(proj, f) {
  const incResult = await client.updateDoc(
    tracker.class.Project, core.space.Space, proj._id, { $inc: { sequence: 1 } }, true
  )
  const number = incResult.object.sequence
  const identifier = `${proj.identifier}-${number}`
  const lastOne = await client.findOne(tracker.class.Issue, { space: proj._id }, { sort: { rank: SortingOrder.Descending } })
  const issueId = generateId()
  // upload description markup explicitly (see note in update_issue about the SDK bug)
  const descriptionRef = f.description?.markdown
    ? await client.uploadMarkup(tracker.class.Issue, issueId, 'description', f.description.markdown, 'markdown')
    : f.description?.markup
      ? await client.uploadMarkup(tracker.class.Issue, issueId, 'description', f.description.markup, 'markup')
      : null
  const parent = f.parentIssue
  // top-level issues hang off tracker.ids.NoParent, exactly like issues created in the Huly UI
  await client.addCollection(
    tracker.class.Issue, proj._id,
    parent ? parent._id : tracker.ids.NoParent,
    tracker.class.Issue,
    'subIssues',
    {
      title: f.title,
      description: descriptionRef,
      assignee: f.assignee ?? null,
      component: f.component ?? null,
      milestone: f.milestone ?? null,
      number,
      identifier,
      priority: f.priority ?? PRIORITY.NoPriority,
      rank: makeRank(lastOne?.rank, undefined),
      status: f.status ?? proj.defaultIssueStatus,
      kind: tracker.taskTypes.Issue,
      doneState: null,
      dueDate: f.dueDate ?? null,
      comments: 0,
      subIssues: 0,
      parents: parent ? parentsOf(parent) : [],
      reportedTime: 0,
      remainingTime: 0,
      estimation: f.estimation ?? 0,
      reports: 0,
      childInfo: [],
    },
    issueId
  )
  return { identifier, issueId }
}

// wrap handler: turn thrown errors into MCP error results instead of crashes
const guard = (fn) => async (args) => {
  try {
    return await fn(args)
  } catch (e) {
    return fail(e.message)
  }
}

// ---------- server ----------

const server = new McpServer({ name: 'huly-mine', version: '2.0.0' })

// shared helpers handed to the tool modules in ./tools
const ctx = {
  client, ok, okWithMedia, guard, getStorage, getRest,
  getProject, getIssue, findIssueAnywhere, resolvePerson, personName, authorName, issueRefs, myAccount, issueSummary,
  createIssue, buildIssueUpdate, attachTag, parentsOf, statusLabel, PRIORITY, PRIORITY_NAME,
}

// ===== projects / people / metadata =====

server.tool('list_projects', 'List tracker projects', {}, guard(async () => {
  const projects = await client.findAll(tracker.class.Project, { archived: false })
  return ok(projects.map((p) => ({ identifier: p.identifier, name: p.name, _id: p._id })))
}))

server.tool(
  'list_persons',
  'List persons in the workspace, optionally filtered by name substring',
  { nameSearch: z.string().optional() },
  guard(async ({ nameSearch }) => {
    const persons = await client.findAll(contact.class.Person, {})
    const filtered = nameSearch
      ? persons.filter((p) => p.name?.toLowerCase().includes(nameSearch.toLowerCase()))
      : persons
    return ok(filtered.map((p) => ({ name: p.name, _id: p._id })))
  })
)

server.tool(
  'list_statuses',
  'List issue statuses (workflow states) with categories',
  {},
  guard(async () => {
    const statuses = await client.findAll(tracker.class.IssueStatus, {})
    return ok(statuses.map((s) => ({ name: s.name, category: s.category, _id: s._id })))
  })
)

server.tool(
  'list_components',
  'List components in a project',
  { project: z.string() },
  guard(async ({ project }) => {
    const proj = await getProject(project)
    const comps = await client.findAll(tracker.class.Component, { space: proj._id })
    return ok(comps.map((c) => ({ label: c.label, _id: c._id })))
  })
)

server.tool(
  'list_milestones',
  'List milestones in a project',
  { project: z.string() },
  guard(async ({ project }) => {
    const proj = await getProject(project)
    const ms = await client.findAll(tracker.class.Milestone, { space: proj._id })
    return ok(ms.map((m) => ({
      label: m.label,
      status: m.status,
      targetDate: m.targetDate ? new Date(m.targetDate).toISOString().slice(0, 10) : null,
      _id: m._id,
    })))
  })
)

server.tool(
  'list_labels',
  'List available issue labels (tags)',
  { search: z.string().optional() },
  guard(async ({ search }) => {
    const els = await client.findAll(tags.class.TagElement, { targetClass: tracker.class.Issue })
    const filtered = search ? els.filter((t) => t.title.toLowerCase().includes(search.toLowerCase())) : els
    return ok(filtered.map((t) => ({ title: t.title, color: t.color, _id: t._id })))
  })
)

// ===== search / read =====

server.tool(
  'search_issues',
  'Search issues in a project with rich filters. All filters combine with AND.',
  {
    project: z.string().describe('Project identifier, e.g. OZ'),
    titleSearch: z.string().optional().describe('Case-insensitive title substring'),
    assignee: z.string().optional().describe('Assignee name substring'),
    unassigned: z.boolean().optional().describe('Only issues with no assignee'),
    status: z.string().optional().describe('Exact status name, e.g. Todo, In Progress, Done'),
    priority: z.enum(['NoPriority', 'Urgent', 'High', 'Medium', 'Low']).optional(),
    component: z.string().optional().describe('Component label substring'),
    milestone: z.string().optional().describe('Milestone label substring'),
    label: z.string().optional().describe('Label (tag) title substring'),
    parent: z.string().optional().describe('Parent issue identifier — list its sub-issues'),
    modifiedAfter: z.string().optional().describe('ISO date — only issues modified after this'),
    dueBefore: z.string().optional().describe('ISO date — only issues due before this'),
    limit: z.number().int().positive().max(200).default(50),
  },
  guard(async (a) => {
    const proj = await getProject(a.project)
    const query = { space: proj._id }
    if (a.assignee) query.assignee = (await findPerson(a.assignee))._id
    if (a.unassigned) query.assignee = null
    if (a.status) query.status = (await findStatus(proj, a.status))._id
    if (a.priority) query.priority = PRIORITY[a.priority]
    if (a.component) query.component = (await findComponent(proj, a.component))._id
    if (a.milestone) query.milestone = (await findMilestone(proj, a.milestone))._id
    if (a.parent) query.attachedTo = (await getIssue(proj, a.parent))._id
    if (a.modifiedAfter) query.modifiedOn = { $gt: new Date(a.modifiedAfter).getTime() }
    if (a.dueBefore) query.dueDate = { $lt: new Date(a.dueBefore).getTime(), $ne: null }

    let issues = await client.findAll(tracker.class.Issue, query, {
      limit: a.titleSearch || a.label ? 200 : a.limit,
      sort: { modifiedOn: SortingOrder.Descending },
    })
    if (a.titleSearch) {
      const q = a.titleSearch.toLowerCase()
      issues = issues.filter((i) => i.title.toLowerCase().includes(q))
    }
    if (a.label) {
      const q = a.label.toLowerCase()
      const refs = await client.findAll(tags.class.TagReference, { attachedToClass: tracker.class.Issue })
      const tagged = new Set(refs.filter((r) => r.title.toLowerCase().includes(q)).map((r) => r.attachedTo))
      issues = issues.filter((i) => tagged.has(i._id))
    }
    issues = issues.slice(0, a.limit)
    return ok(await Promise.all(issues.map(issueSummary)))
  })
)

server.tool(
  'get_issue',
  'Get full details of one issue: description, labels, sub-issues, attachment/comment counts. ' +
    'Images in the description or attached are returned as viewable images; PDFs are returned as extracted text.',
  { project: z.string(), identifier: z.string(), ...mediaOpts },
  guard(async ({ project, identifier, ...opts }) => {
    const proj = await getProject(project)
    const issue = await getIssue(proj, identifier)
    let description = null
    let descMedia = {}
    if (issue.description != null && issue.description !== '') {
      try {
        const markup = await client.fetchMarkup(
          tracker.class.Issue, issue._id, 'description', issue.description, 'markup'
        )
        ;({ markdown: description, ...descMedia } = parseMarkup(markup))
      } catch {
        description = '(could not fetch description)'
      }
    }
    const labelRefs = await client.findAll(tags.class.TagReference, { attachedTo: issue._id })
    const subIssues = await client.findAll(tracker.class.Issue, { attachedTo: issue._id })
    const parent = issue.attachedTo !== tracker.ids.NoParent
      ? await client.findOne(tracker.class.Issue, { _id: issue.attachedTo })
      : undefined
    const summary = {
      ...(await issueSummary(issue)),
      description,
      labels: labelRefs.map((l) => l.title),
      milestone: issue.milestone,
      estimation: issue.estimation,
      parent: parent?.identifier ?? null,
      subIssues: subIssues.map((s) => s.identifier),
      comments: issue.comments ?? 0,
      attachments: issue.attachments ?? 0,
      ...(await issueRelations(ctx, issue)),
      createdOn: issue.createdOn,
    }
    if (!opts.includeImages && !opts.includePdfs) return ok(summary)

    const atts = await client.findAll(attachment.class.Attachment, { attachedTo: issue._id })
    const { blocks, reports } = await loadMedia(getStorage, mediaSources(descMedia, atts, 'card'), opts)
    return okWithMedia({ ...summary, ...reports }, blocks)
  })
)

// ===== create / update =====

server.tool(
  'create_issue',
  'Create an issue. Supports assignee, component, milestone, priority, due date, labels, parent (sub-issue), markdown description.',
  {
    project: z.string().describe('Project identifier, e.g. OZ'),
    title: z.string(),
    description: z.string().optional().describe('Markdown description'),
    assignee: z.string().optional().describe('Assignee name substring'),
    priority: z.enum(['NoPriority', 'Urgent', 'High', 'Medium', 'Low']).default('NoPriority'),
    component: z.string().optional().describe('Component label substring'),
    milestone: z.string().optional().describe('Milestone label substring'),
    dueDate: z.string().optional().describe('Due date, ISO format e.g. 2026-08-01'),
    parent: z.string().optional().describe('Parent issue identifier to create a sub-issue'),
    status: z.string().optional().describe('Status name; defaults to project default'),
  },
  guard(async (a) => {
    const proj = await getProject(a.project)
    const created = await createIssue(proj, {
      title: a.title,
      description: a.description ? { markdown: a.description } : undefined,
      assignee: a.assignee ? (await findPerson(a.assignee))._id : null,
      component: a.component ? (await findComponent(proj, a.component))._id : null,
      milestone: a.milestone ? (await findMilestone(proj, a.milestone))._id : null,
      status: a.status ? (await findStatus(proj, a.status))._id : undefined,
      priority: PRIORITY[a.priority],
      dueDate: a.dueDate ? new Date(a.dueDate).getTime() : null,
      parentIssue: a.parent ? await getIssue(proj, a.parent) : undefined,
    })
    return ok(created)
  })
)

server.tool(
  'update_issue',
  'Update any field of an issue: title, description, assignee, status, priority, component, milestone, due date, estimation',
  {
    project: z.string(),
    identifier: z.string(),
    title: z.string().optional(),
    description: z.string().optional().describe('New markdown description (replaces existing)'),
    assignee: z.string().nullable().optional().describe('Assignee name substring, null to unassign'),
    status: z.string().optional().describe('Status name, e.g. Todo, In Progress, Done'),
    priority: z.enum(['NoPriority', 'Urgent', 'High', 'Medium', 'Low']).optional(),
    component: z.string().nullable().optional().describe('Component label substring, null to clear'),
    milestone: z.string().nullable().optional().describe('Milestone label substring, null to clear'),
    dueDate: z.string().nullable().optional().describe('ISO date, null to clear'),
    estimation: z.number().nonnegative().optional().describe('Estimation in hours'),
  },
  guard(async (a) => {
    const proj = await getProject(a.project)
    const issue = await getIssue(proj, a.identifier)
    const update = await buildIssueUpdate(proj, a)
    if (a.description !== undefined) {
      // NOTE: don't use the markdown() helper here — the SDK's processMarkup
      // assigns the upload promise without awaiting it (bug in 0.7.423),
      // which stores `{}` instead of a markup ref. Upload explicitly instead.
      update.description = await client.uploadMarkup(
        tracker.class.Issue, issue._id, 'description', a.description, 'markdown'
      )
    }
    if (Object.keys(update).length === 0) return fail('Nothing to update')
    await client.updateDoc(tracker.class.Issue, proj._id, issue._id, update)
    return ok({ identifier: a.identifier, updated: Object.keys(update) })
  })
)

server.tool(
  'delete_issue',
  'Delete an issue permanently (cannot be undone)',
  { project: z.string(), identifier: z.string() },
  guard(async ({ project, identifier }) => {
    const proj = await getProject(project)
    const issue = await getIssue(proj, identifier)
    // removeCollection keeps the parent's sub-issue counter in sync
    await client.removeCollection(issue._class, issue.space, issue._id, issue.attachedTo, issue.attachedToClass, issue.collection)
    return ok({ identifier, deleted: true })
  })
)

// ===== labels =====

server.tool(
  'add_label',
  'Attach a label (tag) to an issue; creates the label if it does not exist',
  { project: z.string(), identifier: z.string(), label: z.string() },
  guard(async ({ project, identifier, label }) => {
    const proj = await getProject(project)
    const issue = await getIssue(proj, identifier)
    const els = await client.findAll(tags.class.TagElement, { targetClass: tracker.class.Issue })
    let el = els.find((t) => t.title.toLowerCase() === label.toLowerCase())
    if (el === undefined) {
      const elId = generateId()
      await client.createDoc(tags.class.TagElement, core.space.Workspace, {
        title: label,
        targetClass: tracker.class.Issue,
        description: '',
        color: Math.floor(Math.random() * 9),
        category: 'tracker:category:Other',
      }, elId)
      el = { _id: elId, title: label, color: 0 }
    }
    await attachTag(issue, el)
    return ok({ identifier, label: el.title })
  })
)

server.tool(
  'remove_label',
  'Remove a label from an issue',
  { project: z.string(), identifier: z.string(), label: z.string() },
  guard(async ({ project, identifier, label }) => {
    const proj = await getProject(project)
    const issue = await getIssue(proj, identifier)
    const refs = await client.findAll(tags.class.TagReference, { attachedTo: issue._id })
    const ref = refs.find((r) => r.title.toLowerCase() === label.toLowerCase())
    if (ref === undefined) return fail(`Label '${label}' not on ${identifier}`)
    await client.removeCollection(
      tags.class.TagReference, proj._id, ref._id, issue._id, tracker.class.Issue, 'labels'
    )
    return ok({ identifier, removed: label })
  })
)

// ===== attachments =====

server.tool(
  'add_attachment',
  'Upload a local file as an attachment on an issue',
  {
    project: z.string(),
    identifier: z.string(),
    filePath: z.string().describe('Absolute path of the file to upload'),
  },
  guard(async ({ project, identifier, filePath }) => {
    const issue = await getIssue(await getProject(project), identifier)
    await validateFiles([filePath])
    const [file] = await attachFiles(ctx, issue, [filePath])
    return ok({ identifier, attached: file.name, size: file.size, blobId: file.blobId })
  })
)

server.tool(
  'list_attachments',
  'List attachments on an issue',
  { project: z.string(), identifier: z.string() },
  guard(async ({ project, identifier }) => {
    const proj = await getProject(project)
    const issue = await getIssue(proj, identifier)
    const atts = await client.findAll(attachment.class.Attachment, { attachedTo: issue._id })
    return ok(atts.map((x) => ({ name: x.name, size: x.size, type: x.type, _id: x._id })))
  })
)

// ===== milestones (PM) =====

server.tool(
  'create_milestone',
  'Create a milestone in a project',
  {
    project: z.string(),
    label: z.string(),
    targetDate: z.string().describe('Target date, ISO format e.g. 2026-09-01'),
  },
  guard(async ({ project, label, targetDate }) => {
    const proj = await getProject(project)
    const id = generateId()
    await client.createDoc(tracker.class.Milestone, proj._id, {
      label,
      status: 0, // Planned
      targetDate: new Date(targetDate).getTime(),
      comments: 0,
      attachments: 0,
    }, id)
    return ok({ label, _id: id })
  })
)

// ===== modules =====

registerCommentTools(server, ctx)
registerTimeTools(server, ctx)
registerTodoTools(server, ctx)
registerRelationTools(server, ctx)
registerNotificationTools(server, ctx)
registerSearchTools(server, ctx)
registerMeTools(server, ctx)
registerIssueExtraTools(server, ctx)
registerFileTools(server, ctx)
registerActivityTools(server, ctx)
registerReportTools(server, ctx)

// ---------- start ----------

const transport = new StdioServerTransport()
await server.connect(transport)

async function shutdown() {
  try {
    await client.close()
  } finally {
    process.exit(0)
  }
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
process.stdin.on('close', shutdown) // exit when the MCP client disconnects
