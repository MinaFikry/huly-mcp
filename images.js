/**
 * Image helpers: find images embedded in Huly markup / attachments and
 * download them as MCP `image` content blocks so the model can actually see them.
 */

// Claude rejects images over ~5MB (base64); keep raw bytes safely below that.
export const MAX_IMAGE_BYTES = 3.5 * 1024 * 1024
export const DEFAULT_MAX_IMAGES = 10

const SUPPORTED_MIME = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

/**
 * Walk a ProseMirror/markup JSON tree and collect blob ids of image nodes.
 * @param {unknown} node
 * @returns {string[]} unique file ids in document order
 */
export function collectImageIds(node) {
  return collectFileIds(node, (n) => n.type === 'image')
}

/**
 * Collect unique `file-id`s of markup nodes matching a predicate, in document order.
 * @param {unknown} node
 * @param {(n: any) => boolean} match
 * @returns {string[]}
 */
export function collectFileIds(node, match) {
  const ids = []
  const walk = (n) => {
    if (n == null || typeof n !== 'object') return
    const fileId = n.attrs?.['file-id']
    if (match(n) && typeof fileId === 'string' && fileId !== '') ids.push(fileId)
    if (Array.isArray(n.content)) n.content.forEach(walk)
  }
  walk(node)
  return [...new Set(ids)]
}

/** Detect image mime type from magic bytes; returns undefined if unknown. */
export function sniffMime(buf) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.length >= 6 && buf.subarray(0, 4).toString('ascii') === 'GIF8') return 'image/gif'
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  return undefined
}

export async function readStream(stream, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.length
    if (size > limit) {
      stream.destroy?.()
      throw new Error(`file larger than ${Math.round(limit / 1024 / 1024 * 10) / 10}MB`)
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

/**
 * Download one blob and turn it into an MCP image block.
 * @param {{ get(id: string): Promise<AsyncIterable<Buffer>> }} storage
 * @param {string} blobId
 * @returns {Promise<{ block?: object, error?: string, mimeType?: string, size?: number }>}
 */
export async function fetchImageBlock(storage, blobId) {
  try {
    const buf = await readStream(await storage.get(blobId), MAX_IMAGE_BYTES)
    const mimeType = sniffMime(buf)
    if (mimeType === undefined || !SUPPORTED_MIME.has(mimeType)) {
      return { error: 'unsupported image format (only png/jpeg/gif/webp can be shown)' }
    }
    return {
      block: { type: 'image', data: buf.toString('base64'), mimeType },
      mimeType,
      size: buf.length,
    }
  } catch (e) {
    return { error: e?.message ?? String(e) }
  }
}

/** True when an Attachment doc looks like an image. */
export const isImageAttachment = (att) =>
  typeof att?.type === 'string' && att.type.startsWith('image/')

/**
 * Download a list of image sources into labelled MCP content blocks.
 * Each source: { blobId, label }. Returns { blocks, report } where report is
 * a JSON-friendly summary (one entry per source) to embed in the text result.
 */
export async function loadImages(storage, sources, maxImages = DEFAULT_MAX_IMAGES) {
  const blocks = []
  const report = []
  for (const [i, src] of sources.entries()) {
    if (i >= maxImages) {
      report.push({ ...src, shown: false, reason: `skipped: maxImages=${maxImages} reached` })
      continue
    }
    const res = await fetchImageBlock(storage, src.blobId)
    if (res.block === undefined) {
      report.push({ ...src, shown: false, reason: res.error })
      continue
    }
    const index = blocks.length / 2 + 1
    blocks.push({ type: 'text', text: `[image ${index}] ${src.label}` }, res.block)
    report.push({ ...src, shown: true, image: index, mimeType: res.mimeType, size: res.size })
  }
  return { blocks, report }
}
