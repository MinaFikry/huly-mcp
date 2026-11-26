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
import { readFile } from 'node:fs/promises'
import { basename, extname } from 'node:path'

// Huly packages are CJS — import via require
const require = createRequire(import.meta.url)
const { connect, connectStorage, NodeWebSocketFactory } = require('@hcengineering/api-client')
const tracker = require('@hcengineering/tracker').default
const contact = require('@hcengineering/contact').default
const chunter = require('@hcengineering/chunter').default
const attachment = require('@hcengineering/attachment').default
const tags = require('@hcengineering/tags').default
const core = require('@hcengineering/core').default
const { SortingOrder, generateId } = require('@hcengineering/core')
const { makeRank } = require('@hcengineering/rank')
const { markdownToMarkup, markupToMarkdown } = require('@hcengineering/text-markdown')
const { jsonToMarkup, markupToJSON } = require('@hcengineering/text')
import { collectImageIds, isImageAttachment, loadImages, DEFAULT_MAX_IMAGES } from './images.js'
import { collectPdfIds, isPdfAttachment, loadPdfs, DEFAULT_MAX_PDFS, DEFAULT_MAX_PDF_CHARS } from './pdfs.js'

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

// storage client is lazy — only needed for attachments
let storagePromise
function getStorage() {
  storagePromise ??= connectStorage(HULY_URL, auth)
  return storagePromise
}

// ---------- constants ----------

const PRIORITY = { NoPriority: 0, Urgent: 1, High: 2, Medium: 3, Low: 4 }
const PRIORITY_NAME = Object.fromEntries(Object.entries(PRIORITY).map(([k, v]) => [v, k]))
const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown',
  '.json': 'application/json', '.zip': 'application/zip', '.mp4': 'video/mp4', '.csv': 'text/csv',
}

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

// wrap handler: turn thrown errors into MCP error results instead of crashes
// markup string (inline JSON) → { markdown, imageIds, pdfIds }
function parseMarkup(markup) {
  const json = markupToJSON(markup)
  return { markdown: markupToMarkdown(json), imageIds: collectImageIds(json), pdfIds: collectPdfIds(json) }
}

const mediaOpts = {
  includeImages: z.boolean().default(true).describe('Download embedded/attached images so they can be viewed'),
  maxImages: z.number().int().min(0).max(30).default(DEFAULT_MAX_IMAGES),
  includePdfs: z.boolean().default(true).describe('Download embedded/attached PDFs and return their text'),
  maxPdfs: z.number().int().min(0).max(20).default(DEFAULT_MAX_PDFS),
  maxPdfChars: z.number().int().min(500).max(200000).default(DEFAULT_MAX_PDF_CHARS)
    .describe('Max characters of text returned per PDF'),
}

/**
 * Build image + PDF download sources from inline markup ids and Attachment docs.
 * Attachments already referenced inline are skipped to avoid duplicates.
 */
function mediaSources({ imageIds = [], pdfIds = [] }, atts, where, extra = {}) {
  const inline = new Set([...imageIds, ...pdfIds])
  const attached = atts.filter((a) => !inline.has(a.file))
  const fromAtts = (pred) => attached.filter(pred)
    .map((a) => ({ blobId: a.file, ...extra, label: `attachment ${a.name} on ${where}` }))
  return {
    images: [
      ...imageIds.map((blobId) => ({ blobId, ...extra, label: `inline image in ${where}` })),
      ...fromAtts(isImageAttachment),
    ],
    pdfs: [
      ...pdfIds.map((blobId) => ({ blobId, ...extra, label: `inline PDF in ${where}` })),
      ...fromAtts(isPdfAttachment),
    ],
  }
}

/** Download images and PDFs per the tool options; returns blocks + JSON reports. */
async function loadMedia({ images, pdfs }, o) {
  const wantImages = o.includeImages && images.length > 0
  const wantPdfs = o.includePdfs && pdfs.length > 0
  if (!wantImages && !wantPdfs) return { blocks: [], reports: {} }
  const storage = await getStorage()
  const img = wantImages ? await loadImages(storage, images, o.maxImages) : { blocks: [], report: undefined }
  const pdf = wantPdfs
    ? await loadPdfs(storage, pdfs, { maxPdfs: o.maxPdfs, maxChars: o.maxPdfChars })
    : { blocks: [], report: undefined }
  return {
    blocks: [...img.blocks, ...pdf.blocks],
    reports: { images: img.report, pdfs: pdf.report },
  }
}

const guard = (fn) => async (args) => {
  try {
    return await fn(args)
  } catch (e) {
    return fail(e.message)
  }
}

// ---------- server ----------

const server = new McpServer({ name: 'huly-mine', version: '2.0.0' })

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
      createdOn: issue.createdOn,
    }
    if (!opts.includeImages && !opts.includePdfs) return ok(summary)

    const atts = await client.findAll(attachment.class.Attachment, { attachedTo: issue._id })
    const { blocks, reports } = await loadMedia(mediaSources(descMedia, atts, 'card'), opts)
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
    const assigneeRef = a.assignee ? (await findPerson(a.assignee))._id : null
    const componentRef = a.component ? (await findComponent(proj, a.component))._id : null
    const milestoneRef = a.milestone ? (await findMilestone(proj, a.milestone))._id : null
    const statusRef = a.status ? (await findStatus(proj, a.status))._id : proj.defaultIssueStatus
    const parentIssue = a.parent ? await getIssue(proj, a.parent) : undefined

    const incResult = await client.updateDoc(
      tracker.class.Project, core.space.Space, proj._id, { $inc: { sequence: 1 } }, true
    )
    const number = incResult.object.sequence
    const identifier = `${proj.identifier}-${number}`
    const lastOne = await client.findOne(
      tracker.class.Issue, { space: proj._id }, { sort: { rank: SortingOrder.Descending } }
    )

    const issueId = generateId()
    // upload description markup explicitly (see note in update_issue about the SDK bug)
    const descriptionRef = a.description
      ? await client.uploadMarkup(tracker.class.Issue, issueId, 'description', a.description, 'markdown')
      : null

    const attachedTo = parentIssue ? parentIssue._id : proj._id
    const attachedToClass = parentIssue ? tracker.class.Issue : tracker.class.Project
    const collection = parentIssue ? 'subIssues' : 'issues'
    const parents = parentIssue
      ? [
          ...(parentIssue.parents || []),
          {
            parentId: parentIssue._id,
            parentTitle: parentIssue.title,
            space: proj._id,
            identifier: parentIssue.identifier,
          }
        ]
      : []

    await client.addCollection(
      tracker.class.Issue,
      proj._id,
      attachedTo,
      attachedToClass,
      collection,
      {
        title: a.title,
        description: descriptionRef,
        assignee: assigneeRef,
        component: componentRef,
        milestone: milestoneRef,
        number,
        identifier,
        priority: PRIORITY[a.priority],
        rank: makeRank(lastOne?.rank, undefined),
        status: statusRef,
        kind: tracker.taskTypes.Issue,
        doneState: null,
        dueDate: a.dueDate ? new Date(a.dueDate).getTime() : null,
        comments: 0,
        subIssues: 0,
        parents,
        reportedTime: 0,
        remainingTime: 0,
        estimation: 0,
        reports: 0,
        childInfo: [],
      },
      issueId
    )
    return ok({ identifier, issueId })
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
    const update = {}
    if (a.title !== undefined) update.title = a.title
    if (a.assignee !== undefined) {
      update.assignee = a.assignee === null ? null : (await findPerson(a.assignee))._id
    }
    if (a.status !== undefined) update.status = (await findStatus(proj, a.status))._id
    if (a.priority !== undefined) update.priority = PRIORITY[a.priority]
    if (a.component !== undefined) {
      update.component = a.component === null ? null : (await findComponent(proj, a.component))._id
    }
    if (a.milestone !== undefined) {
      update.milestone = a.milestone === null ? null : (await findMilestone(proj, a.milestone))._id
    }
    if (a.dueDate !== undefined) {
      update.dueDate = a.dueDate === null ? null : new Date(a.dueDate).getTime()
    }
    if (a.estimation !== undefined) update.estimation = a.estimation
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
    await client.removeDoc(tracker.class.Issue, proj._id, issue._id)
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
    await client.addCollection(
      tags.class.TagReference, proj._id, issue._id, tracker.class.Issue, 'labels',
      { title: el.title, tag: el._id, color: el.color ?? 0 }
    )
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

// ===== comments =====

server.tool(
  'add_comment',
  'Add a markdown comment to an issue',
  { project: z.string(), identifier: z.string(), message: z.string().describe('Markdown comment body') },
  guard(async ({ project, identifier, message }) => {
    const proj = await getProject(project)
    const issue = await getIssue(proj, identifier)
    const commentId = generateId()
    const markup = jsonToMarkup(markdownToMarkup(message))
    await client.addCollection(
      chunter.class.ChatMessage, proj._id, issue._id, tracker.class.Issue, 'comments',
      { message: markup, attachments: 0 },
      commentId
    )
    return ok({ identifier, commentId })
  })
)

server.tool(
  'list_comments',
  'List comments on an issue (markdown). Images in comments are returned as viewable images; PDFs as extracted text.',
  {
    project: z.string(),
    identifier: z.string(),
    limit: z.number().int().positive().max(100).default(30),
    ...mediaOpts,
  },
  guard(async ({ project, identifier, limit, ...opts }) => {
    const proj = await getProject(project)
    const issue = await getIssue(proj, identifier)
    const msgs = await client.findAll(
      chunter.class.ChatMessage,
      { attachedTo: issue._id },
      { limit, sort: { createdOn: SortingOrder.Ascending } }
    )
    const out = []
    const sources = { images: [], pdfs: [] }
    for (const m of msgs) {
      let text = m.message
      let media = {}
      try {
        ;({ markdown: text, ...media } = parseMarkup(m.message))
      } catch {
        // legacy comments stored a collaborator blob ref instead of inline markup
        try {
          const markup = await client.fetchMarkup(chunter.class.ChatMessage, m._id, 'message', m.message, 'markup')
          ;({ markdown: text, ...media } = parseMarkup(markup))
        } catch { /* return raw as last resort */ }
      }
      let author = m.createdBy ?? null
      if (m.createdBy != null) {
        // createdBy is a social id — resolve via SocialIdentity → Person
        const social = await client.findOne(contact.class.SocialIdentity, { _id: m.createdBy })
        const person = social != null
          ? await client.findOne(contact.class.Person, { _id: social.attachedTo })
          : await client.findOne(contact.class.Person, { personUuid: m.createdBy })
        if (person?.name != null) author = person.name
      }
      const createdOn = m.createdOn ? new Date(m.createdOn).toISOString() : null
      const atts = (m.attachments ?? 0) > 0
        ? await client.findAll(attachment.class.Attachment, { attachedTo: m._id })
        : []
      const who = `comment by ${author ?? 'unknown'} at ${createdOn ?? '?'}`
      const found = mediaSources(media, atts, who, { commentId: m._id })
      sources.images.push(...found.images)
      sources.pdfs.push(...found.pdfs)
      out.push({
        author,
        message: text,
        attachments: atts.map((a) => ({ name: a.name, type: a.type, size: a.size })),
        createdOn,
        _id: m._id,
      })
    }
    const { blocks, reports } = await loadMedia(sources, opts)
    if (blocks.length === 0 && reports.images === undefined && reports.pdfs === undefined) return ok(out)
    return okWithMedia({ comments: out, ...reports }, blocks)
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
    const proj = await getProject(project)
    const issue = await getIssue(proj, identifier)
    const data = await readFile(filePath)
    const name = basename(filePath)
    const contentType = MIME[extname(name).toLowerCase()] ?? 'application/octet-stream'
    const storage = await getStorage()
    const blobId = generateId()
    const blob = await storage.put(blobId, data, contentType, data.length)
    await client.addCollection(
      attachment.class.Attachment, proj._id, issue._id, tracker.class.Issue, 'attachments',
      {
        name,
        file: blob._id,
        size: data.length,
        type: contentType,
        lastModified: Date.now(),
      }
    )
    return ok({ identifier, attached: name, size: data.length, blobId: blob._id })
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
