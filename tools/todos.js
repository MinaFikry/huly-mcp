/**
 * Planner to-dos: list, create (standalone or linked to an issue), complete / reopen.
 */
import { z } from 'zod'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const time = require('@hcengineering/time').default
const { ToDoPriority } = require('@hcengineering/time')
const tracker = require('@hcengineering/tracker').default
const { SortingOrder } = require('@hcengineering/core')
const { makeRank } = require('@hcengineering/rank')
const { markdownToMarkup } = require('@hcengineering/text-markdown')
const { jsonToMarkup } = require('@hcengineering/text')

const PRIORITIES = ['Urgent', 'High', 'Medium', 'Low', 'NoPriority']

const isoOrNull = (ms) => (ms ? new Date(ms).toISOString() : null)

/** Format ToDo docs for output (issue identifiers resolved in one batch). */
export async function todoRows({ issueRefs, personName }, todos) {
  const refs = await issueRefs(todos.filter((t) => t.attachedToClass === tracker.class.Issue).map((t) => t.attachedTo))
  const rows = []
  for (const t of todos) {
    rows.push({
      title: t.title,
      done: t.doneOn != null,
      doneOn: isoOrNull(t.doneOn),
      priority: ToDoPriority[t.priority] ?? t.priority,
      person: await personName(t.user),
      issue: refs.get(t.attachedTo)?.identifier ?? null,
      dueDate: isoOrNull(t.dueDate),
      createdOn: isoOrNull(t.createdOn),
      _id: t._id,
    })
  }
  return rows
}

export function registerTodoTools(server, ctx) {
  const { client, ok, guard, getProject, getIssue, resolvePerson } = ctx

  server.tool(
    'list_todos',
    'List Planner to-dos for a person (default: you). Filter by status, project or issue.',
    {
      person: z.string().optional().describe('Name of the person (default: you)'),
      status: z.enum(['open', 'done', 'all']).default('open'),
      project: z.string().optional(),
      identifier: z.string().optional().describe('Only to-dos linked to this issue; requires project'),
      limit: z.number().int().positive().max(500).default(50),
    },
    guard(async ({ person, status, project, identifier, limit }) => {
      if (identifier !== undefined && project === undefined) throw new Error('identifier requires project')
      const owner = await resolvePerson(person)
      const query = { user: owner._id }
      if (status === 'open') query.doneOn = null
      if (status === 'done') query.doneOn = { $ne: null }
      if (project !== undefined) {
        const proj = await getProject(project)
        query.attachedSpace = proj._id
        if (identifier !== undefined) query.attachedTo = (await getIssue(proj, identifier))._id
      }
      const todos = await client.findAll(time.class.ToDo, query, {
        limit, total: true,
        sort: status === 'done' ? { doneOn: SortingOrder.Descending } : { rank: SortingOrder.Ascending },
      })
      return ok({ person: owner.name, count: todos.length, totalMatching: todos.total, todos: await todoRows(ctx, todos) })
    })
  )

  server.tool(
    'create_todo',
    'Create a Planner to-do for a person (default: you). Link it to an issue by passing project + identifier.',
    {
      title: z.string().min(1).max(500),
      description: z.string().max(10000).optional().describe('Markdown'),
      person: z.string().optional().describe('Name of the person (default: you)'),
      project: z.string().optional(),
      identifier: z.string().optional().describe('Issue to link the to-do to; requires project'),
      priority: z.enum(PRIORITIES).default('NoPriority'),
    },
    guard(async ({ title, description, person, project, identifier, priority }) => {
      if ((project === undefined) !== (identifier === undefined)) {
        throw new Error('project and identifier must be given together')
      }
      const owner = await resolvePerson(person)
      const first = await client.findOne(time.class.ToDo, { user: owner._id, doneOn: null }, { sort: { rank: SortingOrder.Ascending } })
      const base = {
        title,
        description: description ? jsonToMarkup(markdownToMarkup(description)) : '',
        priority: ToDoPriority[priority],
        visibility: 'public',
        workslots: 0,
        doneOn: null,
        user: owner._id,
        rank: makeRank(undefined, first?.rank), // new to-dos go to the top, like the Planner UI
      }
      if (identifier === undefined) {
        const id = await client.addCollection(time.class.ToDo, time.space.ToDos, time.ids.NotAttached, time.class.ToDo, 'todos', base)
        return ok({ created: title, person: owner.name, issue: null, _id: id })
      }
      const proj = await getProject(project)
      const issue = await getIssue(proj, identifier)
      const id = await client.addCollection(
        time.class.ProjectToDo, time.space.ToDos, issue._id, tracker.class.Issue, 'todos',
        { ...base, attachedSpace: issue.space }
      )
      return ok({ created: title, person: owner.name, issue: identifier, _id: id })
    })
  )

  server.tool(
    'complete_todo',
    'Mark a Planner to-do as done (or reopen it). Pass the to-do _id, or project + identifier to act on your open to-do for that issue. ' +
      'Note: Huly automation may move the linked issue to In Progress when its to-do is completed.',
    {
      todoId: z.string().optional(),
      project: z.string().optional(),
      identifier: z.string().optional(),
      reopen: z.boolean().default(false).describe('true to mark the to-do as not done again'),
    },
    guard(async ({ todoId, project, identifier, reopen }) => {
      let todo
      if (todoId !== undefined) {
        todo = await client.findOne(time.class.ToDo, { _id: todoId })
      } else if (project !== undefined && identifier !== undefined) {
        const issue = await getIssue(await getProject(project), identifier)
        const me = await resolvePerson()
        // oldest-ranked first, so repeated calls work through them in Planner order
        todo = await client.findOne(time.class.ToDo, {
          attachedTo: issue._id, user: me._id, doneOn: reopen ? { $ne: null } : null,
        }, { sort: reopen ? { doneOn: SortingOrder.Descending } : { rank: SortingOrder.Ascending } })
      } else {
        throw new Error('Pass todoId, or project + identifier')
      }
      if (todo === undefined) throw new Error('To-do not found')
      const doneOn = reopen ? null : Date.now()
      await client.updateDoc(todo._class, todo.space, todo._id, { doneOn })
      return ok({ title: todo.title, done: !reopen, doneOn: isoOrNull(doneOn), _id: todo._id })
    })
  )
}
