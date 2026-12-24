import { Connection } from '@tctony/acp-core/acp'
import { loginDecision, mcpLoginForm } from '@tctony/acp-core/mcp-auth'
import { approval, permission, type Approval } from './approvals'
import { login } from './mcp'
import { webRules } from './web-rules'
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
  const auth = query?.mcpAuthRequestQuery?.args
  if (forms && typeof auth?.serverIdentifier === 'string' && auth.serverIdentifier.trim()) {
    return {
      method: 'elicitation/create',
      params: { ...mcpLoginForm(auth.serverIdentifier), toolCallId: auth.toolCallId },
      answer(result: Wire) {
        const action = loginDecision(result)
        if (!action) return
        const response = action === 'accept' ? { approved: {} } : {
          rejected: { reason: 'Declined' }
        }
        return { interactionResponse: { id: query.id, mcpAuthRequestResponse: response } }
      }
    }
  }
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

type Pending = {
  item: Wire
  request?: number
  login?: AbortController
  status: 'waiting' | 'unsupported' | 'responding'
  card?: Approval
}

export class Interactions {
  private active = new Map<string, Pending>()
  private blocked = false
  policy?: { turnId: string; full: boolean; locked: boolean; accepted: boolean }
  private rules?: ReturnType<typeof webRules>

  constructor(private client: Connection, private host: Host, private sessionId: string,
    private forms: boolean, private cwd: string, private roots: string[], private v2: boolean,
    private changed: () => void, private notice: (message: string) => void) {}

  get pending() {
    for (const entry of this.active.values()) {
      if (entry.status === 'waiting' || entry.status === 'unsupported') return true
    }
    return false
  }

  get unsupported() {
    for (const entry of this.active.values()) {
      if (entry.status === 'unsupported') return true
    }
    return false
  }

  private state() {
    const pending = this.pending
    if (this.blocked === pending) return
    this.blocked = pending
    this.changed()
  }

  private withdraw(id: string, entry: Pending) {
    entry.login?.abort()
    if (entry.request) this.client.withdraw(entry.request)
    this.active.delete(id)
  }

  finish(turnId: string) {
    if (this.policy?.turnId === turnId) this.policy = undefined
    this.rules = undefined
    for (const [id, entry] of this.active) {
      if (!entry.item.turnId || entry.item.turnId === turnId) this.withdraw(id, entry)
    }
    this.state()
  }

  sync(items: Wire[]) {
    if (!items.length) this.rules = undefined
    for (const [id, entry] of this.active) {
      if (!items.some(item => item.interactionId === id)) this.withdraw(id, entry)
    }
    for (const item of items) {
      if (this.active.has(item.interactionId)) continue
      const card = approval(item)
      if (card && this.policy && (this.policy.locked || !this.policy.accepted)) {
        card.confirm = true
      }
      const entry: Pending = { item, card, status: 'responding' }
      this.active.set(item.interactionId, entry)
      if (card?.web) void this.web(entry, card)
      else this.present(entry)
    }
    this.state()
  }

  private unavailable(entry: Pending) {
    entry.status = 'unsupported'
    this.state()
    const item = entry.item
    const name = Object.keys(item.interactionQuery ?? item)
      .find(k => /^[a-zA-Z]+(Query|Approval|Elicitation|Args)$/.test(k)) ?? 'unknown'
    console.error('cursor-acp: unsupported pending interaction', name)
    this.notice('Open this session in the Cursor terminal to handle ' + name +
      ', or cancel the turn.')
  }

  private async web(entry: Pending, card: Approval) {
    const { turnId, interactionId, interactionQuery } = entry.item
    const policy = this.policy?.turnId === turnId ? this.policy : undefined
    let decision
    try {
      this.rules ??= webRules(this.host, this.cwd, this.roots)
      const rules = await this.rules
      const result = card.kind === 'search'
        ? rules.checkWebSearch(card.rawInput.searchTerm) : rules.checkWebFetch(card.rawInput.url)
      decision = result.decision
    } catch {
      console.error('cursor-acp: web rules unavailable, requiring review')
    }
    if (this.active.get(interactionId) !== entry) return
    if (decision === 'deny') {
      console.error('cursor-acp: web request denied by policy')
      return this.respond(entry, card.answer(false), true)
    }
    const skip = interactionQuery.webFetchRequestQuery?.skipApproval === true
    if (!policy || (decision !== 'allow' && decision !== 'unmatched')) card.confirm = true
    if (!card.confirm && (policy?.full || decision === 'allow' || skip)) {
      return this.respond(entry, card.answer(true))
    }
    this.present(entry)
  }

  private present(entry: Pending) {
    const { item, card } = entry
    const { interactionId } = item
    const spec = card ? permission(card, this.v2, this.forms) : interaction(item, this.forms)
    if (!spec) return this.unavailable(entry)
    entry.status = 'waiting'
    this.state()
    const params = { sessionId: this.sessionId, ...spec.params }
    const id = this.client.request(spec.method, params, response => {
      if (this.active.get(interactionId) !== entry) return
      if ('error' in response) return this.unavailable(entry)
      const answer: Wire | undefined = spec.answer(response.result ?? {})
      if (!answer) {
        console.error('cursor-acp: invalid interaction answer')
        this.present(entry)
        return
      }
      void this.respond(entry, answer)
    })
    entry.request = id
  }

  private async respond(entry: Pending, answer: Wire, denied = false) {
    const { item } = entry
    const { interactionId } = item
    const auth = answer.interactionResponse?.mcpAuthRequestResponse
    if (auth?.approved) {
      const controller = new AbortController()
      entry.login = controller
      const server = item.interactionQuery.mcpAuthRequestQuery.args.serverIdentifier
      try {
        await login(this.host, this.sessionId, this.cwd, server, controller.signal)
      } catch {
        if (controller.signal.aborted) return
        console.error('cursor-acp: MCP login failed')
        answer.interactionResponse.mcpAuthRequestResponse = {
          rejected: { reason: 'MCP login failed' }
        }
      }
      if (this.active.get(interactionId) !== entry) return
      entry.login = undefined
    }
    entry.status = 'responding'
    this.state()
    try {
      const result = await this.host.call('RespondToInteraction', {
        sessionId: this.sessionId, interactionId, ...answer
      })
      // A second client can win. Keep the ID until the watch stream drops it.
      const status = result.status
      if (status === 1 || status?.toString().endsWith('_ACCEPTED')) {
        console.error('cursor-acp: interaction answer accepted')
      } else if (status != null && status !== 2 && status !== 3 &&
          !/_ALREADY_RESOLVED$|_NOT_FOUND$/.test(status)) {
        throw new Error('Unknown interaction status')
      }
    } catch {
      if (this.active.get(interactionId) !== entry) return
      if (denied) {
        entry.status = 'unsupported'
        this.state()
        console.error('cursor-acp: could not deliver web policy denial')
        this.notice('Web access denied by policy. Could not send the decision. Cancel the turn.')
        return
      }
      console.error('cursor-acp: interaction answer failed, requesting a new decision')
      if (entry.card) entry.card.confirm = true
      this.present(entry)
    }
  }
}
