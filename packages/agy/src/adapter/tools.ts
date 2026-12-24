import type { Wire } from '../shared-server/connect'
import { fileURLToPath } from 'node:url'

export function uriToPath(uri: string) {
  if (typeof uri !== 'string' || !uri) return ''
  if (!uri.startsWith('file://')) return uri
  try {
    return fileURLToPath(uri)
  } catch {
    return uri.replace(/^file:\/\//, '')
  }
}

function mapStepStatus(status: string) {
  switch (status) {
    case 'CORTEX_STEP_STATUS_GENERATING':
    case 'CORTEX_STEP_STATUS_PENDING':
    case 'CORTEX_STEP_STATUS_QUEUED':
    case 'CORTEX_STEP_STATUS_WAITING':
      return 'pending'
    case 'CORTEX_STEP_STATUS_RUNNING':
      return 'in_progress'
    case 'CORTEX_STEP_STATUS_DONE':
      return 'completed'
    case 'CORTEX_STEP_STATUS_ERROR':
    case 'CORTEX_STEP_STATUS_CANCELED':
    case 'CORTEX_STEP_STATUS_INVALID':
    case 'CORTEX_STEP_STATUS_INTERRUPTED':
    case 'CORTEX_STEP_STATUS_CLEARED':
      return 'failed'
    default:
      return 'in_progress'
  }
}

export function extractUserText(step: Wire) {
  const input = step?.userInput
  if (!input) return ''
  if (Array.isArray(input.items) && input.items.length) {
    const parts = []
    for (const entry of input.items) {
      if (typeof entry?.text === 'string') {
        parts.push(entry.text)
      } else if (entry?.item) {
        const info = entry.item.slashCommand?.info
        if (info?.name) {
          const prefix = info.type === 'SLASH_COMMAND_TYPE_SKILL' ? '/$' : '/'
          parts.push(prefix + info.name)
        }
        const uri = entry.item.file?.absoluteUri || entry.item.directory?.absoluteUri
        if (uri) parts.push('@' + uriToPath(uri))
      }
    }
    const joined = parts.join('')
    if (joined) return joined
  }
  if (typeof input.userResponse === 'string' && input.userResponse) return input.userResponse
  if (typeof input.query === 'string' && input.query) return input.query
  return ''
}

function textContent(text: string) {
  if (!text) return undefined
  return [{ type: 'content', content: { type: 'text', text } }]
}

export function extractToolInfo(step: Wire, index: number) {
  const type = step?.type || ''
  const meta = step?.metadata || {}
  const toolCallId = meta.toolCall?.id || 'step-' + index
  const summary =
    typeof meta.toolSummary === 'string' && meta.toolSummary ? meta.toolSummary : ''
  const status = mapStepStatus(step?.status)
  if (type === 'CORTEX_STEP_TYPE_CHECKPOINT') {
    const interrupted = step.status === 'CORTEX_STEP_STATUS_INTERRUPTED' ||
      step.status === 'CORTEX_STEP_STATUS_CANCELED'
    const title = interrupted ? 'Context compaction interrupted'
      : status === 'completed' ? 'Context compacted'
      : status === 'failed' ? 'Context compaction failed' : 'Compacting context'
    return { toolCallId: 'checkpoint-' + index, kind: 'other', title,
      status: status === 'pending' ? 'in_progress' : status }
  }
  let kind = 'other'
  let title = summary
  let rawInput
  let content
  let locations

  const ask = step.requestedInteraction?.askQuestion || step.askQuestion
  if (Array.isArray(ask?.questions) && ask.questions[0]?.question) {
    title = ask.questions.length === 1 ? ask.questions[0].question : 'Questions'
    rawInput = { questions: ask.questions }
  } else if (type === 'CORTEX_STEP_TYPE_RUN_COMMAND' || step.runCommand) {
    const rc = step.runCommand || {}
    const cmd = rc.commandLine || rc.proposedCommandLine || rc.command || ''
    kind = 'execute'
    title = title || (cmd ? 'Run ' + cmd : 'Run command')
    rawInput = { command: cmd, cwd: rc.cwd || undefined }
    const out =
      rc.combinedOutput?.truncated ||
      rc.combinedOutput?.full ||
      rc.combinedOutputSnapshot?.truncated ||
      rc.combinedOutputSnapshot?.full ||
      [rc.stdout, rc.stderr].filter(Boolean).join('\n')
    const exitNote =
      rc.exitCode !== undefined && rc.exitCode !== 0 ? '\n[exit code ' + rc.exitCode + ']' : ''
    content = textContent((out || '') + exitNote)
  } else if (type === 'CORTEX_STEP_TYPE_VIEW_FILE' || step.viewFile) {
    const vf = step.viewFile || {}
    const filePath = uriToPath(vf.absolutePathUri)
    kind = 'read'
    title = title || (filePath ? 'Read ' + filePath : 'Read file')
    rawInput = { path: filePath, startLine: vf.startLine, endLine: vf.endLine }
    if (filePath) locations = [{ path: filePath, line: vf.startLine || undefined }]
    content = textContent(vf.content || '')
  } else if (type === 'CORTEX_STEP_TYPE_CODE_ACTION' || step.codeAction) {
    const ca = step.codeAction || {}
    const spec = ca.actionSpec || {}
    const edit = ca.actionResult?.edit || {}
    const uri =
      edit.absoluteUri ||
      spec.createFile?.path?.absoluteUri ||
      spec.deleteFile?.path?.absoluteUri ||
      spec.command?.file?.absoluteUri ||
      spec.sed?.path?.absoluteUri ||
      edit.absolutePathMigrateMeToUri ||
      ''
    const filePath = uriToPath(uri)
    kind = 'edit'
    title = title || ca.description || (filePath ? 'Edit ' + filePath : 'Edit file')
    rawInput = { path: filePath || undefined, description: ca.description || undefined }
    if (filePath) locations = [{ path: filePath }]
    const stats = ca.diffStats
    const diffText = stats ? `+${stats.additions || 0} -${stats.deletions || 0}` : ''
    content = textContent(ca.description || diffText)
  } else if (type === 'CORTEX_STEP_TYPE_GREP_SEARCH' || step.grepSearch) {
    const gs = step.grepSearch || {}
    const dir = uriToPath(gs.searchPathUri)
    kind = 'search'
    title = title || `Grep "${gs.query || ''}"` + (dir ? ' in ' + dir : '')
    rawInput = { query: gs.query, path: dir || undefined }
    content = textContent(gs.rawOutput || (gs.totalResults ? gs.totalResults + ' matches' : ''))
  } else if (type === 'CORTEX_STEP_TYPE_FIND' || step.find) {
    const fn = step.find || {}
    const dir = uriToPath(fn.searchDirectory)
    kind = 'search'
    title = title || `Find "${fn.pattern || '*'}"` + (dir ? ' in ' + dir : '')
    rawInput = { pattern: fn.pattern, path: dir || undefined }
  } else if (type === 'CORTEX_STEP_TYPE_LIST_DIRECTORY' || step.listDirectory) {
    const ld = step.listDirectory || {}
    const dir = uriToPath(ld.directoryPathUri)
    kind = 'read'
    title = title || (dir ? 'List ' + dir : 'List directory')
    rawInput = { path: dir || undefined }
  } else if (type === 'CORTEX_STEP_TYPE_MCP_TOOL' || step.mcpTool) {
    const mt = step.mcpTool || {}
    const name = mt.toolCall?.name || mt.serverName || 'MCP tool'
    kind = 'other'
    title = title || (mt.serverName ? `${mt.serverName}:${name}` : name)
    if (mt.toolCall?.argumentsJson) {
      try {
        rawInput = JSON.parse(mt.toolCall.argumentsJson)
      } catch {
        rawInput = { arguments: mt.toolCall.argumentsJson }
      }
    }
    content = textContent(mt.resultString || mt.progressMessage || '')
  } else if (type === 'CORTEX_STEP_TYPE_READ_URL_CONTENT' || step.readUrlContent) {
    const ru = step.readUrlContent || {}
    kind = 'fetch'
    title = title || (ru.url ? 'Fetch ' + ru.url : 'Read URL')
    rawInput = { url: ru.url }
  } else if (type === 'CORTEX_STEP_TYPE_SEARCH_WEB' || step.searchWeb) {
    const sw = step.searchWeb || {}
    kind = 'fetch'
    title = title || (sw.query ? 'Search web: ' + sw.query : 'Search web')
    rawInput = { query: sw.query }
  } else if (type === 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT' || step.invokeSubagent) {
    const sa = step.invokeSubagent || {}
    kind = 'think'
    title = title || (sa.subagentName ? 'Subagent: ' + sa.subagentName : 'Invoke subagent')
    rawInput = { subagent: sa.subagentName, prompt: sa.prompt }
  } else if (type === 'CORTEX_STEP_TYPE_GENERIC' || step.generic) {
    const name = meta.toolCall?.name || 'Tool'
    kind = 'other'
    title = title || name
    if (meta.toolCall?.argumentsJson) {
      try {
        rawInput = JSON.parse(meta.toolCall.argumentsJson)
      } catch {}
    }
  } else {
    const shortType = type
      .replace(/^CORTEX_STEP_TYPE_/, '')
      .toLowerCase()
      .replace(/_/g, ' ')
    title = title || meta.toolCall?.name || shortType || 'Tool'
  }

  if (step.error?.userErrorMessage || step.error?.shortError) {
    const errText = step.error.userErrorMessage || step.error.shortError
    content = textContent(errText)
  }

  return { toolCallId, kind, title, status, rawInput, content, locations }
}

export function interactionKey(req: Wire) {
  if (req == null) return null
  // RequestedInteraction is a protobuf oneof. Never pick an arbitrary variant.
  const keys = Object.keys(req).filter(key => req[key] != null)
  return keys.length === 1 && keys[0] ? keys[0] : 'requestedInteraction'
}
