type Wire = Record<string, any>

function argumentsObject(value: unknown) {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return {}
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function mcpText(result: Wire | string | undefined) {
  if (typeof result === 'string') return result
  const content = Array.isArray(result) ? result : result?.content
  if (typeof content === 'string' && content) return content
  if (Array.isArray(content)) {
    const text = content.map(block => {
      if (typeof block === 'string') return block
      return block?.text?.text ?? block?.text
    }).filter(value => typeof value === 'string' && value).join('\n')
    if (text) return text
  }
  const message = result?.error?.message || result?.error || result?.message || result?.reason
  if (typeof message === 'string' && message) return message
  if (result?.structuredContent != null) return JSON.stringify(result.structuredContent, null, 2)
}

export function mcpTool(server: string | undefined, name: string, args: unknown,
  rawOutput: Wire | string | undefined, result = rawOutput) {
  const text = mcpText(result)
  return {
    kind: 'other',
    title: server ? server + ': ' + name : name,
    rawInput: argumentsObject(args),
    rawOutput,
    content: text ? [{ type: 'content', content: { type: 'text', text } }] : undefined,
    _meta: { is_mcp_tool_call: true }
  }
}

// Agent Shell creates the v1 activity on tool_call and renders its body on tool_call_update.
// A live MCP snapshot can also arrive already complete. Send the body only once.
export function toolFrames(update: Wire, replay: boolean): Wire[] {
  const { sessionUpdate, status, toolCallId, kind, title, _meta } = update
  if (!replay && !_meta?.is_mcp_tool_call) return [update]
  if (sessionUpdate !== 'tool_call' || (status !== 'completed' && status !== 'failed')) {
    return [update]
  }
  if (!update.content?.length && update.rawOutput == null &&
      !Object.keys(update.rawInput ?? {}).length) return [update]
  return [
    { sessionUpdate, toolCallId, kind, title, _meta, status: 'in_progress' },
    { ...update, sessionUpdate: 'tool_call_update' }
  ]
}
