import { basename, isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { AppServer, Wire } from '../app-server/client'

function image(mimeType: unknown, data: unknown) {
  if (typeof mimeType !== 'string' || !/^image\/(png|jpeg|gif|webp)$/i.test(mimeType)) return
  if (typeof data !== 'string' || !data || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return
  const encoded = Buffer.from(data, 'base64').toString('base64')
  if (encoded !== data && encoded.replace(/=+$/, '') !== data) return
  return { type: 'image', mimeType, data }
}

export function input(block: Wire) {
  const resource = block?.type === 'resource' ? block.resource : undefined
  if (block?.type === 'image' || resource?.blob !== undefined) {
    if (resource?.text !== undefined) return
    const part = resource ? image(resource.mimeType, resource.blob)
      : image(block.mimeType, block.data)
    if (part) return { type: 'image', url: 'data:' + part.mimeType + ';base64,' + part.data }
    return
  }
  const text = block?.type === 'text' ? block.text
    : block?.type === 'resource_link' ? block.uri : resource?.text
  if (typeof text === 'string') return { type: 'text', text, text_elements: [] }
}

export function userContent(part: Wire) {
  if (part.type === 'text') return { type: 'text', text: part.text }
  if (part.type === 'localImage') {
    if (typeof part.path === 'string' && isAbsolute(part.path)) {
      const uri = pathToFileURL(part.path).href
      return { type: 'resource_link', name: basename(part.path), uri }
    }
  } else if (part.type === 'image') {
    const match = /^data:([^;]+);base64,(.+)$/i.exec(part.url)
    if (match) return image(match[1], match[2]) ?? unavailable
    if (/^https?:\/\//i.test(part.url)) {
      return { type: 'resource_link', name: 'Image', uri: part.url }
    }
  } else return
  return unavailable
}

const unavailable = { type: 'text', text: '[Image unavailable]' }

export function savedImage(part: Wire) {
  return part.type === 'image' && !!(part.fileId || part.imageRef)
}

export async function loadImages(server: AppServer, threadId: string, turns: Wire[]) {
  for (const turn of turns) {
    for (const item of turn.items ?? []) {
      if (item.type !== 'userMessage') continue
      for (const [index, part] of item.content.entries()) {
        if (!savedImage(part)) continue
        try {
          const saved = await server.call('thread/images/read', {
            threadId, turnId: turn.id, itemId: item.id, index,
            sourceKey: part.imageRef?.sourceKey ?? undefined
          })
          item.content[index] = { type: 'image', url: saved.url }
        } catch {
          console.error('codex-acp: saved image unavailable')
        }
      }
    }
  }
}
