import type { Connection, Id } from '@tctony/acp-core/acp'
import type { AppServer, Wire } from '../app-server/client'

const tag = 'send_user_message_question_reply'
const questionKey = (message: string, index: number) =>
  JSON.stringify(['request_user_input_async', message, index])

export function replies(item: Wire): Wire[] | undefined {
  if (item.type !== 'userMessage' || item.content?.length !== 1) return
  const block = item.content[0]
  if (block.type !== 'text' || typeof block.text !== 'string') return
  const text = block.text.trim()
  if (!text.startsWith('<' + tag + '>') || !text.endsWith('</' + tag + '>')) return
  try {
    const value = JSON.parse(text.slice(tag.length + 2, -tag.length - 3))
    const list = Array.isArray(value) ? value : [value]
    if (!list.length) return
    for (const reply of list) {
      if (typeof reply?.answer !== 'string' || typeof reply.question !== 'string') return
      const key = JSON.parse(reply.questionItemId)
      if (!Array.isArray(key) || key.length !== 3 || key[0] !== 'request_user_input_async' ||
          typeof key[1] !== 'string' || !Number.isSafeInteger(key[2]) || key[2] < 0) return
    }
    return list
  } catch {
    return
  }
}

function schema(questions: Wire[], required: boolean) {
  const properties: Wire = Object.create(null)
  for (const q of questions) {
    const options = q.options?.map((o: Wire) => ({
      const: o.label, title: o.label, description: o.description || undefined
    }))
    properties[q.id] = {
      type: 'string', title: q.question || q.header || q.id, description: q.header || undefined,
      _meta: { codex: { isOther: q.isOther, isSecret: q.isSecret } },
      oneOf: options?.length ? options : undefined
    }
    if (q.isOther && options?.length) {
      options.push({ const: 'None of the above', title: 'None of the above',
        description: 'Provide a different answer in the note field.' })
      properties[q.id + '_note'] = {
        type: 'string', title: 'Additional answer or note',
        _meta: { codex: { questionId: q.id, role: 'user_note', isSecret: q.isSecret } }
      }
    }
  }
  return { type: 'object', properties, required: required ? questions.map(q => q.id) : undefined }
}

function answer(result: Wire, q: Wire) {
  if (result.action === 'decline') return ['The user declined to answer this question.']
  const content = result.content
  const value = content?.[q.id]
  const note = content?.[q.id + '_note']
  const values = typeof value === 'string' ? [value] : []
  if (q.isOther && typeof note === 'string' && note.trim()) {
    values.push('user_note: ' + note.trim())
  }
  return values
}

const choices = [
  ['accept', 'allow_once', 'allow_once', 'Yes, proceed'],
  ['acceptForSession', 'allow_for_session', 'allow_always',
    "Yes, and don't ask again for this command in this session"],
  ['decline', 'decline', 'reject_once', 'No, continue without running it'],
  ['cancel', 'cancel', 'reject_once', 'No, and tell Codex what to do differently']
]

export class Interactions {
  private pending = new Map<Id, number>()
  private groups = new Map<string, { id: number; item: Wire; fields: string[] }>()
  private answered = new Set<string>()

  constructor(
    private sessionId: string,
    private client: Connection,
    private server: AppServer,
    private forms: boolean,
    private submit: (text: string) => void
  ) {}

  request({ id, method, params }: Wire) {
    if (this.pending.has(id)) return
    const sessionId = this.sessionId
    const toolCallId = params.itemId
    if (method === 'item/tool/requestUserInput') {
      if (!this.forms) return
      const questions: Wire[] = params.questions
      const acpId = this.client.request('elicitation/create', {
        sessionId, toolCallId, mode: 'form', message: 'Codex needs your input to continue.',
        requestedSchema: schema(questions, true), _meta: { codex: {
          autoResolutionMs: params.autoResolutionMs
        } }
      }, response => {
        this.pending.delete(id)
        if ('error' in response) return
        const result = response.result as Wire
        const answers: Wire = Object.create(null)
        if (result?.action === 'accept' || result?.action === 'decline') {
          for (const q of questions) answers[q.id] = { answers: answer(result, q) }
        }
        this.server.reply(id, { answers })
      })
      this.pending.set(id, acpId)
      return
    }

    const file = method === 'item/fileChange/requestApproval'
    const permissions = method === 'item/permissions/requestApproval'
    if (!file && !permissions && method !== 'item/commandExecution/requestApproval') return
    const available = file ? ['accept', 'acceptForSession', 'cancel']
      : params.availableDecisions ?? (params.additionalPermissions ? ['accept', 'cancel'] : null)
    const options = permissions ? [
      { optionId: 'allow_permissions_turn', name: 'Allow for turn', kind: 'allow_once' },
      { optionId: 'allow_permissions_session', name: 'Allow for session', kind: 'allow_always' },
      { optionId: 'reject_permissions', name: 'Reject', kind: 'reject_once' }
    ] : choices.filter(([key]) => !available || available.includes(key))
      .map(([key, optionId, kind, name]) => ({
        optionId, kind, name: file && key === 'acceptForSession'
          ? "Yes, and don't ask again for these files" : name
      }))
    const toolCall = {
      toolCallId, title: params.command || params.reason || (file ? 'Edit files' : 'Permissions'),
      kind: file ? 'edit' : permissions ? 'other' : 'execute', status: 'pending'
    }
    const acpId = this.client.request('session/request_permission', {
      sessionId, toolCall, options
    }, response => {
      this.pending.delete(id)
      if ('error' in response) return
      const outcome = (response.result as Wire)?.outcome
      const selected = outcome?.outcome === 'selected' ? outcome.optionId : 'cancel'
      if (!options.some(o => o.optionId === selected) && selected !== 'cancel') return
      if (permissions) {
        const granted = selected === 'allow_permissions_session'
          || selected === 'allow_permissions_turn'
        this.server.reply(id, {
          permissions: granted ? params.permissions : {},
          scope: selected === 'allow_permissions_session' ? 'session' : 'turn'
        })
      } else {
        const decision = choices.find(c => c[1] === selected)?.[0]
        if (decision) this.server.reply(id, { decision })
      }
    })
    this.pending.set(id, acpId)
  }

  resolve(id: Id) {
    const acpId = this.pending.get(id)
    if (acpId !== undefined) this.client.withdraw(acpId)
    this.pending.delete(id)
  }

  ask(item: Wire) {
    if (!this.forms || item.delivery !== 'async' || !item.questions?.length ||
        this.groups.has(item.id)) return
    const questions: Wire[] = item.questions.map((q: Wire, index: number) => ({
      id: 'question_' + index, key: questionKey(item.id, index), question: q.title,
      isSecret: false, isOther: !!q.options?.length,
      options: q.options?.map((label: string) => ({ label }))
    })).filter((q: Wire) => !this.answered.has(q.key))
    if (!questions.length) return
    const id = this.client.request('elicitation/create', {
      sessionId: this.sessionId, mode: 'form',
      message: 'Codex keeps working while you answer. Your answer continues the conversation.',
      requestedSchema: schema(questions, false), _meta: { codex: { delivery: 'async' } }
    }, response => {
      this.groups.delete(item.id)
      if ('error' in response) return
      const result = response.result as Wire
      if (result?.action !== 'accept' && result?.action !== 'decline') return
      const values = questions.flatMap(q => {
        const value = answer(result, q)
        if (!value.length) return []
        const text = value.at(-1)!.replace(/^user_note: /, '')
        return [{ answer: text, question: q.question, questionItemId: q.key }]
      })
      if (values.length) {
        this.submit('<' + tag + '>\n' + JSON.stringify(values) + '\n</' + tag + '>')
      }
    })
    this.groups.set(item.id, { id, item, fields: questions.map(q => q.key) })
  }

  accept(values: Wire[]) {
    for (const value of values) this.answered.add(value.questionItemId)
    for (const [key, group] of [...this.groups]) {
      if (!group.fields.some(field => this.answered.has(field))) continue
      this.client.withdraw(group.id)
      this.groups.delete(key)
      this.ask(group.item)
    }
  }

  withdrawQuestions() {
    for (const group of this.groups.values()) this.client.withdraw(group.id)
    this.groups.clear()
  }

  close() {
    for (const id of this.pending.keys()) this.resolve(id)
    this.withdrawQuestions()
  }
}
