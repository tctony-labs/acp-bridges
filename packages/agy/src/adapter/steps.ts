import type { Wire } from '../shared-server/connect'
import { extractToolInfo, extractUserText, interactionKey } from './tools'

const SKIP_STEP_TYPES = new Set([
  'CORTEX_STEP_TYPE_UNSPECIFIED',
  'CORTEX_STEP_TYPE_DUMMY',
  'CORTEX_STEP_TYPE_FINISH',
  'CORTEX_STEP_TYPE_CHECKPOINT',
  'CORTEX_STEP_TYPE_CONFIG',
  'CORTEX_STEP_TYPE_EPHEMERAL_MESSAGE',
  'CORTEX_STEP_TYPE_CONVERSATION_HISTORY',
  'CORTEX_STEP_TYPE_KNOWLEDGE_ARTIFACTS',
  'CORTEX_STEP_TYPE_KI_INSERTION',
  'CORTEX_STEP_TYPE_DIRECTORY_RULES',
  'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
  'CORTEX_STEP_TYPE_SUGGESTED_RESPONSES',
  'CORTEX_STEP_TYPE_CODE_ACKNOWLEDGEMENT'
])

export function createStepTracker() {
  const states = new Map<number, ReturnType<typeof newState>>()
  let lastUsageKey = ''

  function newState() {
    return {
      type: '',
      userText: '',
      thinking: '',
      response: '',
      notifyText: '',
      errorText: '',
      toolEmitted: false,
      toolSig: '',
      waitingKey: null as string | null
    }
  }

  function stringDelta(prev: string, next: string) {
    if (!next || next === prev) return ''
    // Fallback if server rewrote text: emit nothing if shorter, else suffix difference.
    return next.length > prev.length ? next.slice(prev.length) : ''
  }

  function diffStep(index: number, step: Wire, suppressUserMessage: boolean, seedOnly: boolean) {
    const updates: Wire[] = []
    let interactionNeeded = null
    let interactionResolved = null

    if (!step || typeof step !== 'object') {
      return { updates, interactionNeeded, interactionResolved }
    }
    const st = states.get(index) ?? newState()
    states.set(index, st)
    const type = step.type || st.type
    st.type = type

    if (SKIP_STEP_TYPES.has(type)) {
      return { updates, interactionNeeded, interactionResolved }
    }

    if (type === 'CORTEX_STEP_TYPE_USER_INPUT') {
      const text = extractUserText(step)
      const delta = stringDelta(st.userText, text)
      if (delta) {
        st.userText = text
        if (!seedOnly && !suppressUserMessage) {
          updates.push({
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: delta }
          })
        }
      }
      return { updates, interactionNeeded, interactionResolved }
    }

    if (type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') {
      const pr = step.plannerResponse || {}
      const thinking = typeof pr.thinking === 'string' ? pr.thinking : ''
      const thinkDelta = stringDelta(st.thinking, thinking)
      if (thinkDelta) {
        st.thinking = thinking
        if (!seedOnly) {
          updates.push({
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: thinkDelta }
          })
        }
      }
      const resp =
        typeof pr.modifiedResponse === 'string' && pr.modifiedResponse
          ? pr.modifiedResponse
          : typeof pr.response === 'string'
            ? pr.response
            : ''
      const respDelta = stringDelta(st.response, resp)
      if (respDelta) {
        st.response = resp
        if (!seedOnly) {
          updates.push({
            sessionUpdate: 'agent_message_chunk',
            messageId: pr.messageId || 'step-' + index,
            content: { type: 'text', text: respDelta }
          })
        }
      }
      return { updates, interactionNeeded, interactionResolved }
    }

    if (type === 'CORTEX_STEP_TYPE_NOTIFY_USER') {
      const text = step.notifyUser?.notificationContent || ''
      const delta = stringDelta(st.notifyText, text)
      if (delta) {
        st.notifyText = text
        if (!seedOnly) {
          updates.push({
            sessionUpdate: 'agent_message_chunk',
            messageId: 'notify-' + index,
            content: { type: 'text', text: delta }
          })
        }
      }
      return { updates, interactionNeeded, interactionResolved }
    }

    if (type === 'CORTEX_STEP_TYPE_ERROR_MESSAGE') {
      const em = step.errorMessage || {}
      if (em.shouldShowUser === false) return { updates, interactionNeeded, interactionResolved }
      const errText = em.error?.userErrorMessage || em.error?.shortError || ''
      const delta = stringDelta(st.errorText, errText)
      if (delta) {
        st.errorText = errText
        if (!seedOnly) {
          updates.push({
            sessionUpdate: 'agent_message_chunk',
            messageId: 'error-' + index,
            content: { type: 'text', text: 'Error: ' + delta }
          })
        }
      }
      return { updates, interactionNeeded, interactionResolved }
    }

    // Tool call / progress step
    const tool = extractToolInfo(step, index)
    const sig = JSON.stringify([
      tool.status,
      tool.title,
      tool.content || null,
      tool.rawInput || null
    ])
    if (!st.toolEmitted) {
      st.toolEmitted = true
      st.toolSig = sig
      if (!seedOnly) {
        const payload: Wire = {
          sessionUpdate: 'tool_call',
          toolCallId: tool.toolCallId,
          title: tool.title,
          kind: tool.kind,
          status: tool.status
        }
        if (tool.rawInput) payload.rawInput = tool.rawInput
        if (tool.content) payload.content = tool.content
        if (tool.locations) payload.locations = tool.locations
        updates.push(payload)
      }
    } else if (sig !== st.toolSig) {
      st.toolSig = sig
      if (!seedOnly) {
        const payload: Wire = {
          sessionUpdate: 'tool_call_update',
          toolCallId: tool.toolCallId,
          title: tool.title,
          status: tool.status
        }
        if (tool.rawInput) payload.rawInput = tool.rawInput
        if (tool.content) payload.content = tool.content
        if (tool.locations) payload.locations = tool.locations
        updates.push(payload)
      }
    }

    const reqKey =
      step.status === 'CORTEX_STEP_STATUS_WAITING'
        ? interactionKey(step.requestedInteraction)
        : null
    if (reqKey) {
      const interactionId = index + ':' + reqKey
      if (st.waitingKey !== interactionId) {
        if (st.waitingKey) interactionResolved = { key: st.waitingKey }
        st.waitingKey = interactionId
        interactionNeeded = { index, step, key: interactionId }
      }
    } else if (st.waitingKey) {
      const prevKey = st.waitingKey
      st.waitingKey = null
      interactionResolved = { key: prevKey }
    }

    return { updates, interactionNeeded, interactionResolved }
  }

  function diffUsage(contextWindowUsage: Wire) {
    if (!contextWindowUsage) return null
    const used = Number(contextWindowUsage.estimatedTokensUsed)
    const size = Number(contextWindowUsage.maxContextTokens)
    if (!Number.isFinite(used) || !Number.isFinite(size) || size <= 0) return null
    const key = used + '/' + size
    if (key === lastUsageKey) return null
    lastUsageKey = key
    return { sessionUpdate: 'usage_update', used, size }
  }

  return { diffStep, diffUsage }
}
