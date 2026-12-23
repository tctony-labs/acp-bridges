import { Connection } from '@tctony/acp-core/acp'
import type { Host, Wire } from './host'

function questionForm(questions: Wire[]) {
  const properties: Wire = {}
  for (const [i, q] of questions.entries()) {
    const key = 'question_' + i
    const title = q.prompt || q.promptMarkdown
    const choices = q.options?.map((o: Wire) => ({ const: o.id, title: o.label }))
    if (!choices?.length) {
      properties[key] = { type: 'string', title }
      continue
    }
    properties[key] = q.allowMultiple
      ? { type: 'array', title, items: { type: 'string', anyOf: choices } }
      : { type: 'string', title, oneOf: choices }
    properties[key + '_custom'] = {
      type: 'string', title: 'Other', _meta: { _askUserQuestionCustomAnswer: { questionId: key } }
    }
  }
  return { type: 'object', properties }
}

function answerQuestions(questions: Wire[], result: Wire) {
  if (!['accept', 'cancel', 'decline'].includes(result.action)) return
  if (result.action !== 'accept') return { rejected: { reason: 'Declined' } }
  const answers = []
  for (const [index, question] of questions.entries()) {
    const key = 'question_' + index
    const value = result.content?.[key]
    const options = question.options ?? []
    const empty = !options.length || value == null || (!question.allowMultiple && value === '')
    const ids = empty ? [] : question.allowMultiple ? value : [value]
    const text = options.length ? result.content?.[key + '_custom'] : value
    if (!Array.isArray(ids) || (!ids.length && !text) ||
        ids.some(id => !options.some((o: Wire) => o.id === id)) ||
        (text != null && typeof text !== 'string')) return
    answers.push({ questionId: question.id, selectedOptionIds: ids, freeformText: text })
  }
  return { success: { answers } }
}

function interaction(item: Wire, forms: boolean) {
  const query = item.interactionQuery
  const ask = query?.askQuestionInteractionQuery
  const questions = ask?.args?.questions
  const mcp = item.mcpElicitation
  if (forms && questions?.length && !ask.adminSettingApproval) {
    return {
      method: 'elicitation/create',
      params: { toolCallId: ask.toolCallId, message: ask.args.title || 'Question',
        mode: 'form', requestedSchema: questionForm(questions) },
      answer(response: Wire) {
        const result = answerQuestions(questions, response)
        if (result) return { interactionResponse: {
          id: query.id, askQuestionInteractionResponse: { result }
        } }
      }
    }
  }
  if (forms && mcp?.elicitation) {
    const { message, requestedSchemaJson } = mcp.elicitation
    let requestedSchema
    try {
      requestedSchema = JSON.parse(requestedSchemaJson)
    } catch {
      return
    }
    if (requestedSchema?.type !== 'object') return
    return {
      method: 'elicitation/create',
      params: { message, requestedSchema, mode: 'form', toolCallId: mcp.toolCallId },
      answer({ action, content }: Wire) {
        if (!['accept', 'decline', 'cancel'].includes(action)) return
        return { mcpElicitation: {
          action: action === 'accept' ? 1 : action === 'decline' ? 2 : 3,
          content: action === 'accept' ? content : undefined
        } }
      }
    }
  }
}

export class Interactions {
  private latest: Wire[] = []
  private active = new Map<string, number | undefined>()

  constructor(private client: Connection, private host: Host, private sessionId: string,
    private forms: boolean) {}

  get pending() {
    return this.active.size > 0
  }

  get unsupported() {
    for (const request of this.active.values()) {
      if (request === undefined) return true
    }
    return false
  }

  withdrawForms() {
    for (const [id, request] of this.active) {
      if (request === undefined) continue
      this.client.withdraw(request)
      this.active.delete(id)
    }
    this.latest = this.latest.filter(item => this.active.has(item.interactionId))
  }

  sync(items: Wire[]) {
    this.latest = items
    for (const [id, request] of this.active) {
      if (items.some(item => item.interactionId === id)) continue
      if (request) this.client.withdraw(request)
      this.active.delete(id)
    }
    for (const item of items) {
      const { interactionId } = item
      if (this.active.has(interactionId)) continue
      const spec = interaction(item, this.forms)
      if (!spec) {
        this.active.set(interactionId, undefined)
        console.error('cursor-acp: unsupported pending interaction',
          Object.keys(item.interactionQuery ?? item)
            .find(k => /Query$|Approval$|Elicitation$/.test(k))
            ?? 'unknown')
        continue
      }
      const params = { sessionId: this.sessionId, ...spec.params }
      const id = this.client.request(spec.method, params, response => {
        if (this.active.get(interactionId) !== id) return
        const answer = spec.answer(('result' in response ? response.result : null) ?? {})
        if (!answer) {
          console.error('cursor-acp: invalid interaction answer')
          if ('result' in response) {
            this.active.delete(interactionId)
            this.sync(this.latest)
          }
          return
        }
        void this.host.call('RespondToInteraction', {
          sessionId: this.sessionId, interactionId, ...answer
        }).catch(() => {
          if (this.active.get(interactionId) !== id) return
          console.error('cursor-acp: answer failed. Reloading pending questions.')
          this.active.delete(interactionId)
          this.sync(this.latest)
        })
      })
      this.active.set(interactionId, id)
    }
  }
}
