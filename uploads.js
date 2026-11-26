/**
 * Upload local files to Huly storage and attach them to a document
 * (issue, comment, or thread reply).
 */
import { readFile, stat } from 'node:fs/promises'
import { basename, extname, isAbsolute } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const attachment = require('@hcengineering/attachment').default
const { generateId } = require('@hcengineering/core')

export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024
export const MAX_FILES_PER_CALL = 10

export const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown',
  '.json': 'application/json', '.zip': 'application/zip', '.mp4': 'video/mp4', '.csv': 'text/csv',
}

/** Read and validate a local file before uploading. */
async function readLocalFile(filePath) {
  if (!isAbsolute(filePath)) throw new Error(`File path must be absolute: ${filePath}`)
  const info = await stat(filePath).catch(() => undefined)
  if (info === undefined || !info.isFile()) throw new Error(`Not a file: ${filePath}`)
  if (info.size > MAX_UPLOAD_BYTES) throw new Error(`File too large (max ${MAX_UPLOAD_BYTES / 1024 / 1024}MB): ${filePath}`)
  const name = basename(filePath)
  return { name, data: await readFile(filePath), contentType: MIME[extname(name).toLowerCase()] ?? 'application/octet-stream' }
}

/** Check every path up front so a bad path fails before anything is written. */
export async function validateFiles(filePaths = []) {
  if (filePaths.length > MAX_FILES_PER_CALL) throw new Error(`At most ${MAX_FILES_PER_CALL} files per call`)
  await Promise.all(filePaths.map(async (p) => {
    const info = await stat(p).catch(() => undefined)
    if (!isAbsolute(p) || info === undefined || !info.isFile()) throw new Error(`Not an absolute path to a file: ${p}`)
    if (info.size > MAX_UPLOAD_BYTES) throw new Error(`File too large (max ${MAX_UPLOAD_BYTES / 1024 / 1024}MB): ${p}`)
  }))
}

/**
 * Upload local files and attach them to a document.
 * @param {object} ctx { client, getStorage }
 * @param {{ _id: string, _class: string, space: string }} doc  the document to attach to
 * @param {string[]} filePaths absolute paths
 * @returns {Promise<{ name: string, size: number, type: string, blobId: string }[]>}
 */
export async function attachFiles(ctx, doc, filePaths) {
  const storage = await ctx.getStorage()
  const attached = []
  for (const filePath of filePaths) {
    const { name, data, contentType } = await readLocalFile(filePath)
    const blob = await storage.put(generateId(), data, contentType, data.length)
    await ctx.client.addCollection(attachment.class.Attachment, doc.space, doc._id, doc._class, 'attachments', {
      name, file: blob._id, size: data.length, type: contentType, lastModified: Date.now(),
    })
    attached.push({ name, size: data.length, type: contentType, blobId: blob._id })
  }
  return attached
}
