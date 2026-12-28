import type { Wire } from '../shared-server/connect'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mcpTool } from '@tctony/acp-core/tools'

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

function isRecord(value: unknown): value is Wire {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function inlineText(text: string) {
  return text.replace(/\r?\n+/g, ' ').trim()
}

function parseToolArgs(step: Wire) {
  const raw = step?.metadata?.toolCall?.argumentsJson
  let rawInput: Wire | undefined
  if (typeof raw === 'string' && raw) {
    try {
      rawInput = JSON.parse(raw)
    } catch {}
  }
  const fallback = isRecord(step?.generic?.args) && Object.keys(step.generic.args).length
    ? step.generic.args
    : undefined
  const hasParsed = isRecord(rawInput) && Object.keys(rawInput).length > 0
  if (!hasParsed && fallback) {
    return { args: fallback, rawInput: fallback }
  }
  const args = isRecord(rawInput) ? rawInput : {}
  return { args, rawInput }
}

function firstString(obj: Wire, keys: string[]) {
  for (const key of keys) {
    const value = obj[key]
    if (typeof value === 'string' && value.trim()) return value
  }
  return ''
}

function firstPath(obj: Wire, keys: string[]) {
  const value = firstString(obj, keys)
  return value ? uriToPath(value) : ''
}

function firstLine(obj: Wire, keys: string[]) {
  for (const key of keys) {
    const value = obj[key]
    if (typeof value === 'number') {
      if (Number.isSafeInteger(value) && value > 0) return value
      continue
    }
    if (typeof value === 'string' && /^\s*[1-9]\d*\s*$/.test(value)) {
      const num = Number(value)
      if (Number.isSafeInteger(num) && num > 0) return num
    }
  }
  return undefined
}

function localAbsolutePath(path: string, baseDir?: string) {
  if (!path) return ''
  if (isAbsolute(path)) return path
  if (/^[a-z][a-z0-9+.-]*:/i.test(path)) return ''
  if (baseDir && isAbsolute(baseDir)) return resolve(baseDir, path)
  return ''
}

function location(path: string, line?: number, baseDir?: string) {
  const resolved = localAbsolutePath(path, baseDir)
  if (!resolved) return undefined
  return [line ? { path: resolved, line } : { path: resolved }]
}

function locationsOf(paths: string[], baseDir?: string) {
  const resolved = [
    ...new Set(paths.map(path => localAbsolutePath(path, baseDir)).filter(Boolean))
  ]
  return resolved.length ? resolved.map(path => ({ path })) : undefined
}

function shortTaskId(taskId: string) {
  const idx = taskId.lastIndexOf('/')
  return idx >= 0 ? taskId.slice(idx + 1) : taskId
}

function renderInfoTitle(info: Wire) {
  if (!isRecord(info)) return ''
  if (typeof info.title === 'string' && info.title.trim()) return inlineText(info.title)
  const parts: string[] = []
  if (typeof info.titlePrefix === 'string' && info.titlePrefix.trim()) {
    parts.push(inlineText(info.titlePrefix))
  }
  if (Array.isArray(info.titleParts)) {
    for (const part of info.titleParts) {
      const text = part?.text || part?.code || part?.path
      if (typeof text === 'string' && text.trim()) parts.push(inlineText(text))
    }
  }
  return parts.join(' ')
}

function renderInfoKind(info: Wire) {
  switch (info?.icon) {
    case 'terminal':
    case 'task_alt':
      return 'execute'
    case 'search':
      return 'search'
    case 'edit':
      return 'edit'
    case 'description':
    case 'visibility':
      return 'read'
    default:
      return 'other'
  }
}

function terminalCommand(generic: Wire) {
  const blocks = generic?.result?.stepRenderInfo?.contentBlocks
  if (!Array.isArray(blocks)) return ''
  for (const block of blocks) {
    const cmd = block?.terminal?.command
    if (typeof cmd === 'string' && cmd.trim()) return cmd
  }
  return ''
}

function genericContent(generic: Wire) {
  const result = generic?.result
  if (!isRecord(result)) return ''
  const info = result.stepRenderInfo
  if (isRecord(info)) {
    if (typeof info.markdown === 'string' && info.markdown.trim()) return info.markdown
    if (Array.isArray(info.contentBlocks)) {
      const blocks: string[] = []
      for (const block of info.contentBlocks) {
        if (typeof block?.markdown === 'string' && block.markdown.trim()) {
          blocks.push(block.markdown)
        } else if (typeof block?.text === 'string' && block.text.length) {
          blocks.push(block.text)
        } else if (isRecord(block?.terminal)) {
          const out = block.terminal.output || block.terminal.stdout
          if (typeof out === 'string' && out.length) blocks.push(out)
        }
      }
      if (blocks.length) return blocks.join('\n\n')
    }
  }
  if (typeof result.result === 'string' && result.result.length) return result.result
  return ''
}

function parseStepList(raw: unknown) {
  let list = raw
  if (typeof raw === 'string' && raw.trim()) {
    try {
      list = JSON.parse(raw)
    } catch {
      return []
    }
  }
  if (!Array.isArray(list)) return []
  return list.filter(
    (item): item is { title: string; status?: string } =>
      isRecord(item) && typeof item.title === 'string' && Boolean(item.title.trim())
  )
}

function stepMarker(status?: string) {
  switch (status) {
    case 'done':
      return '[x]'
    case 'in_progress':
      return '[>]'
    case 'failed':
      return '[!]'
    case 'skipped':
      return '[-]'
    default:
      return '[ ]'
  }
}

function mapPlanStatus(status?: string) {
  switch (status) {
    case 'done':
    case 'completed':
      return 'completed'
    case 'in_progress':
    case 'inprogress':
      return 'in_progress'
    case 'failed':
      return 'failed'
    case 'skipped':
      return 'completed'
    default:
      return 'pending'
  }
}

export function extractPlanEntries(step: Wire) {
  const name = step?.metadata?.toolCall?.name
  if (typeof name !== 'string' || name.trim().toLowerCase() !== 'update_steps') return null
  const { args } = parseToolArgs(step)
  const steps = parseStepList(args.steps)
  if (!steps.length) return null
  return steps.map(item => {
    const rawStatus = typeof item.status === 'string' ? item.status.trim().toLowerCase() : ''
    const title = inlineText(item.title)
    return {
      content: rawStatus === 'skipped' ? title + ' (skipped)' : title,
      priority: 'medium',
      status: mapPlanStatus(rawStatus)
    }
  })
}

const READ_PATH_KEYS = [
  'Path', 'path', 'AbsolutePath', 'absolutePath', 'FilePath',
  'filePath', 'file_path', 'AbsolutePathUri', 'absolutePathUri', 'uri'
]
const EDIT_PATH_KEYS = [
  'Path', 'path', 'TargetFile', 'targetFile', 'FilePath',
  'filePath', 'file_path', 'AbsolutePath', 'absolutePath', 'absoluteUri'
]
const DIR_PATH_KEYS = [
  'DirectoryPath', 'directoryPath', 'DirectoryPathUri', 'directoryPathUri', 'Path', 'path'
]
const CMD_KEYS = ['CommandLine', 'commandLine', 'proposedCommandLine', 'Command', 'command']

function mapGenericTool(name: string, args: Wire, step: Wire, baseDir?: string) {
  const normalized = name.trim().toLowerCase()
  const info = step?.generic?.result?.stepRenderInfo
  const renderTitle = renderInfoTitle(info)
  const resultText = genericContent(step?.generic)

  switch (normalized) {
    case 'read_file':
    case 'view_file': {
      const filePath = firstPath(args, READ_PATH_KEYS)
      const startLine = firstLine(args, ['StartLine', 'startLine', 'start_line', 'Line', 'line'])
      const endLine = firstLine(args, ['EndLine', 'endLine', 'end_line'])
      const range = startLine && endLine
        ? `Lines ${startLine}-${endLine}`
        : startLine
          ? `From line ${startLine}`
          : endLine
            ? `Up to line ${endLine}`
            : ''
      return {
        kind: 'read',
        title: filePath ? 'Read ' + filePath : 'Read file',
        locations: location(filePath, startLine, baseDir),
        content: resultText || range
      }
    }
    case 'view_file_outline': {
      const filePath = firstPath(args, READ_PATH_KEYS)
      return {
        kind: 'read',
        title: filePath ? 'Outline ' + filePath : 'View file outline',
        locations: location(filePath, undefined, baseDir),
        content: resultText
      }
    }
    case 'view_code_item': {
      const filePath = firstPath(args, ['File', 'file', ...READ_PATH_KEYS])
      const nodePath = firstString(args, ['NodePath', 'nodePath', 'Symbol', 'symbol'])
      const title = nodePath
        ? 'View ' + inlineText(nodePath) + (filePath ? ' in ' + filePath : '')
        : filePath
          ? 'View ' + filePath
          : 'View code item'
      return {
        kind: 'read',
        title,
        locations: location(filePath, undefined, baseDir),
        content: resultText
      }
    }
    case 'list_dir':
    case 'list_directory': {
      const dirPath = firstPath(args, DIR_PATH_KEYS)
      return {
        kind: 'read',
        title: dirPath ? 'List ' + dirPath : 'List directory',
        locations: location(dirPath, undefined, baseDir),
        content: resultText
      }
    }
    case 'edit_file':
    case 'replace_file_content':
    case 'multi_replace_file_content': {
      const filePath = firstPath(args, EDIT_PATH_KEYS)
      const startLine = firstLine(args, ['StartLine', 'startLine', 'start_line'])
      const edits = Array.isArray(args.Edits)
        ? args.Edits.length
        : Array.isArray(args.ReplacementChunks)
          ? args.ReplacementChunks.length
          : 0
      const artifactSummary =
        typeof args.ArtifactMetadata?.Summary === 'string'
          ? args.ArtifactMetadata.Summary.trim()
          : ''
      const summary =
        firstString(args, ['Description', 'description']) ||
        artifactSummary ||
        (edits ? `${edits} ${edits === 1 ? 'edit' : 'edits'}` : '')
      return {
        kind: 'edit',
        title: filePath ? 'Edit ' + filePath : 'Edit file',
        locations: location(filePath, startLine, baseDir),
        content: resultText || summary
      }
    }
    case 'write_file':
    case 'write_to_file':
    case 'create_file': {
      const filePath = firstPath(args, EDIT_PATH_KEYS)
      const verb = args.Append === true || args.Append === 'true' ? 'Append ' : 'Write '
      const artifactSummary =
        typeof args.ArtifactMetadata?.Summary === 'string'
          ? args.ArtifactMetadata.Summary.trim()
          : ''
      const summary = firstString(args, ['Description', 'description']) || artifactSummary
      return {
        kind: 'edit',
        title: filePath ? verb + filePath : 'Write file',
        locations: location(filePath, undefined, baseDir),
        content: resultText || summary
      }
    }
    case 'delete_file':
    case 'remove_file': {
      const filePath = firstPath(args, EDIT_PATH_KEYS)
      return {
        kind: 'delete',
        title: filePath ? 'Delete ' + filePath : 'Delete file',
        locations: location(filePath, undefined, baseDir),
        content: resultText
      }
    }
    case 'move_file':
    case 'rename_file': {
      const src = firstPath(args, [
        'Source', 'source', 'From', 'from', 'OldPath', 'oldPath', 'Path', 'path'
      ])
      const dst = firstPath(args, ['Destination', 'destination', 'To', 'to', 'NewPath', 'newPath'])
      const title = src && dst
        ? `Move ${src} -> ${dst}`
        : dst
          ? 'Move to ' + dst
          : src
            ? 'Move ' + src
            : 'Move file'
      return {
        kind: 'move',
        title,
        locations: locationsOf([dst, src], baseDir),
        content: resultText
      }
    }
    case 'grep_search':
    case 'grep':
    case 'ripgrep':
    case 'search_files': {
      const query = firstString(args, ['Query', 'query', 'Pattern', 'pattern'])
      const dir = firstPath(args, [
        'SearchPath', 'searchPath', 'SearchPathUri', 'searchPathUri',
        'Path', 'path', 'Directory', 'directory'
      ])
      const title = query
        ? `Grep "${inlineText(query)}"` + (dir ? ' in ' + dir : '')
        : dir
          ? 'Grep in ' + dir
          : 'Grep search'
      return {
        kind: 'search',
        title,
        locations: location(dir, undefined, baseDir),
        content: resultText
      }
    }
    case 'find_by_name':
    case 'find':
    case 'glob': {
      const pattern = firstString(args, ['Pattern', 'pattern', 'Glob', 'glob'])
      const dir = firstPath(args, [
        'SearchDirectory', 'searchDirectory', 'Directory', 'directory', 'Path', 'path'
      ])
      const title = `Find "${inlineText(pattern || '*')}"` + (dir ? ' in ' + dir : '')
      return {
        kind: 'search',
        title,
        locations: location(dir, undefined, baseDir),
        content: resultText
      }
    }
    case 'search_marketplace': {
      const queries = Array.isArray(args.queries)
        ? args.queries.filter(
            (q: unknown): q is string => typeof q === 'string' && Boolean(q.trim())
          )
        : []
      const title = queries.length
        ? 'Search marketplace: ' + queries.map(inlineText).join(', ')
        : 'Search marketplace'
      return { kind: 'search', title, content: resultText }
    }
    case 'run_command': {
      const cmd = firstString(args, CMD_KEYS) || terminalCommand(step?.generic)
      const toolSum = firstString(args, ['toolSummary', 'ToolSummary'])
      const title = cmd
        ? 'Run ' + cmd
        : toolSum
          ? inlineText(toolSum)
          : renderTitle || 'Run command'
      return { kind: 'execute', title, content: resultText || (cmd && toolSum ? toolSum : '') }
    }
    case 'manage_task': {
      const action = firstString(args, ['Action', 'action']).toLowerCase()
      const task = shortTaskId(firstString(args, ['TaskId', 'taskId']))
      const fallback = action === 'list'
        ? 'List tasks'
        : action === 'status'
          ? (task ? 'Check task ' + task : 'Check task')
          : action === 'kill'
            ? (task ? 'Stop task ' + task : 'Stop task')
            : action === 'send_input'
              ? (task ? 'Send input to task ' + task : 'Send task input')
              : 'Manage task'
      return { kind: 'execute', title: renderTitle || fallback, content: resultText }
    }
    case 'command_status':
    case 'send_command_input':
    case 'read_terminal': {
      const cmdId = firstString(args, ['CommandId', 'commandId', 'ProcessID', 'processId'])
      const verb = normalized === 'command_status'
        ? 'Check command'
        : normalized === 'send_command_input'
          ? 'Send command input'
          : 'Read terminal'
      const fallback = cmdId ? verb + ' ' + cmdId : verb
      return { kind: 'execute', title: renderTitle || fallback, content: resultText }
    }
    case 'run_workflow': {
      const desc = firstString(args, ['Description', 'description'])
      const scriptPath = firstPath(args, ['ScriptPath', 'scriptPath'])
      const title = desc
        ? 'Run workflow: ' + inlineText(desc)
        : scriptPath
          ? 'Run workflow ' + scriptPath
          : 'Run workflow'
      return {
        kind: 'execute',
        title,
        locations: location(scriptPath, undefined, baseDir),
        content: resultText
      }
    }
    case 'search_web':
    case 'web_search': {
      const query = firstString(args, ['query', 'Query'])
      return {
        kind: 'fetch',
        title: query ? 'Search web: ' + inlineText(query) : 'Search web',
        content: resultText
      }
    }
    case 'read_url_content':
    case 'fetch_url':
    case 'open_browser_url': {
      const url = firstString(args, ['Url', 'url', 'URL'])
      return {
        kind: 'fetch',
        title: url ? 'Fetch ' + url : 'Read URL',
        content: resultText
      }
    }
    case 'update_steps': {
      const steps = parseStepList(args.steps)
      const done = steps.filter(item => item.status === 'done').length
      const active = steps.find(item => item.status === 'in_progress')?.title
      const focus = active || renderTitle
      const title = steps.length
        ? `Update steps (${done}/${steps.length})` + (focus ? ': ' + inlineText(focus) : '')
        : renderTitle
          ? 'Update steps: ' + renderTitle
          : 'Update steps'
      const checklist = steps
        .map(item => `- ${stepMarker(item.status)} ${inlineText(item.title)}`)
        .join('\n')
      const markdown =
        typeof info?.markdown === 'string' && info.markdown.trim() ? info.markdown.trim() : ''
      return { kind: 'think', title, content: markdown || checklist }
    }
    case 'invoke_subagent': {
      const target = firstString(args, ['Role', 'role', 'TypeName', 'typeName', 'subagentName'])
      const prompt = firstString(args, ['Prompt', 'prompt'])
      return {
        kind: 'think',
        title: target ? 'Subagent: ' + inlineText(target) : 'Invoke subagent',
        content: resultText || prompt
      }
    }
    case 'define_subagent': {
      const target = firstString(args, ['Name', 'name'])
      const desc = firstString(args, ['Description', 'description'])
      return {
        kind: 'think',
        title: target ? 'Define subagent: ' + inlineText(target) : 'Define subagent',
        content: resultText || desc
      }
    }
    case 'manage_subagents': {
      const action = firstString(args, ['Action', 'action'])
      return {
        kind: 'think',
        title: action ? 'Manage subagents: ' + action : 'Manage subagents',
        content: resultText
      }
    }
    case 'swarm': {
      const action = firstString(args, ['action', 'Action'])
      const target = firstString(args, ['name', 'title'])
      const title = action
        ? 'Swarm ' + action + (target ? ': ' + inlineText(target) : '')
        : 'Swarm'
      return { kind: 'think', title, content: resultText }
    }
    case 'ask_question': {
      const questions = Array.isArray(args.questions) ? args.questions : []
      const first = typeof questions[0]?.question === 'string'
        ? inlineText(questions[0].question)
        : ''
      const title = questions.length === 1 && first
        ? first
        : questions.length > 1
          ? 'Questions'
          : renderTitle || 'Ask question'
      return { kind: 'other', title, content: resultText }
    }
    case 'schedule': {
      const secs = firstLine(args, ['DurationSeconds', 'durationSeconds'])
      const cron = firstString(args, ['CronExpression', 'cronExpression'])
      const prompt = firstString(args, ['Prompt', 'prompt'])
      const fallback = secs
        ? `Schedule ${secs}s timer`
        : cron
          ? 'Schedule ' + inlineText(cron)
          : 'Schedule'
      return { kind: 'other', title: renderTitle || fallback, content: resultText || prompt }
    }
    case 'send_message': {
      const recipient = firstString(args, ['Recipient', 'recipient'])
      const message = firstString(args, ['Message', 'message'])
      const fallback = recipient ? 'Message ' + recipient : 'Send message'
      return { kind: 'other', title: renderTitle || fallback, content: resultText || message }
    }
    case 'generate_image': {
      const imageName = firstString(args, ['ImageName', 'imageName'])
      const prompt = firstString(args, ['Prompt', 'prompt'])
      const title = imageName ? 'Generate image: ' + inlineText(imageName) : 'Generate image'
      return { kind: 'other', title, content: resultText || prompt }
    }
    default:
      return {
        kind: renderInfoKind(info),
        title: renderTitle || name || 'Tool',
        content: resultText
      }
  }
}

// GenAI Struct uses repeated named fields, unlike a JSON-encoded protobuf Struct.
function genaiStruct(value: Wire): Wire {
  if (!Array.isArray(value.fields)) return value
  return Object.fromEntries(value.fields.map(field => [field.name, genaiValue(field.value)]))
}

function genaiValue(value: Wire): unknown {
  if (!value) return null
  if (value.structValue) return genaiStruct(value.structValue)
  if (value.listValue) return (value.listValue.values ?? []).map(genaiValue)
  return value.stringValue ?? value.numberValue ?? value.boolValue ?? null
}

function mcpStep(step: Wire, args: Wire, summary: string, fallbackId: string) {
  const mt = step.mcpTool
  const generic = step.generic
  const toolCallStep = generic?.toolCallStep ?? generic?.result?.toolCallStep
  const direct = toolCallStep?.mcpServerToolCall
  const response = generic?.result?.toolResultStep
  const returned = response?.mcpServerToolResult
  const toolName = step.metadata?.toolCall?.name || toolCallStep?.functionCall?.name
  const proxy = toolName?.trim().toLowerCase() === 'call_mcp_tool'
  if (!mt && !proxy && !direct && !returned && step.type !== 'CORTEX_STEP_TYPE_MCP_TOOL') return

  let server = mt?.serverName || direct?.serverName || returned?.serverName
  let name = mt?.toolCall?.name || direct?.name || returned?.name
  let input = mt?.toolCall?.argumentsJson
  if (direct?.arguments) input = genaiStruct(direct.arguments)
  if (proxy) {
    const envelope = toolCallStep?.functionCall?.arguments
    const params = envelope ? genaiStruct(envelope) : args
    server ||= firstString(params, ['ServerName', 'serverName', 'server_name', 'server'])
    name ||= firstString(params, ['ToolName', 'toolName', 'tool_name', 'tool'])
    input ??= params.Arguments ?? params.arguments ?? params.args ?? {}
  } else {
    name ||= toolName
    input ??= args
  }

  const result = mt?.result ?? mt?.resultString ?? mt?.resultUri ?? generic?.result
  const error = step.error?.userErrorMessage || step.error?.shortError || response?.error
  const value = returned?.result ?? result?.resultValue
  const output = error || genericContent(generic) || result?.resultStruct ||
    (value && genaiValue(value)) || result || mt?.progressMessage
  const call = mcpTool(server, name || summary || 'MCP tool', input, result ?? step.error, output)
  const toolCallId = step.metadata?.toolCall?.id || mt?.toolCall?.id || toolCallStep?.id ||
    response?.callId || fallbackId
  return { ...call, toolCallId }
}

export function extractToolInfo(step: Wire, index: number, baseDir?: string) {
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
  const parsed = parseToolArgs(step)
  const mcp = mcpStep(step, parsed.args, summary, toolCallId)
  if (mcp) return { ...mcp, status }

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
    const cmd =
      rc.commandLine || rc.proposedCommandLine || rc.command || firstString(parsed.args, CMD_KEYS)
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
    const filePath = uriToPath(vf.absolutePathUri) || firstPath(parsed.args, READ_PATH_KEYS)
    const startLine =
      vf.startLine || firstLine(parsed.args, ['StartLine', 'startLine', 'start_line'])
    const endLine = vf.endLine || firstLine(parsed.args, ['EndLine', 'endLine', 'end_line'])
    kind = 'read'
    title = title || (filePath ? 'Read ' + filePath : 'Read file')
    rawInput = { path: filePath, startLine, endLine }
    locations = location(filePath, startLine, baseDir)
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
    const filePath = uriToPath(uri) || firstPath(parsed.args, EDIT_PATH_KEYS)
    kind = 'edit'
    title = title || ca.description || (filePath ? 'Edit ' + filePath : 'Edit file')
    rawInput = { path: filePath || undefined, description: ca.description || undefined }
    locations = location(filePath, undefined, baseDir)
    const stats = ca.diffStats
    const diffText = stats ? `+${stats.additions || 0} -${stats.deletions || 0}` : ''
    content = textContent(ca.description || diffText)
  } else if (type === 'CORTEX_STEP_TYPE_GREP_SEARCH' || step.grepSearch) {
    const gs = step.grepSearch || {}
    const dir = uriToPath(gs.searchPathUri)
    kind = 'search'
    title = title || `Grep "${gs.query || ''}"` + (dir ? ' in ' + dir : '')
    rawInput = { query: gs.query, path: dir || undefined }
    locations = location(dir, undefined, baseDir)
    content = textContent(gs.rawOutput || (gs.totalResults ? gs.totalResults + ' matches' : ''))
  } else if (type === 'CORTEX_STEP_TYPE_FIND' || step.find) {
    const fn = step.find || {}
    const dir = uriToPath(fn.searchDirectory)
    kind = 'search'
    title = title || `Find "${fn.pattern || '*'}"` + (dir ? ' in ' + dir : '')
    rawInput = { pattern: fn.pattern, path: dir || undefined }
    locations = location(dir, undefined, baseDir)
  } else if (type === 'CORTEX_STEP_TYPE_LIST_DIRECTORY' || step.listDirectory) {
    const ld = step.listDirectory || {}
    const dir = uriToPath(ld.directoryPathUri)
    kind = 'read'
    title = title || (dir ? 'List ' + dir : 'List directory')
    rawInput = { path: dir || undefined }
    locations = location(dir, undefined, baseDir)
  } else if (type === 'CORTEX_STEP_TYPE_READ_URL_CONTENT' || step.readUrlContent) {
    const ru = step.readUrlContent || {}
    const url = ru.url || firstString(parsed.args, ['Url', 'url', 'URL'])
    kind = 'fetch'
    title = title || (url ? 'Fetch ' + url : 'Read URL')
    rawInput = { url }
  } else if (type === 'CORTEX_STEP_TYPE_SEARCH_WEB' || step.searchWeb) {
    const sw = step.searchWeb || {}
    const query = sw.query || firstString(parsed.args, ['query', 'Query'])
    kind = 'fetch'
    title = title || (query ? 'Search web: ' + inlineText(query) : 'Search web')
    rawInput = { query }
  } else if (type === 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT' || step.invokeSubagent) {
    const sa = step.invokeSubagent || {}
    const first = Array.isArray(sa.subagents) ? sa.subagents[0] : undefined
    const name =
      sa.subagentName ||
      first?.role ||
      first?.typeName ||
      firstString(parsed.args, ['Role', 'role', 'TypeName', 'typeName', 'subagentName'])
    const prompt =
      sa.prompt || first?.initialPrompt || firstString(parsed.args, ['Prompt', 'prompt'])
    kind = 'think'
    title = title || (name ? 'Subagent: ' + inlineText(name) : 'Invoke subagent')
    rawInput = { subagent: name || undefined, prompt: prompt || undefined }
  } else if (type === 'CORTEX_STEP_TYPE_GENERATE_IMAGE' || step.generateImage) {
    const gi = step.generateImage || {}
    const imageName = gi.imageName || firstString(parsed.args, ['ImageName', 'imageName'])
    const prompt = gi.prompt || firstString(parsed.args, ['Prompt', 'prompt'])
    const mediaPath = uriToPath(gi.generatedMedia?.uri || '')
    kind = 'other'
    title = title || (imageName ? 'Generate image: ' + inlineText(imageName) : 'Generate image')
    rawInput = { imageName: imageName || undefined, prompt: prompt || undefined }
    locations = location(mediaPath, undefined, baseDir)
    content = textContent(prompt)
  } else if (type === 'CORTEX_STEP_TYPE_GENERIC' || step.generic || meta.toolCall?.name) {
    const mapped = mapGenericTool(meta.toolCall?.name || '', parsed.args, step, baseDir)
    kind = mapped.kind
    title = title || mapped.title
    rawInput = parsed.rawInput
    locations = mapped.locations
    content = textContent(mapped.content || '')
  } else {
    const shortType = type
      .replace(/^CORTEX_STEP_TYPE_/, '')
      .toLowerCase()
      .replace(/_/g, ' ')
    title = title || shortType || 'Tool'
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
