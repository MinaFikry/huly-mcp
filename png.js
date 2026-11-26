/**
 * Minimal PNG encoder for raw 8-bit pixel buffers (gray, gray+alpha, RGB, RGBA).
 * Used to turn images extracted from scanned PDFs into viewable MCP image blocks.
 */
import { deflateSync } from 'node:zlib'

const COLOR_TYPE = { 1: 0, 2: 4, 3: 2, 4: 6 } // channels → PNG color type

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})

function crc32(buf) {
  let c = 0xffffffff
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

/**
 * @param {Uint8Array | Uint8ClampedArray} pixels row-major, 8 bits per channel
 * @param {number} width
 * @param {number} height
 * @returns {Buffer} PNG file bytes
 */
export function encodePng(pixels, width, height) {
  const channels = pixels.length / (width * height)
  const colorType = COLOR_TYPE[channels]
  if (!Number.isInteger(channels) || colorType === undefined) {
    throw new Error(`unsupported pixel layout (${pixels.length} bytes for ${width}x${height})`)
  }
  const stride = width * channels
  const raw = Buffer.alloc((stride + 1) * height) // each row prefixed with filter byte 0
  for (let y = 0; y < height; y++) {
    Buffer.from(pixels.buffer, pixels.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = colorType
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}
