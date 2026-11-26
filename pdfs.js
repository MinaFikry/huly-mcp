/**
 * PDF helpers: find PDFs embedded in Huly markup / attachments, download them,
 * and return their extracted text as MCP text blocks.
 */
// unpdf is loaded on first use, so a load problem only affects PDF reading, not the whole server
let unpdfPromise
const loadUnpdf = () => (unpdfPromise ??= import('unpdf').catch((e) => {
  unpdfPromise = undefined
  throw new Error(`PDF support unavailable: ${e.message}`)
}))
import { collectFileIds, readStream, MAX_IMAGE_BYTES } from './images.js'
import { encodePng } from './png.js'

export const MAX_PDF_BYTES = 20 * 1024 * 1024
export const DEFAULT_MAX_PDFS = 5
export const DEFAULT_MAX_PDF_CHARS = 20000
// scanned-PDF fallback: how many pages / images to turn into viewable images
const SCAN_MAX_PAGES = 3
const SCAN_MAX_IMAGES = 3
const SCAN_MIN_SIDE = 32 // skip icons / decorations

const isPdfName = (name) => typeof name === 'string' && name.toLowerCase().endsWith('.pdf')

/** Blob ids of PDF `file` nodes in a markup JSON tree. */
export function collectPdfIds(node) {
  return collectFileIds(node, (n) =>
    n.type === 'file' &&
    (n.attrs?.['data-file-type'] === 'application/pdf' || isPdfName(n.attrs?.['data-file-name'])))
}

/** True when an Attachment doc looks like a PDF. */
export const isPdfAttachment = (att) => att?.type === 'application/pdf' || isPdfName(att?.name)

const isPdfBytes = (buf) => buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-'

/**
 * For PDFs with no text layer (scans, screenshots): pull embedded page images
 * from the first pages and encode them as PNG image blocks.
 */
async function scannedPageImages(pdf, totalPages) {
  const { extractImages } = await loadUnpdf()
  const blocks = []
  for (let page = 1; page <= Math.min(totalPages, SCAN_MAX_PAGES); page++) {
    for (const img of await extractImages(pdf, page)) {
      if (blocks.length >= SCAN_MAX_IMAGES) return blocks
      if (img.width < SCAN_MIN_SIDE || img.height < SCAN_MIN_SIDE) continue
      const png = encodePng(img.data, img.width, img.height)
      if (png.length > MAX_IMAGE_BYTES) continue
      blocks.push({ page, block: { type: 'image', data: png.toString('base64'), mimeType: 'image/png' } })
    }
  }
  return blocks
}

/**
 * Download one PDF and extract its text (or page images if it has no text).
 * @returns {Promise<{ text?: string, pageImages?: object[], pages?: number, truncated?: boolean, size?: number, error?: string }>}
 */
export async function fetchPdfText(storage, blobId, maxChars = DEFAULT_MAX_PDF_CHARS) {
  try {
    const buf = await readStream(await storage.get(blobId), MAX_PDF_BYTES)
    if (!isPdfBytes(buf)) return { error: 'file is not a valid PDF' }
    const { getDocumentProxy, extractText } = await loadUnpdf()
    const pdf = await getDocumentProxy(new Uint8Array(buf))
    try {
      const { totalPages, text } = await extractText(pdf, { mergePages: true })
      const clean = text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
      if (clean !== '') return withText(clean, totalPages, buf.length, maxChars)
      const pageImages = await scannedPageImages(pdf, totalPages)
      if (pageImages.length > 0) return { pageImages, pages: totalPages, size: buf.length }
      return { pages: totalPages, size: buf.length, error: 'no extractable text or images' }
    } finally {
      await pdf.destroy?.()
    }
  } catch (e) {
    return { error: e?.message ?? String(e) }
  }
}

function withText(clean, pages, size, maxChars) {
  const truncated = clean.length > maxChars
  return { text: truncated ? clean.slice(0, maxChars) : clean, pages, truncated, size }
}

/**
 * Download PDFs into labelled MCP text blocks.
 * Each source: { blobId, label }. Returns { blocks, report }.
 */
export async function loadPdfs(storage, sources, { maxPdfs = DEFAULT_MAX_PDFS, maxChars = DEFAULT_MAX_PDF_CHARS } = {}) {
  const blocks = []
  const report = []
  for (const [i, src] of sources.entries()) {
    if (i >= maxPdfs) {
      report.push({ ...src, read: false, reason: `skipped: maxPdfs=${maxPdfs} reached` })
      continue
    }
    const res = await fetchPdfText(storage, src.blobId, maxChars)
    if (res.error !== undefined) {
      report.push({ ...src, read: false, pages: res.pages, reason: res.error })
      continue
    }
    const index = report.filter((r) => r.read).length + 1
    if (res.pageImages !== undefined) {
      blocks.push({ type: 'text', text: `[pdf ${index}] ${src.label} (${res.pages} pages, no text layer — showing page images)` })
      for (const { page, block } of res.pageImages) {
        blocks.push({ type: 'text', text: `[pdf ${index} page ${page}]` }, block)
      }
      report.push({ ...src, read: true, pdf: index, pages: res.pages, size: res.size, mode: 'page-images', images: res.pageImages.length })
      continue
    }
    const note = res.truncated ? `, truncated to ${maxChars} chars` : ''
    blocks.push({ type: 'text', text: `[pdf ${index}] ${src.label} (${res.pages} pages${note})\n\n${res.text}` })
    report.push({ ...src, read: true, pdf: index, pages: res.pages, size: res.size, mode: 'text', truncated: res.truncated })
  }
  return { blocks, report }
}
