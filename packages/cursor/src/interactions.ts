import type { Connection } from '@tctony/acp-core/acp'
import type { Rpc, Wire } from './connect'

function toolKind(name: string) {
  if (/shell/i.test(name)) return 'execute'
  if (/read|list|^ls/i.test(name)) return 'read'
  if (/grep|search|glob/i.test(name)) return 'search'
  if (/write|edit|delete/i.test(name)) return 'edit'
  return 'other'
}

export function toolUpdate(event: Wire, done: boolean) {
  const tool = event.toolCall ?? {}
  const key = Object.keys(tool).find(k => k.endsWith('ToolCall')) ?? 'tool'
  const name = key.replace(/ToolCall$/, '')
  const args = tool[key]?.args ?? {}
  const result = tool[key]?.result
  const failed = result?.error || result?.rejected || result?.permissionDenied
  return {
    sessionUpdate: done ? 'tool_call_update' : 'tool_call',
    toolCallId: event.callId, title: args.command || args.path || name, kind: toolKind(name),
    status: done ? (failed ? 'failed' : 'completed') : 'in_progress',
    rawInput: args, rawOutput: result
  }
}

function approval(sessionId: string, request: Wire) {
  const op = request.operation ?? {}
  const name = ['shell', 'write', 'delete', 'read', 'mcp'].find(k => op[k]) ?? 'tool'
  const args = op[name] ?? {}
  const title = args.command || [name, args.path || args.toolName].filter(Boolean).join(' ')
  return {
    method: 'session/request_permission',
    params: {
      sessionId,
      toolCall: {
        toolCallId: request.toolCallId, title, kind: toolKind(name),
        status: 'pending', rawInput: args
      },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }
      ]
    },
    answer(result: Wire) {
      const choice = result?.outcome
      const approved = choice?.outcome === 'selected' && choice.optionId === 'allow_once'
      return { execApproval: { approved } }
    }
  }
}

function question(sessionId: string, query: Wire) {
  const { args, toolCallId } = query.askQuestionInteractionQuery
  const questions: Wire[] = args.questions
  const properties: Wire = {}
  for (const q of questions) {
    const options = q.options?.map((o: Wire) => ({ const: o.id, title: o.label }))
    const item = { type: 'string', oneOf: options?.length ? options : undefined }
    properties[q.id] = q.allowMultiple
      ? { title: q.prompt, type: 'array', items: item }
      : { title: q.prompt, ...item }
  }
  return {
    method: 'elicitation/create',
    params: {
      sessionId, toolCallId, mode: 'form', message: args.title || 'Cursor',
      requestedSchema: { type: 'object', properties }
    },
    answer(result: Wire) {
      const answers = questions.map(q => {
        const value = result?.content?.[q.id]
        if (!q.options?.length) return { questionId: q.id, freeformText: value ?? '' }
        const selectedOptionIds = Array.isArray(value) ? value : [value].filter(Boolean)
        return { questionId: q.id, selectedOptionIds }
      })
      const response = result?.action === 'accept'
        ? { success: { answers } }
        : { rejected: { reason: 'Declined' } }
      return { interactionResponse: {
        id: query.id, askQuestionInteractionResponse: { result: response }
      } }
    }
  }
}

export class Interactions {
  private pending = new Map<string, number>()

  constructor(
    private client: Connection,
    private rpc: Rpc,
    private sessionId: string,
    private forms: boolean
  ) {}

  sync(items: Wire[]) {
    const active = new Set(items.map(i => i.interactionId))
    for (const [id, request] of this.pending) {
      if (!active.has(id)) {
        this.client.withdraw(request)
        this.pending.delete(id)
      }
    }
    for (const item of items) {
      const { interactionId, execApproval, interactionQuery } = item
      if (this.pending.has(interactionId)) continue
      const request = execApproval ? approval(this.sessionId, execApproval)
        : this.forms && interactionQuery?.askQuestionInteractionQuery
          ? question(this.sessionId, interactionQuery) : undefined
      if (!request) {
        console.error('cursor-acp: answer this interaction in Cursor')
        continue
      }
      const id = this.client.request(request.method, request.params, reply => {
        if ('error' in reply) return
        void this.rpc.call('RespondToInteraction', {
          sessionId: this.sessionId, interactionId, ...request.answer(reply.result as Wire)
        }).catch(() => console.error('cursor-acp: could not answer interaction'))
      })
      this.pending.set(interactionId, id)
    }
  }
}
