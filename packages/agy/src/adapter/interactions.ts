import { mcpUrlRequest } from '@tctony/acp-core/mcp-auth'
import type { Wire } from '../shared-server/connect'
import { extractToolInfo, interactionKey, uriToPath } from './tools'

// Shared Server 1.6.1 CascadeUserInteraction variants with a boolean confirm reply.
// Deploy needs a deployment target, and searchWeb is a tool step only.
const confirmations = new Set([
  'openBrowserUrl', 'runExtensionCode', 'executeBrowserJavascript',
  'captureBrowserScreenshot', 'clickBrowserPixel', 'browserAction',
  'openBrowserSetup', 'confirmBrowserSetup', 'sendCommandInput',
  'readUrlContent', 'mcp', 'approvalInteraction'
])

// PermissionResource targets can be bare domains, even on a generic step.
const networkActions = new Set([
  'read_url', 'execute_url', 'download_url', 'search_web', 'read_url_content', 'open_browser_url'
])

function networkApproval(step: Wire, kind: string) {
  if (!['permission', 'readUrlContent', 'openBrowserUrl', 'approvalInteraction'].includes(kind)) {
    return
  }
  const permission = step.requestedInteraction.permission
  const { action, target } = permission?.resource ?? {}
  const search = step.searchWeb
  const url = step.readUrlContent?.url || step.openBrowserUrl?.url
  const isSearch = search || step.type === 'CORTEX_STEP_TYPE_SEARCH_WEB'
  const isRead = kind === 'readUrlContent' || step.type === 'CORTEX_STEP_TYPE_READ_URL_CONTENT'
  const isOpen = kind === 'openBrowserUrl' || step.type === 'CORTEX_STEP_TYPE_OPEN_BROWSER_URL'
  const networkResource = networkActions.has(action) || /^https?:\/\//i.test(target)
  if (!isSearch && !isRead && !isOpen && !url && !networkResource) return

  const fallback = isSearch ? 'Search web' : isOpen ? 'Open URL' : 'Read URL'
  const targets = [target, url, search?.query, search?.domain].filter(Boolean)
  const summary = !targets.length && step.metadata?.toolSummary
  const description = permission?.actionDescription || action || summary || fallback
  const details = [...new Set(targets)].filter(value => !description.includes(value))
  return {
    title: [description, ...details].join(' '),
    rawInput: { action, target, url, query: search?.query, domain: search?.domain }
  }
}

type Question = {
  question: string
  options?: { id: string; text: string }[]
  isMultiSelect?: boolean
}

function questionSchema(questions: Question[]) {
  const properties: Wire = {}
  for (const [i, question] of questions.entries()) {
    const key = 'question_' + i
    const title = question.question
    if (!question.options?.length) {
      properties[key] = { type: 'string', title }
      continue
    }
    const choices = question.options.map((option) => ({ const: option.id, title: option.text }))
    properties[key] = question.isMultiSelect
      ? { type: 'array', title, items: { type: 'string', anyOf: choices } }
      : { type: 'string', title, oneOf: choices }
    // Agent Shell folds the write-in field into its corresponding select.
    properties[key + '_custom'] = {
      type: 'string',
      title: 'Other',
      _meta: { _askUserQuestionCustomAnswer: { questionId: key } }
    }
  }
  return { type: 'object', properties }
}

export function buildInteractionRequest(
  sessionId: string, step: Wire, index: number, v2 = false, baseDir?: string
) {
  const req = step?.requestedInteraction
  const kindKey = interactionKey(req)
  if (!kindKey) return null
  const spec = req[kindKey]
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return null
  const tool = extractToolInfo(step, index, baseDir)

  if (kindKey === 'elicitation' && spec.mode === 'url') {
    const request = mcpUrlRequest(spec.serverName, spec.url)
    if (!request) return null
    const params: Wire = { sessionId, toolCallId: tool.toolCallId, ...request.params }
    return { method: 'elicitation/create', params, answerUrl: request.answer }
  }

  if (kindKey === 'askQuestion' || kindKey === 'elicitation') {
    const params: Wire = { sessionId, toolCallId: tool.toolCallId, mode: 'form' }
    if (kindKey === 'askQuestion') {
      if (!Array.isArray(spec.questions) || !spec.questions.length) return null
      for (const question of spec.questions) {
        if (typeof question?.question !== 'string') return null
        if (question.options == null) continue
        if (!Array.isArray(question.options)) return null
        for (const option of question.options) {
          if (typeof option?.id !== 'string' || typeof option.text !== 'string') return null
        }
      }
      params.message = tool.title
      params.requestedSchema = questionSchema(spec.questions)
    } else {
      if (spec.mode && spec.mode !== 'form') return null
      params.message = spec.message || tool.title
      try {
        params.requestedSchema = JSON.parse(spec.requestedSchemaJson)
      } catch {
        return null
      }
      if (params.requestedSchema?.type !== 'object') return null
    }
    return { method: 'elicitation/create', params }
  }

  const scoped = kindKey === 'permission' || kindKey === 'filePermission'
  if (!scoped && kindKey !== 'runCommand' && !confirmations.has(kindKey)) return null

  if (kindKey === 'permission') {
    const fields = [spec.actionDescription, spec.resource?.action, spec.resource?.target]
    if (fields.some(value => value != null && typeof value !== 'string')) return null
  }
  const network = networkApproval(step, kindKey)
  let title = tool.title
  if (network) {
    title = network.title
  } else if (kindKey === 'permission') {
    const desc =
      spec.actionDescription ||
      [spec.resource?.action, spec.resource?.target].filter(Boolean).join(' ')
    if (desc) title = desc
  } else if (kindKey === 'filePermission' && spec.absolutePathUri) {
    title = 'Access ' + uriToPath(spec.absolutePathUri)
  }

  const options = [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }]
  if (!network && scoped) {
    options.push({ optionId: 'allow_always', name: 'Allow for session', kind: 'allow_always' })
  }
  options.push({ optionId: 'reject_once', name: 'Reject', kind: 'reject_once' })

  const toolCall: Wire = {
    toolCallId: tool.toolCallId,
    title,
    kind: network ? 'fetch' : tool.kind,
    status: 'pending'
  }
  if (network) toolCall.rawInput = network.rawInput
  else if (tool.rawInput) toolCall.rawInput = tool.rawInput
  if (tool.locations) toolCall.locations = tool.locations

  const params: Wire = v2
    ? { sessionId, title, subject: { type: 'tool_call', toolCall }, options }
    : { sessionId, toolCall, options }
  return { method: 'session/request_permission', params }
}

function questionAnswers(questions: Question[], content: Wire) {
  const responses = []
  for (const [i, question] of questions.entries()) {
    const key = 'question_' + i
    const value = content[key]
    const choices = question.options || []
    const answer: Wire = { ...question }
    if (choices.length && value !== undefined) {
      const ids = question.isMultiSelect ? value : [value]
      if (!Array.isArray(ids) || ids.some((id) => !choices.some((o) => o.id === id))) return null
      answer.selectedOptionIds = ids
    }
    const text = choices.length ? content[key + '_custom'] : value
    if (text !== undefined && typeof text !== 'string') return null
    if (text) answer.writeInResponse = text
    if (!text && !answer.selectedOptionIds?.length) answer.skipped = true
    responses.push(answer)
  }
  return responses
}

export function buildInteractionReply(
  step: Wire,
  index: number,
  trajectoryId: string,
  result: Wire,
  options: { optionId: string }[] | undefined
) {
  const req = step?.requestedInteraction
  const kindKey = interactionKey(req)
  if (!kindKey) return null
  const spec = req[kindKey] || {}
  const interaction: Wire = { trajectoryId: trajectoryId || '', stepIndex: index }
  if (kindKey === 'askQuestion' || kindKey === 'elicitation') {
    const { action, content } = result || {}
    if (!['accept', 'decline', 'cancel'].includes(action)) return null
    if (
      action === 'accept' &&
      (!content || typeof content !== 'object' || Array.isArray(content))
    )
      return null
    if (kindKey === 'elicitation') {
      interaction.elicitation = { action }
      if (action === 'accept') interaction.elicitation.contentJson = JSON.stringify(content)
    } else if (action === 'accept') {
      const responses = questionAnswers(spec.questions, content)
      if (!responses) return null
      interaction.askQuestion = { responses }
    } else {
      interaction.askQuestion = { cancelled: true }
    }
    return interaction
  }

  const outcome = result?.outcome
  const selected = outcome?.outcome === 'selected' ? outcome.optionId : null
  if (outcome?.outcome !== 'cancelled' && !options?.some(o => o.optionId === selected)) {
    return null
  }
  const allow = selected === 'allow_once' || selected === 'allow_always'
  const scope =
    selected === 'allow_always' ? 'PERMISSION_SCOPE_CONVERSATION' : 'PERMISSION_SCOPE_ONCE'

  switch (kindKey) {
    case 'permission':
      interaction.permission = { allow, scope }
      break
    case 'filePermission':
      interaction.filePermission = {
        allow,
        scope,
        absolutePathUri: spec.absolutePathUri || ''
      }
      break
    case 'runCommand': {
      const cmd = step.runCommand?.proposedCommandLine || step.runCommand?.commandLine || ''
      interaction.runCommand = {
        confirm: allow,
        proposedCommandLine: cmd,
        submittedCommandLine: cmd
      }
      break
    }
    default:
      if (!confirmations.has(kindKey)) return null
      interaction[kindKey] = { confirm: allow }
      break
  }
  return interaction
}
