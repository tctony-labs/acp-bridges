import type { Wire } from '../shared-server/connect'
import { uriToPath } from './tools'

export function promptBlocksToMessage(blocks: Wire[]) {
  const items = []
  const media = []
  let plainText = ''
  for (const block of blocks || []) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      items.push({ text: block.text })
      plainText += block.text
    } else if (block.type === 'image' && typeof block.data === 'string') {
      media.push({
        mimeType: block.mimeType || 'image/png',
        inlineData: block.data
      })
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
