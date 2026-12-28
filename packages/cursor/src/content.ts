import { randomUUID } from 'node:crypto'
import { inlineImage, localImageLink } from '@tctony/acp-core/local-image'
import { mcpTool } from '@tctony/acp-core/tools'
import { Host, HostError, type Wire } from './host'

export function input(blocks: Wire[], mode: number, messageId: string = randomUUID()) {
  if (!Array.isArray(blocks)) throw new HostError('Invalid prompt', -32602)
  let text = ''
  const selectedImages = []
  for (const block of blocks) {
    if (!block || typeof block !== 'object') throw new HostError('Invalid prompt block', -32602)
    const link = localImageLink(block)
    if (typeof link === 'string') throw new HostError(link, -32602)
    const resource = block.type === 'resource' ? block.resource : undefined
    if (link || block.type === 'image' || resource?.blob !== undefined) {
      const image = link || (resource ? inlineImage(resource.mimeType, resource.blob)
        : inlineImage(block.mimeType, block.data))
      if (!image || resource?.text !== undefined) throw new HostError('Invalid image', -32602)
      selectedImages.push({ uuid: randomUUID(), mimeType: image.mimeType, data: image.data })
    } else {
      const part = block.type === 'resource_link' ? block.uri
        : block.type === 'text' ? block.text : resource?.text
      if (typeof part !== 'string') throw new HostError('Unsupported prompt block', -32602)
      text += part
    }
  }
  if (!text.trim() && !selectedImages.length) throw new HostError('Empty prompt', -32602)
  const selectedContext: Wire = { selectedImages }
  return { messageId, mode, text, selectedContext }
}

export function chunk(sessionUpdate: string, text: string, messageId?: string) {
  return { sessionUpdate, messageId, content: { type: 'text', text } }
}

export async function userUpdates(host: Host, sessionId: string, message: Wire) {
  const { messageId, text, selectedContext } = message
  const updates: Wire[] = []
  if (message.isSimulatedMsg) return updates
  if (text) updates.push(chunk('user_message_chunk', text, messageId))
  for (const image of selectedContext?.selectedImages ?? []) {
    let data = image.data ?? image.blobIdWithData?.data
    if (!data && image.blobId) {
      const result = await host.call('GetSessionBlobs', {
        sessionId, blobIds: [image.blobId]
      }).catch(() => undefined)
      data = result?.blobs?.find((b: Wire) => b.blobId === image.blobId)?.data
    }
    const content = inlineImage(image.mimeType, data)
    updates.push(content ? { sessionUpdate: 'user_message_chunk', messageId, content }
      : chunk('user_message_chunk', '[Image unavailable]', messageId))
  }
  return updates
}

export function tool(event: Wire, done: boolean, v2: boolean) {
  const call = event.toolCall ?? {}
  const key = Object.keys(call).find(key => key.endsWith('ToolCall')) ?? 'unknown'
  const name = key.replace(/ToolCall$/, '')
  const { args = {}, result } = call[key] ?? {}
  const sessionUpdate = done || v2 ? 'tool_call_update' : 'tool_call'
  const toolCallId = event.callId || call.toolCallId
  if (name === 'mcp') {
    const server = args.providerIdentifier || args.serverIdentifier || args.serverName ||
      args.server || (args.toolName && args.name)
    const toolName = args.toolName || args.name || 'MCP tool'
    const input = args.args ?? args.arguments ?? args.argumentsJson
    const error = result?.error ?? result?.rejected ?? result?.permissionDenied ??
      result?.toolNotFound ?? result?.serverNotFound ?? result?.failure
    let output = error ?? result?.success ?? result
    if (result?.toolNotFound) output = 'MCP tool not found: ' + (error.name || toolName)
    if (result?.serverNotFound) output = 'MCP server not found: ' + (error.name || server)
    const failed = error != null || output?.isError
    return {
      sessionUpdate, toolCallId: toolCallId || args.toolCallId,
      status: done ? failed ? 'failed' : 'completed' : 'in_progress',
      ...mcpTool(server, toolName, input, result, output)
    }
  }
  const path = args.path ?? args.filePath
  const failed = result && Object.keys(result).some(key =>
    /failure|error|rejected|denied|timeout|notfound/i.test(key))
  const output = result?.success ??
    Object.values(result ?? {}).find((v): v is Wire => !!v && typeof v === 'object')
  const text = [output?.stdout, output?.stderr, output?.interleavedOutput, output?.content,
    output?.diffString, output?.message, output?.reason]
    .filter(t => typeof t === 'string' && t).join('\n')
  const kind = name === 'shell' ? 'execute'
    : ['read', 'ls'].includes(name) ? 'read'
    : ['grep', 'glob', 'semSearch', 'webSearch'].includes(name) ? 'search'
    : path ? 'edit' : 'other'
  return {
    sessionUpdate, toolCallId, kind,
    title: args.command || (path ? name + ' ' + path : name),
    status: done ? failed ? 'failed' : 'completed' : 'in_progress',
    rawInput: args, rawOutput: result, locations: path ? [{ path }] : undefined,
    content: text ? [{ type: 'content', content: { type: 'text', text } }] : undefined
  }
}
