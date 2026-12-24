import { hash } from 'node:crypto'
import type { Wire } from '../shared-server/connect'
import { extractPlanEntries, extractToolInfo, extractUserText, interactionKey } from './tools'
import { inlineImage } from '@tctony/acp-core/local-image'

const SKIP_STEP_TYPES = new Set([
  'CORTEX_STEP_TYPE_UNSPECIFIED',
  'CORTEX_STEP_TYPE_DUMMY',
  'CORTEX_STEP_TYPE_FINISH',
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

function newImages(input: Wire, emitted: Set<string>) {
  const images = []
  for (const field of ['media', 'images']) {
    if (!Array.isArray(input?.[field])) continue
    // The two fields may mirror one another. Count equal attachments within each
    // field separately and retain only digests between snapshots.
    const counts = new Map<string, number>()
    for (const item of input[field]) {
      const data = field === 'media' ? item?.inlineData : item?.base64Data
      const image = inlineImage(item?.mimeType, data)
      if (!image) continue
      const digest = hash('sha256', image.data)
      const count = (counts.get(digest) ?? 0) + 1
      counts.set(digest, count)
      const key = digest + ':' + count
      if (emitted.has(key)) continue
      emitted.add(key)
      images.push(image)
    }
  }
  return images
}

export function createStepTracker(v2 = false, baseDir?: string) {
  const states = new Map<number, ReturnType<typeof newState>>()
  const activeCheckpoints = new Set<number>()
  let lastUsageKey = ''

  function newState() {
    return {
      type: '',
      userText: '',
      images: new Set<string>(),
      thinking: '',
      response: '',
      notifyText: '',
      errorText: '',
      toolEmitted: false,
      toolSig: '',
      planSig: '',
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

    // Interaction lifetime is independent of which steps have a visible tool update.
    const kind = step.status === 'CORTEX_STEP_STATUS_WAITING'
      ? interactionKey(step.requestedInteraction)
      : null
    const key = kind ? index + ':' + kind : null
    if (st.waitingKey !== key) {
      if (st.waitingKey) interactionResolved = { key: st.waitingKey }
      if (key && kind) interactionNeeded = { index, step, key, kind }
      st.waitingKey = key
    }

    const checkpoint = type === 'CORTEX_STEP_TYPE_CHECKPOINT'
    if (SKIP_STEP_TYPES.has(type) || (checkpoint && step.checkpoint?.intentOnly)) {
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
      const images = newImages(step.userInput, st.images)
      if (!seedOnly && !suppressUserMessage) {
        for (const content of images) {
          updates.push({ sessionUpdate: 'user_message_chunk', content })
        }
      }
      if (v2) {
        const id = step.userInput?.clientMessageId || 'user-' + index
        for (const update of updates) update.messageId = id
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
            ...(v2 && { messageId: 'thought-' + index }),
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
            // Separate replies even when the server reuses a message ID across steps.
            messageId: 'step-' + index,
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
    const tool = extractToolInfo(step, index, baseDir)
    if (checkpoint && tool.status === 'in_progress') {
      // A resumed session can skip the start, and stale snapshots can repeat it.
      if (seedOnly || st.toolEmitted) return { updates, interactionNeeded, interactionResolved }
      activeCheckpoints.add(index)
    } else if (checkpoint) {
      activeCheckpoints.delete(index)
    }
    const sig = JSON.stringify([
      tool.kind,
      tool.status,
      tool.title,
      tool.content || null,
      tool.rawInput || null,
      tool.locations || null
    ])
    if (!st.toolEmitted) {
      st.toolEmitted = true
      st.toolSig = sig
      if (!seedOnly) {
        const payload: Wire = {
          sessionUpdate: v2 ? 'tool_call_update' : 'tool_call',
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
          kind: tool.kind,
          status: tool.status
        }
        if (tool.rawInput) payload.rawInput = tool.rawInput
        if (tool.content) payload.content = tool.content
        if (tool.locations) payload.locations = tool.locations
        updates.push(payload)
      }
    }

    if (step.status === 'CORTEX_STEP_STATUS_DONE') {
      const entries = extractPlanEntries(step)
      if (entries) {
        const planSig = JSON.stringify(entries)
        if (planSig !== st.planSig) {
          st.planSig = planSig
          if (!seedOnly) updates.push({ sessionUpdate: 'plan', entries })
        }
      }
    }

    return { updates, interactionNeeded, interactionResolved }
  }

  // Cancellation can go straight to idle without updating the checkpoint step.
  function interruptCheckpoints() {
    const updates: Wire[] = []
    for (const index of activeCheckpoints) {
      const step = { type: 'CORTEX_STEP_TYPE_CHECKPOINT', status: 'CORTEX_STEP_STATUS_INTERRUPTED' }
      updates.push(...diffStep(index, step, false, false).updates)
    }
    return updates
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

  function retryQuestion(index: number, key: string) {
    const state = states.get(index)
    // Only a subsequent WAITING update may reopen the form.
    if (state?.waitingKey === key) state.waitingKey = null
  }

  return { diffStep, diffUsage, retryQuestion, interruptCheckpoints }
}
