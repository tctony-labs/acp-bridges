import { localImageLink } from '@tctony/acp-core/local-image'
import type { Wire } from '../shared-server/connect'
import { uriToPath } from './tools'

export function inlineImage(mime: unknown, data: unknown) {
  if (typeof mime !== 'string' || !/^image\/(png|jpe?g|gif|webp)$/i.test(mime)) return
  if (typeof data !== 'string' || !data || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return
  // Buffer alone silently discards malformed input. Accept canonical and unpadded base64.
  const encoded = Buffer.from(data, 'base64').toString('base64')
  if (data !== encoded && data !== encoded.replace(/=+$/, '')) return
  const mimeType = mime.toLowerCase().replace('image/jpg', 'image/jpeg')
  return { type: 'image', mimeType, data: encoded }
}

export function promptBlocksToMessage(blocks: Wire[]) {
  const items = []
  const media = []
  let plainText = ''
  for (let block of blocks || []) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'resource_link') {
      const image = localImageLink(block)
      if (typeof image === 'string') return { error: image }
      if (image) block = image
    }
    if (block.type === 'text' && typeof block.text === 'string') {
      items.push({ text: block.text })
      plainText += block.text
    } else if (
      block.type === 'image' ||
      (block.type === 'resource' && block.resource?.blob !== undefined)
    ) {
      const resource = block.type === 'resource' ? block.resource : undefined
      if (resource?.text !== undefined) return { error: 'Resource cannot contain text and blob' }
      const image = resource
        ? inlineImage(resource.mimeType, resource.blob)
        : inlineImage(block.mimeType, block.data)
      if (!image) {
        return { error: 'Expected a base64 PNG, JPEG, GIF or WebP image or resource blob' }
      }
      media.push({ mimeType: image.mimeType, inlineData: image.data })
    } else if (block.type === 'resource' && block.resource) {
      const r = block.resource
      const text = typeof r.text === 'string' ? r.text : r.uri ? `[Resource: ${r.uri}]` : ''
      if (text) {
        items.push({ text })
        plainText += text
      }
    } else if (block.type === 'resource_link' && block.uri) {
      const text = '@' + uriToPath(block.uri)
      items.push({ text })
      plainText += text
    }
  }
  return { items, media, plainText }
}
