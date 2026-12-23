import { readFileSync, statSync } from 'node:fs'
import { extname } from 'node:path'
import { fileURLToPath } from 'node:url'

function imageType(bytes: Buffer) {
  if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png'
  if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg'
  const header = bytes.toString('latin1', 0, 6)
  if (header === 'GIF87a' || header === 'GIF89a') return 'image/gif'
  if (header.startsWith('RIFF') && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
}

// Leave other references to each adapter's existing link handling.
export function localImageLink(block: Record<string, unknown>) {
  const { uri, mimeType } = block
  if (block.type !== 'resource_link' || typeof uri !== 'string' || !/^file:/i.test(uri)) return
  try {
    const url = new URL(uri)
    if (url.hostname || url.pathname.startsWith('//')) return
    const path = fileURLToPath(url)
    const declared = typeof mimeType === 'string'
      ? mimeType.split(';')[0].trim().toLowerCase().replace('image/jpg', 'image/jpeg') : ''
    const extension = extname(path).slice(1).toLowerCase()
    const image = /^(png|jpe?g|gif|webp)$/.test(extension)
    if (!declared.startsWith('image/') && !image) return
    if (!statSync(path).isFile()) return 'Expected a local image file'
    const bytes = readFileSync(path)
    const actual = imageType(bytes)
    if (!actual || (declared.startsWith('image/') && declared !== actual)) {
      return 'Expected a PNG, JPEG, GIF or WebP file matching the image MIME type'
    }
    return { type: 'image' as const, mimeType: actual, data: bytes.toString('base64') }
  } catch {
    return 'Could not read local image link'
  }
}

export function inlineImage(mime: unknown, data: unknown) {
  if (typeof mime !== 'string' || !/^image\/(png|jpe?g|gif|webp)$/i.test(mime)) return
  if (typeof data !== 'string' || !data || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return
  // Buffer alone silently discards malformed input. Accept canonical and unpadded base64.
  const encoded = Buffer.from(data, 'base64').toString('base64')
  if (data !== encoded && data !== encoded.replace(/=+$/, '')) return
  const mimeType = mime.toLowerCase().replace('image/jpg', 'image/jpeg')
  return { type: 'image', mimeType, data: encoded }
}
