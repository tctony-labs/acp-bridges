import type { Wire } from './host'

export type Approval = {
  toolCallId: string
  title: string
  kind: string
  rawInput: Wire
  confirm: boolean
  web?: boolean
  answer: (allow: boolean) => Wire
}

function execution(request: Wire, interactionId: string): Approval | undefined {
  const { operation, toolCallId } = request
  if (!operation || (!operation.type && !toolCallId)) return
  const key = Object.keys(operation).find(k => k !== 'type')
  if (!key) return
  const data = operation[key]
  if (!data) return
  let title, kind
  switch (key) {
    case 'shell':
      if (!data.command) return
      title = [data.command, data.workingDirectory].filter(Boolean).join(' in ')
      kind = 'execute'
      break
    case 'read':
    case 'write':
    case 'delete':
      if (!data.path) return
      title = key + ' ' + data.path
      kind = key === 'write' ? 'edit' : key
      break
    case 'mcp':
      if (!data.toolName) return
      title = [data.providerIdentifier || data.name, data.toolName].filter(Boolean).join(' / ')
      kind = 'other'
      break
    case 'task':
    case 'tool':
      title = data.description || data.title || data.toolName
      if (!title) return
      kind = 'other'
      break
    default: return
  }
  const reason = data.hookAsk?.reason || data.smartModeApprovalReason || data.reason
  const confirm = !!(data.hookAsk || data.teamControl || data.smartModeApprovalRequestId ||
    data.smartModeApprovalReason || data.smartModeClassifierBlockReason || data.blockReason ||
    data.reasons?.length || request.hookToolName || data.reason)
  return {
    toolCallId: toolCallId || interactionId, kind, rawInput: data, confirm,
    title: reason ? title + '\n' + reason : title,
    answer: allow => ({
      execApproval: allow ? { approved: true } : { approved: false, reason: 'Declined' }
    })
  }
}

export function approval(item: Wire): Approval | undefined {
  if (item.execApproval) return execution(item.execApproval, item.interactionId)
  const query = item.interactionQuery
  if (!query) return
  const search = query.webSearchRequestQuery
  const fetch = query.webFetchRequestQuery
  const image = query.generateImageRequestQuery
  const mode = query.switchModeRequestQuery
  const request = search ?? fetch ?? image ?? mode
  const args = request?.args
  if (!args) return
  const toolCallId = request.toolCallId || args.toolCallId || item.interactionId
  const review = request.hookApprovalRequirement ?? request.smartModeApproval
  let title, kind, response
  if (search && typeof args.searchTerm === 'string' && args.searchTerm.trim()) {
    title = (search.xSearch ? 'Search X: ' : 'Search web: ') + args.searchTerm
    kind = 'search'
    response = 'webSearchRequestResponse'
  } else if (fetch && typeof args.url === 'string' && URL.canParse(args.url) &&
      /^https?:\/\//i.test(args.url)) {
    title = 'Fetch ' + args.url
    kind = 'fetch'
    response = 'webFetchRequestResponse'
  } else if (image && args.description) {
    title = ['Generate image: ' + args.description, args.filePath,
      ...args.referenceImagePaths ?? []].filter(Boolean).join('\n')
    kind = 'other'
    response = 'generateImageRequestResponse'
  } else if (mode && ['agent', 'plan'].includes(args.targetModeId)) {
    title = ['Switch to ' + args.targetModeId + ' mode', args.explanation]
      .filter(Boolean).join('\n')
    kind = 'switch_mode'
    response = 'switchModeRequestResponse'
  } else return
  return {
    toolCallId, kind, rawInput: args,
    title: review?.reason ? title + '\n' + review.reason : title,
    confirm: !!(review || mode || image),
    web: !!(search || fetch),
    answer: allow => ({ interactionResponse: {
      id: query.id, [response]: allow ? { approved: {} } : { rejected: { reason: 'Declined' } }
    } })
  }
}

export function permission(card: Approval, v2: boolean, forms: boolean) {
  const { toolCallId, title, kind, rawInput } = card
  // Agent Shell can auto-answer allow_once. A forced review needs a separate user decision.
  if (card.confirm) {
    if (!forms) return
    const details = rawInput.diffString || (rawInput.args && JSON.stringify(rawInput.args))
    return {
      method: 'elicitation/create',
      params: { toolCallId, mode: 'form', message: details ? title + '\n' + details : title,
        requestedSchema: { type: 'object', required: ['decision'], properties: {
          decision: { type: 'string', title: 'Permission', oneOf: [
            { const: 'reject', title: 'Reject' }, { const: 'allow', title: 'Allow once' }
          ] }
        } } },
      answer(result: Wire) {
        if (result.action === 'decline' || result.action === 'cancel') return card.answer(false)
        const choice = result.content?.decision
        if (result.action !== 'accept' || !['allow', 'reject'].includes(choice)) return
        return card.answer(choice === 'allow')
      }
    }
  }
  const toolCall = { toolCallId, title, kind, rawInput, status: 'pending' }
  const options = [
    { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }
  ]
  return {
    method: 'session/request_permission',
    params: v2
      ? { title, subject: { type: 'tool_call', toolCall }, options } : { toolCall, options },
    answer(result: Wire) {
      const { outcome, optionId } = result.outcome ?? {}
      if (outcome === 'cancelled') return card.answer(false)
      if (outcome !== 'selected' || !options.some(o => o.optionId === optionId)) return
      return card.answer(optionId === 'allow_once')
    }
  }
}
