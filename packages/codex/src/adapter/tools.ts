import { mcpTool } from '@tctony/acp-core/tools'
import type { Wire } from '../app-server/client'

function searchTitle(item: Wire) {
  const action = item.action
  if (action?.type === 'openPage') return 'Open page: ' + action.url
  if (action?.type === 'findInPage') {
    return "Find in page for '" + action.pattern + "' in " + action.url
  }
  return 'Web search: ' + (action?.query || item.query)
}

export function toolUpdates(item: Wire, first: boolean, done: boolean, version: number): Wire[] {
  const toolCallId = item.id
  const v2 = version === 2
  const sessionUpdate = first && !v2 ? 'tool_call' : 'tool_call_update'
  const failed = item.status === 'failed' || item.status === 'declined'
  const status = !done ? 'in_progress' : failed ? 'failed' : 'completed'
  const tool = { sessionUpdate, toolCallId, status }
  switch (item.type) {
    case 'contextCompaction': {
      const title = !done ? 'Compacting context'
        : !failed ? 'Context compacted'
        : item.interrupted ? 'Context compaction interrupted' : 'Context compaction failed'
      return [{ ...tool, kind: 'other', title }]
    }
    case 'imageView': {
      const path = item.path
      return [{ ...tool, name: 'view_image', kind: 'read', status: 'completed',
        title: 'View Image ' + path, locations: [{ path }], rawInput: { path },
        content: [{ type: 'content', content: { type: 'resource_link', name: path, uri: path } }]
      }]
    }
    case 'webSearch':
      return [{ ...tool, kind: 'search', title: searchTitle(item), rawInput: item }]
    case 'fileChange':
      return [{ ...tool, kind: 'edit', title: 'Edit files', rawInput: item }]
    case 'mcpToolCall': {
      const { server, tool: name, result, error } = item
      const call = mcpTool(server, name, item.arguments, result ?? error, error ?? result)
      if (done && (error || result?.isError)) tool.status = 'failed'
      return [{ ...tool, ...call }]
    }
    case 'commandExecution': {
      const { command, cwd, aggregatedOutput, exitCode } = item
      const terminalId = item.id
      const call: Wire = { ...tool, kind: 'execute', title: command,
        rawInput: item, rawOutput: aggregatedOutput }
      if (first && done) {
        if (aggregatedOutput) call.content = textContent(aggregatedOutput)
        return [call]
      }
      if (first) {
        call.content = [{ type: 'terminal', terminalId }]
        if (v2) return [{ sessionUpdate: 'terminal_update', terminalId, command, cwd }, call]
        call._meta = { terminal_info: { terminal_id: terminalId, cwd } }
      } else {
        if (aggregatedOutput) call.content = textContent(aggregatedOutput)
        if (v2) return [{ sessionUpdate: 'terminal_update', terminalId,
          exitStatus: { exitCode: exitCode ?? null, signal: null } }, call]
        call._meta = { terminal_exit: {
          terminal_id: terminalId, exit_code: exitCode ?? null, signal: null
        } }
      }
      return [call]
    }
    default: return []
  }
}

function textContent(text: string) {
  return [{ type: 'content', content: { type: 'text', text } }]
}

export function toolProgress(method: string, p: Wire, version: number) {
  const toolCallId = p.itemId
  const sessionUpdate = 'tool_call_update'
  if (method === 'item/mcpToolCall/progress') {
    return { sessionUpdate, toolCallId, content: textContent(p.message),
      _meta: { is_mcp_tool_call: true, mcp_output_delta: { data: p.message } } }
  }
  if (version === 2) {
    return { sessionUpdate: 'terminal_output_chunk', terminalId: toolCallId,
      data: Buffer.from(p.delta).toString('base64') }
  }
  return { sessionUpdate, toolCallId,
    _meta: { terminal_output_delta: { terminal_id: toolCallId, data: p.delta } } }
}
