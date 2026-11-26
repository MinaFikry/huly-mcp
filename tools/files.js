/**
 * Download issue / comment attachments to the local disk.
 */
import { z } from 'zod'
import { createRequire } from 'node:module'
import { mkdir, writeFile, access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, isAbsolute, join } from 'node:path'
import { readStream } from '../images.js'

const require = createRequire(import.meta.url)
const attachment = require('@hcengineering/attachment').default
const chunter = require('@hcengineering/chunter').default

const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024
const MAX_FILES = 30
const DEFAULT_DIR = join(homedir(), 'Downloads', 'huly')

/** Strip path parts and unsafe characters from a stored file name. */
export function safeName(name) {
  const clean = basename(String(name ?? 'file')).replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').trim()
  return clean === '' || clean === '.' || clean === '..' ? 'file' : clean
}

const exists = (p) => access(p).then(() => true, () => false)

/** First free path: name.ext, name-1.ext, name-2.ext, … */
async function freePath(dir, name) {
  const ext = extname(name)
  const stem = name.slice(0, name.length - ext.length)
  for (let i = 0; ; i++) {
    const candidate = join(dir, i === 0 ? name : `${stem}-${i}${ext}`)
    if (!(await exists(candidate))) return candidate
  }
}

export function registerFileTools(server, ctx) {
  const { client, ok, guard, getProject, getIssue, getStorage } = ctx

  server.tool(
    'download_attachment',
    'Save attachments of an issue — on the card or on its comments/replies — to a local folder. ' +
      'Pick by name substring or attachment _id, or all: true. Existing files are never overwritten.',
    {
      project: z.string(),
      identifier: z.string(),
      name: z.string().optional().describe('File name substring, e.g. "spec.pdf"'),
      attachmentId: z.string().optional(),
      all: z.boolean().default(false),
      outDir: z.string().optional().describe(`Absolute folder to save into (default ${DEFAULT_DIR})`),
    },
    guard(async ({ project, identifier, name, attachmentId, all, outDir = DEFAULT_DIR }) => {
      if ([name !== undefined, attachmentId !== undefined, all].filter(Boolean).length !== 1) {
        throw new Error('Pass exactly one of: name, attachmentId, or all: true')
      }
      if (!isAbsolute(outDir)) throw new Error(`outDir must be an absolute path: ${outDir}`)
      const issue = await getIssue(await getProject(project), identifier)
      // comments hang off the issue; thread replies point back to it via objectId
      const [comments, replies] = await Promise.all([
        client.findAll(chunter.class.ChatMessage, { attachedTo: issue._id }),
        client.findAll(chunter.class.ThreadMessage, { objectId: issue._id }),
      ])
      const owners = [issue._id, ...comments.map((m) => m._id), ...replies.map((m) => m._id)]
      const atts = await client.findAll(attachment.class.Attachment, { attachedTo: { $in: owners } })

      const picked = attachmentId !== undefined
        ? atts.filter((a) => a._id === attachmentId)
        : name !== undefined
          ? atts.filter((a) => a.name?.toLowerCase().includes(name.toLowerCase()))
          : atts
      if (picked.length === 0) {
        throw new Error(`No matching attachment. Available: ${atts.map((a) => a.name).join(', ') || 'none'}`)
      }
      if (picked.length > MAX_FILES) throw new Error(`${picked.length} files match; narrow it down (max ${MAX_FILES})`)

      await mkdir(outDir, { recursive: true })
      const storage = await getStorage()
      const saved = []
      for (const a of picked) {
        const data = await readStream(await storage.get(a.file), MAX_DOWNLOAD_BYTES)
        const path = await freePath(outDir, safeName(a.name))
        await writeFile(path, data, { flag: 'wx' }) // wx: fail rather than overwrite
        saved.push({ name: a.name, path, size: data.length, on: a.attachedTo === issue._id ? 'card' : 'comment' })
      }
      return ok({ identifier, saved })
    })
  )
}
