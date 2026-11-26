/**
 * Shared media plumbing for tools that return card / comment content:
 * markup parsing, the image+PDF tool options, and loading media blocks.
 */
import { z } from 'zod'
import { createRequire } from 'node:module'
import { collectImageIds, isImageAttachment, loadImages, DEFAULT_MAX_IMAGES } from './images.js'
import { collectPdfIds, isPdfAttachment, loadPdfs, DEFAULT_MAX_PDFS, DEFAULT_MAX_PDF_CHARS } from './pdfs.js'

const require = createRequire(import.meta.url)
const { markupToMarkdown } = require('@hcengineering/text-markdown')
const { markupToJSON } = require('@hcengineering/text')

/** markup string (inline JSON) → { markdown, imageIds, pdfIds } */
export function parseMarkup(markup) {
  const json = markupToJSON(markup)
  return { markdown: markupToMarkdown(json), imageIds: collectImageIds(json), pdfIds: collectPdfIds(json) }
}

export const mediaOpts = {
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
export function mediaSources({ imageIds = [], pdfIds = [] }, atts, where, extra = {}) {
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

/** Merge several { images, pdfs } source sets into one. */
export const mergeSources = (sets) => ({
  images: sets.flatMap((s) => s.images),
  pdfs: sets.flatMap((s) => s.pdfs),
})

/**
 * Download images and PDFs per the tool options; returns blocks + JSON reports.
 * @param {() => Promise<object>} getStorage lazy storage client factory
 */
export async function loadMedia(getStorage, { images, pdfs }, o) {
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
