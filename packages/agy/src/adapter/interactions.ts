import type { Wire } from '../shared-server/connect'
import { extractToolInfo, interactionKey, uriToPath } from './tools'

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

export function buildInteractionRequest(sessionId: string, step: Wire, index: number) {
  const req = step?.requestedInteraction
  const kindKey = interactionKey(req)
  if (!kindKey) return null
  const spec = req[kindKey]
  const tool = extractToolInfo(step, index)

  if (kindKey === 'askQuestion' || kindKey === 'elicitation') {
    const params: Wire = { sessionId, toolCallId: tool.toolCallId, mode: 'form' }
    if (kindKey === 'askQuestion') {
      if (!Array.isArray(spec.questions) || !spec.questions.length) return null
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

  let title = tool.title
  if (kindKey === 'permission') {
    const desc =
      spec.actionDescription ||
      [spec.resource?.action, spec.resource?.target].filter(Boolean).join(' ')
    if (desc) title = desc
  } else if (kindKey === 'filePermission' && spec.absolutePathUri) {
    title = 'Access ' + uriToPath(spec.absolutePathUri)
  }

  const options = [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }]
  if (kindKey === 'permission' || kindKey === 'filePermission') {
    options.push({ optionId: 'allow_always', name: 'Allow for session', kind: 'allow_always' })
  }
  options.push({ optionId: 'reject_once', name: 'Reject', kind: 'reject_once' })

  const toolCall: Wire = {
    toolCallId: tool.toolCallId,
    title,
    kind: tool.kind,
    status: 'pending'
  }
  if (tool.rawInput) toolCall.rawInput = tool.rawInput
  if (tool.locations) toolCall.locations = tool.locations

  return { method: 'session/request_permission', params: { sessionId, toolCall, options } }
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
  result: Wire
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
  if (outcome?.outcome !== 'cancelled') {
    if (!['allow_once', 'allow_always', 'reject_once'].includes(selected)) return null
    if (selected === 'allow_always' && !['permission', 'filePermission'].includes(kindKey)) {
      return null
    }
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
      interaction[kindKey] = { confirm: allow }
      break
  }
  return interaction
}
