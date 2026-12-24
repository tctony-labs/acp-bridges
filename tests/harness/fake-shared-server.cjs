const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

function encodeConnectFrame(value) {
  const data = Buffer.from(JSON.stringify(value))
  const header = Buffer.alloc(5)
  header.writeUInt32BE(data.length, 1)
  return Buffer.concat([header, data])
}

function defaultModels() {
  return {
    response: {
      defaultAgentModelId: 'gemini-4-neon-high',
      models: {
        'gemini-4-neon-high': {
          displayName: 'Gemini Neon (High)',
          recommended: true,
          model: 'MODEL_PLACEHOLDER_M532'
        },
        'gemini-4-neon-medium': {
          displayName: 'Gemini Neon (Medium)',
          recommended: true,
          model: 'MODEL_PLACEHOLDER_M533'
        },
        'gemini-4-hydrogen-high': {
          displayName: 'Gemini Hydrogen (High)',
          recommended: true,
          model: 'MODEL_PLACEHOLDER_M525'
        },
        'gemini-4-hydrogen-medium': {
          displayName: 'Gemini Hydrogen (Medium)',
          recommended: true,
          model: 'MODEL_PLACEHOLDER_M526'
        }
      },
      groupedModels: {
        'gemini-4-neon': {
          displayName: 'Gemini Neon',
          supportedThinkingLevels: [
            { thinkingSuffix: 'medium', thinkingDisplayName: 'Medium' },
            { thinkingSuffix: 'high', thinkingDisplayName: 'High' }
          ]
        },
        'gemini-4-hydrogen': {
          displayName: 'Gemini Hydrogen',
          supportedThinkingLevels: [
            { thinkingSuffix: 'medium', thinkingDisplayName: 'Medium' },
            { thinkingSuffix: 'high', thinkingDisplayName: 'High' }
          ]
        }
      },
      agentModelSorts: [{
        displayName: 'Recommended',
        groups: [{
          modelIds: [
            'gemini-4-neon-high',
            'gemini-4-neon-medium',
            'gemini-4-hydrogen-high',
            'gemini-4-hydrogen-medium'
          ]
        }]
      }]
    }
  }
}

function defaultQuota() {
  return {
    response: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            {
              bucketId: 'gemini-weekly',
              displayName: 'Weekly Limit Remaining',
              window: 'weekly',
              remainingFraction: 0.95,
              resetTime: '2026-12-27T00:29:29Z'
            },
            {
              bucketId: 'gemini-5h',
              displayName: 'Five Hour Limit Remaining',
              window: '5h',
              remainingFraction: 0.78,
              resetTime: '2026-12-20T05:13:46Z'
            }
          ]
        },
        {
          displayName: 'Claude and GPT models',
          buckets: [
            {
              bucketId: '3p-weekly',
              displayName: 'Weekly Limit Remaining',
              window: 'weekly',
              remainingFraction: 1
            },
            {
              bucketId: '3p-5h',
              displayName: 'Five Hour Limit Remaining',
              window: '5h',
              remainingFraction: 1
            }
          ]
        }
      ]
    }
  }
}

function createFakeSharedServer(home, opts = {}) {
  let token = opts.csrfToken || 'secret-csrf-token-initial'
  let pid = opts.pid || process.pid
  let port = 0
  let server = null
  let seq = 0
  let quotaDelayMs = opts.quotaDelayMs || 0
  let quotaFail = opts.quotaFail || false
  let quotaEmpty = opts.quotaEmpty || false
  let userStatusFail = opts.userStatusFail || false
  let permissionPreset = opts.permissionPreset || 'AGENT_PERMISSION_PRESET_DEFAULT'
  let streamTailOnlyOnReconnect = false

  const calls = []
  const conversations = new Map()
  const subscribers = new Map() // convId -> Set<res>
  const summarySubscribers = new Set()
  const deleted = []

  function discoveryFile() {
    return path.join(home, '.gemini', 'antigravity-cli', 'daemon', 'cli-server.json')
  }

  function writeDiscovery() {
    const file = discoveryFile()
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    fs.writeFileSync(file, JSON.stringify({
      schemaVersion: 1,
      protocolVersion: 1,
      pid,
      port,
      csrfToken: token,
      startedAt: Math.floor(Date.now() / 1000),
      version: '1.6.1',
      mode: 'remote-control'
    }), { mode: 0o600 })
  }

  function removeDiscovery() {
    fs.rmSync(discoveryFile(), { force: true })
  }

  function summary(conv) {
    return {
      annotations: { title: conv.title },
      stepCount: conv.steps.length,
      lastModifiedTime: conv.lastModifiedTime,
      workspaces: conv.workspaces,
      trajectoryMetadata: { parentConversationId: conv.parentConversationId }
    }
  }

  function publishSummaries(updates, deletes = []) {
    const frame = encodeConnectFrame({ updates, deletes })
    for (const res of summarySubscribers) res.write(frame)
  }

  function makeConv(id, {
    cwd = home,
    title = '',
    parentConversationId,
    steps = [],
    status = 'CASCADE_RUN_STATUS_IDLE'
  } = {}) {
    const conv = {
      id,
      trajectoryId: 'traj-' + id,
      workspaces: [{ workspaceFolderAbsoluteUri: pathToFileURL(cwd).href }],
      title,
      parentConversationId,
      steps: steps.slice(),
      status,
      lastModifiedTime: new Date().toISOString(),
      contextWindowUsage: null,
      waiters: new Map()
    }
    conversations.set(id, conv)
    publishSummaries({ [id]: summary(conv) })
    return conv
  }

  function broadcast(convId, updatePayload) {
    const set = subscribers.get(convId)
    if (!set) return
    const frame = encodeConnectFrame({ update: updatePayload })
    for (const res of [...set]) {
      if (res.writableEnded || res.destroyed) {
        set.delete(res)
        continue
      }
      res.write(frame)
    }
  }

  function sendStepsUpdate(conv, indices, { status, contextWindowUsage } = {}) {
    if (status) conv.status = status
    if (contextWindowUsage) conv.contextWindowUsage = contextWindowUsage
    conv.lastModifiedTime = new Date().toISOString()
    publishSummaries({ [conv.id]: summary(conv) })
    const payload = {
      conversationId: conv.id,
      trajectoryId: conv.trajectoryId,
      status: conv.status,
      fullyIdle: conv.status === 'CASCADE_RUN_STATUS_IDLE'
    }
    if (indices && indices.length) {
      payload.mainTrajectoryUpdate = {
        stepsUpdate: {
          indices,
          steps: indices.map(i => conv.steps[i]),
          totalLength: conv.steps.length
        }
      }
    }
    if (contextWindowUsage) payload.contextWindowUsage = contextWindowUsage
    broadcast(conv.id, payload)
  }

  function runExternalTurn(convId, text, replyText, { tool, delayMs = 20 } = {}) {
    const conv = conversations.get(convId)
    if (!conv) throw new Error('Missing conv ' + convId)
    const userIdx = conv.steps.length
    conv.steps.push({
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      status: 'CORTEX_STEP_STATUS_DONE',
      userInput: {
        items: [{ text }],
        clientMessageId: 'ext-' + (++seq)
      }
    })
    sendStepsUpdate(conv, [userIdx], { status: 'CASCADE_RUN_STATUS_RUNNING' })

    const finish = () => {
      if (tool) {
        const toolIdx = conv.steps.length
        conv.steps.push({
          type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
          status: 'CORTEX_STEP_STATUS_RUNNING',
          metadata: { toolCall: { id: 'tool-' + toolIdx }, toolSummary: 'Run ' + tool },
          runCommand: { commandLine: tool }
        })
        sendStepsUpdate(conv, [toolIdx], { status: 'CASCADE_RUN_STATUS_RUNNING' })
        conv.steps[toolIdx] = {
          ...conv.steps[toolIdx],
          status: 'CORTEX_STEP_STATUS_DONE',
          runCommand: { commandLine: tool, combinedOutput: { full: 'ok' }, exitCode: 0 }
        }
        sendStepsUpdate(conv, [toolIdx], { status: 'CASCADE_RUN_STATUS_RUNNING' })
      }
      const respIdx = conv.steps.length
      conv.steps.push({
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'CORTEX_STEP_STATUS_DONE',
        plannerResponse: { response: replyText, messageId: 'm-' + respIdx }
      })
      sendStepsUpdate(conv, [respIdx], { status: 'CASCADE_RUN_STATUS_IDLE' })
    }
    if (delayMs > 0) setTimeout(finish, delayMs)
    else finish()
  }

  function triggerApprovalStep(convId, { command = 'rm -rf /tmp/x', kind = 'permission' } = {}) {
    const conv = conversations.get(convId)
    if (!conv) throw new Error('Missing conv ' + convId)
    const idx = conv.steps.length
    const requestedInteraction = kind === 'runCommand'
      ? { runCommand: {} }
      : {
          permission: {
            resource: { action: 'run_command', target: command },
            actionDescription: 'Run ' + command
          }
        }
    conv.steps.push({
      type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
      status: 'CORTEX_STEP_STATUS_WAITING',
      metadata: { toolCall: { id: 'perm-tool-' + idx }, toolSummary: 'Run ' + command },
      runCommand: { commandLine: command, proposedCommandLine: command },
      requestedInteraction
    })
    sendStepsUpdate(conv, [idx], { status: 'CASCADE_RUN_STATUS_RUNNING' })
    return idx
  }

  function resolveApprovalExternally(convId, stepIndex, approved = true) {
    const conv = conversations.get(convId)
    if (!conv || !conv.steps[stepIndex]) return
    const prev = conv.steps[stepIndex]
    conv.steps[stepIndex] = {
      ...prev,
      status: approved ? 'CORTEX_STEP_STATUS_DONE' : 'CORTEX_STEP_STATUS_CANCELED',
      requestedInteraction: undefined,
      runCommand: {
        ...prev.runCommand,
        combinedOutput: { full: approved ? 'approved-externally' : 'denied' },
        exitCode: approved ? 0 : 1
      }
    }
    sendStepsUpdate(conv, [stepIndex], { status: 'CASCADE_RUN_STATUS_RUNNING' })
    const waiter = conv.waiters.get(stepIndex)
    if (waiter) {
      conv.waiters.delete(stepIndex)
      waiter(approved)
    }
  }

  function cancelExternally(convId) {
    const conv = conversations.get(convId)
    if (!conv) return
    conv.cancelled = true
    sendStepsUpdate(conv, [], { status: 'CASCADE_RUN_STATUS_CANCELING' })
    setTimeout(() => {
      sendStepsUpdate(conv, [], { status: 'CASCADE_RUN_STATUS_IDLE' })
    }, 15)
  }

  function handlePrompt(conv, body) {
    const text = (body.items || []).map(i => i.text || '').join('')
    const userIdx = conv.steps.length
    conv.cancelled = false
    conv.steps.push({
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      status: 'CORTEX_STEP_STATUS_DONE',
      userInput: {
        items: body.items || [{ text }],
        userConfig: body.cascadeConfig,
        media: body.media,
        clientMessageId: body.clientMessageId
      }
    })
    sendStepsUpdate(conv, [userIdx], { status: 'CASCADE_RUN_STATUS_RUNNING' })

    if (body.items[0]?.item?.slashCommand?.info?.name === 'compact') {
      const idx = conv.steps.length
      conv.steps.push({
        type: 'CORTEX_STEP_TYPE_CHECKPOINT',
        status: 'CORTEX_STEP_STATUS_GENERATING'
      })
      sendStepsUpdate(conv, [idx], { status: 'CASCADE_RUN_STATUS_RUNNING' })
      if (opts.compact === 'hold') return
      conv.steps[idx].status = opts.compact === 'error'
        ? 'CORTEX_STEP_STATUS_ERROR'
        : 'CORTEX_STEP_STATUS_DONE'
      sendStepsUpdate(conv, [idx], { status: 'CASCADE_RUN_STATUS_IDLE' })
      return
    }
    if (text === 'hold' || body.deliveryStrategy === 'MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION') {
      return
    }
    if (text === 'ask?' || text === 'form?') {
      const idx = conv.steps.length
      const options = [{ id: 'r', text: 'Red' }, { id: 'b', text: 'Blue' }]
      const questions = opts.questions || [{ question: 'Pick a color', options }]
      const requestedInteraction = text === 'ask?' ? { askQuestion: { questions } } : {
        elicitation: {
          mode: 'form',
          message: 'Set count',
          requestedSchemaJson: JSON.stringify({
            type: 'object', properties: { count: { type: 'integer' } }, required: ['count']
          })
        }
      }
      conv.steps.push({
        type: 'CORTEX_STEP_TYPE_GENERIC',
        status: 'CORTEX_STEP_STATUS_WAITING',
        metadata: { toolCall: { id: 'form-' + idx, name: 'ask_question' } },
        requestedInteraction
      })
      sendStepsUpdate(conv, [idx], { status: 'CASCADE_RUN_STATUS_RUNNING' })
      return
    }
    if (text === 'approve?' || text === 'approve-cmd?') {
      const idx = triggerApprovalStep(conv.id, {
        command: 'echo hi',
        kind: text === 'approve-cmd?' ? 'runCommand' : 'permission'
      })
      conv.waiters.set(idx, approved => {
        const respIdx = conv.steps.length
        conv.steps.push({
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          status: 'CORTEX_STEP_STATUS_DONE',
          plannerResponse: {
            response: approved ? 'approved-done' : 'rejected-done',
            messageId: 'm-' + respIdx
          }
        })
        sendStepsUpdate(conv, [respIdx], { status: 'CASCADE_RUN_STATUS_IDLE' })
      })
      return
    }
    if (text === 'slow-background') {
      setTimeout(() => {
        const respIdx = conv.steps.length
        conv.steps.push({
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          status: 'CORTEX_STEP_STATUS_DONE',
          plannerResponse: { response: 'bg-done', messageId: 'm-' + respIdx }
        })
        sendStepsUpdate(conv, [respIdx], { status: 'CASCADE_RUN_STATUS_IDLE' })
      }, 300)
      return
    }

    // Stream thinking + incremental response + duplicate frame + usage.
    const respIdx = conv.steps.length
    setTimeout(() => {
      if (conv.cancelled) return
      conv.steps.push({
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'CORTEX_STEP_STATUS_GENERATING',
        plannerResponse: { thinking: 'plan...', response: 'Hel', messageId: 'm-' + respIdx }
      })
      sendStepsUpdate(conv, [respIdx], { status: 'CASCADE_RUN_STATUS_RUNNING' })
      // Duplicate identical frame to verify dedup!
      sendStepsUpdate(conv, [respIdx], { status: 'CASCADE_RUN_STATUS_RUNNING' })
    }, 10)
    setTimeout(() => {
      if (conv.cancelled) return
      conv.steps[respIdx] = {
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'CORTEX_STEP_STATUS_DONE',
        plannerResponse: {
          thinking: 'plan...done',
          response: 'Hello: ' + text,
          messageId: 'm-' + respIdx
        }
      }
      sendStepsUpdate(conv, [respIdx], {
        status: 'CASCADE_RUN_STATUS_RUNNING',
        contextWindowUsage: { estimatedTokensUsed: 1200, maxContextTokens: 100000 }
      })
      sendStepsUpdate(conv, [], { status: 'CASCADE_RUN_STATUS_IDLE' })
    }, 25)
  }

  function handleRequest(req, res) {
    const method = req.url.replace(/^\/exa\.language_server_pb\.LanguageServerService\//, '')
    const gotToken = req.headers['x-antigravity-csrf-token']
    if (gotToken !== token) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ code: 'unauthenticated', message: 'Invalid CSRF token' }))
    }

    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks)
      let body = {}
      try {
        if (method === 'StreamAgentStateUpdates' || method === 'JetboxSubscribeToSummaries') {
          const len = raw.readUInt32BE(1)
          body = JSON.parse(raw.subarray(5, 5 + len).toString('utf8'))
        } else if (raw.length) {
          body = JSON.parse(raw.toString('utf8'))
        }
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ code: 'invalid_argument', message: 'Bad JSON' }))
      }

      calls.push({ method, body, port })

      const json = (status, data) => {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(data))
      }

      switch (method) {
        case 'GetServerConfiguration':
          return json(200, { config: { standalone: true, subclientType: 'cli' } })
        case 'GetUserStatus':
          if (userStatusFail) {
            return json(401, { code: 'unauthenticated', message: 'Not logged in' })
          }
          return json(200, { userStatus: { pro: true } })
        case 'GetAvailableModels':
          return json(200, defaultModels())
        case 'GetPermissionSettings':
          return json(200, { globalPreset: permissionPreset })
        case 'StartMcpOAuthSignIn':
          if (!opts.mcpLogin) return json(400, { code: 'invalid_argument', message: 'private' })
          return json(200, opts.mcpLogin)
        case 'RefreshMcpServers':
          if (opts.failMcp) return json(500, { code: 'internal', message: 'private detail' })
          opts.refreshed = true
          return json(200, {})
        case 'GetMcpServerStates':
          if (opts.mcpStates) return json(200, { states: opts.mcpStates })
          if (opts.refreshed && opts.mcpLoading) {
            opts.mcpLoading = false
            return json(200, { isLoading: true })
          }
          return json(200, { states: [{
            spec: { serverName: 'demo', env: { TEST: 'private detail' } },
            status: opts.refreshed ? 'MCP_SERVER_STATUS_READY' : 'MCP_SERVER_STATUS_ERROR',
            error: 'private detail'
          }] })
        case 'GetSlashCommands': {
          if (opts.failCommands) return json(500, { code: 'internal', message: 'unavailable' })
          const commands = (opts.skills ?? ['triage']).map(name => ({
            info: {
              name, type: 'SLASH_COMMAND_TYPE_SKILL',
              definitionPath: '/skills/' + name + '/SKILL.md',
              modelFacingText: 'Read /skills/' + name + '/SKILL.md'
            },
            description: 'Use ' + name
          }))
          if (!opts.noCompact) commands.push({
            info: { name: 'compact', type: 'SLASH_COMMAND_TYPE_SYSTEM', icon: 'collapse_all' },
            description: 'Compact the conversation'
          })
          return json(200, { commands })
        }
        case 'RetrieveUserQuotaSummary': {
          const replyQuota = () => {
            if (quotaFail) return json(500, { code: 'internal', message: 'quota failed' })
            if (quotaEmpty) return json(200, { response: { groups: [] } })
            return json(200, defaultQuota())
          }
          if (quotaDelayMs > 0) return setTimeout(replyQuota, quotaDelayMs)
          return replyQuota()
        }
        case 'JetboxSubscribeToSummaries': {
          if (opts.failSummaries) {
            return json(500, { code: 'internal', message: 'summaries failed' })
          }
          res.writeHead(200, { 'Content-Type': 'application/connect+json' })
          summarySubscribers.add(res)
          res.on('close', () => summarySubscribers.delete(res))
          const all = [...conversations].map(([id, conv]) => [id, summary(conv)])
          const send = () => {
            if (res.destroyed) return
            const updates = Object.fromEntries(all.splice(0, 100))
            res.write(encodeConnectFrame({ updates }))
            if (all.length) setTimeout(send, 25)
          }
          send()
          return
        }
        case 'StartCascade': {
          const id = 'c' + (++seq)
          const uri = body.workspaceUris?.[0] || pathToFileURL(home).href
          const cwd = uri.replace(/^file:\/\//, '')
          makeConv(id, { cwd })
          return json(200, { cascadeId: id, workspaceUris: [uri] })
        }
        case 'GetConversationMetadata': {
          const conv = conversations.get(body.conversationId)
          if (!conv) return json(404, { code: 'not_found', message: 'Conversation not found' })
          return json(200, {
            numSteps: conv.steps.length,
            trajectoryId: conv.trajectoryId,
            metadata: { workspaces: conv.workspaces }
          })
        }
        case 'ListBackgroundTasks': {
          const tasks = [...conversations.values()].flatMap(conv =>
            conv.steps.flatMap((step, stepIndex) =>
              step.taskDetails && step.status === 'CORTEX_STEP_STATUS_RUNNING'
                ? [{ conversationId: conv.id, task: { taskId: step.taskDetails.id, stepIndex } }]
                : []))
          return json(200, { tasks })
        }
        case 'CancelCascadeSteps': {
          const conv = conversations.get(body.cascadeId)
          for (const index of body.stepIndices) {
            conv.steps[index].status = 'CORTEX_STEP_STATUS_CANCELED'
          }
          sendStepsUpdate(conv, body.stepIndices)
          return json(200, {})
        }
        case 'GetCascadeTrajectorySteps': {
          const conv = conversations.get(body.cascadeId)
          if (!conv) return json(404, { code: 'not_found', message: 'Conversation not found' })
          const offset = Number(body.stepOffset || 0)
          return json(200, { steps: conv.steps.slice(offset) })
        }
        case 'ForkConversation': {
          const src = conversations.get(body.sourceCascadeId)
          if (!src) return json(404, { code: 'not_found', message: 'Conversation not found' })
          const newId = 'c' + (++seq)
          const endIdx = Number.isInteger(body.forkAtStepIndex)
            ? body.forkAtStepIndex + 1
            : src.steps.length
          makeConv(newId, {
            cwd: src.workspaces[0].workspaceFolderAbsoluteUri.replace(/^file:\/\//, ''),
            title: src.title,
            steps: src.steps.slice(0, endIdx)
          })
          return json(200, { newCascadeId: newId, forkedAtStepIndex: Math.max(0, endIdx - 1) })
        }
        case 'UpdateConversationAnnotations': {
          const conv = conversations.get(body.cascadeId)
          if (!conv) return json(404, { code: 'not_found', message: 'Conversation not found' })
          if (body.annotations?.title) conv.title = body.annotations.title
          publishSummaries({ [conv.id]: summary(conv) })
          return json(200, {})
        }
        case 'DeleteCascadeTrajectory': {
          deleted.push(body.cascadeId)
          conversations.delete(body.cascadeId)
          return json(200, {})
        }
        case 'SendUserCascadeMessage': {
          const conv = conversations.get(body.cascadeId)
          if (!conv) return json(404, { code: 'not_found', message: 'Conversation not found' })
          if (!opts.holdInsertion) handlePrompt(conv, body)
          return json(200, {})
        }
        case 'CancelCascadeInvocation': {
          const conv = conversations.get(body.cascadeId)
          if (!conv) return json(404, { code: 'not_found', message: 'Conversation not found' })
          conv.cancelled = true
          sendStepsUpdate(conv, [], { status: 'CASCADE_RUN_STATUS_CANCELING' })
          setTimeout(() => {
            sendStepsUpdate(conv, [], { status: 'CASCADE_RUN_STATUS_IDLE' })
          }, 10)
          return json(200, {})
        }
        case 'HandleCascadeUserInteraction': {
          const conv = conversations.get(body.cascadeId)
          if (!conv) return json(404, { code: 'not_found', message: 'Conversation not found' })
          const idx = body.interaction?.stepIndex
          const step = conv.steps[idx]
          if (!step || step.status !== 'CORTEX_STEP_STATUS_WAITING') {
            return json(409, {
              code: 'failed_precondition',
              message: 'Interaction already resolved'
            })
          }
          const int = body.interaction
          if (int.askQuestion || int.elicitation) {
            conv.steps[idx] = {
              ...step, status: 'CORTEX_STEP_STATUS_DONE', requestedInteraction: undefined
            }
            conv.steps.push({
              type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
              status: 'CORTEX_STEP_STATUS_DONE',
              plannerResponse: { response: 'answer received' }
            })
            sendStepsUpdate(conv, [idx, conv.steps.length - 1], {
              status: 'CASCADE_RUN_STATUS_IDLE'
            })
            return json(200, {})
          }
          const approved = Boolean(int.permission?.allow ?? int.filePermission?.allow ??
            int.runCommand?.confirm ?? int.mcp?.confirm ?? int.approvalInteraction?.confirm)
          conv.steps[idx] = {
            ...step,
            status: approved ? 'CORTEX_STEP_STATUS_DONE' : 'CORTEX_STEP_STATUS_CANCELED',
            requestedInteraction: undefined,
            runCommand: {
              ...step.runCommand,
              combinedOutput: { full: approved ? 'ran-ok' : 'rejected' },
              exitCode: approved ? 0 : 1
            }
          }
          sendStepsUpdate(conv, [idx], { status: 'CASCADE_RUN_STATUS_RUNNING' })
          const waiter = conv.waiters.get(idx)
          if (waiter) {
            conv.waiters.delete(idx)
            waiter(approved)
          }
          return json(200, {})
        }
        case 'StreamAgentStateUpdates': {
          const conv = conversations.get(body.conversationId)
          if (!conv) return json(404, { code: 'not_found', message: 'Conversation not found' })
          if (conv.failStream) return json(500, { code: 'internal', message: 'Snapshot failed' })
          res.writeHead(200, { 'Content-Type': 'application/connect+json' })
          if (!subscribers.has(conv.id)) subscribers.set(conv.id, new Set())
          subscribers.get(conv.id).add(res)
          res.on('close', () => subscribers.get(conv.id)?.delete(res))

          let indices = conv.steps.map((_, i) => i)
          let steps = conv.steps
          if (streamTailOnlyOnReconnect && conv.steps.length > 1) {
            const last = conv.steps.length - 1
            indices = [last]
            steps = [conv.steps[last]]
          }
          const initial = {
            update: {
              conversationId: conv.id,
              trajectoryId: conv.trajectoryId,
              status: conv.status,
              fullyIdle: conv.status === 'CASCADE_RUN_STATUS_IDLE',
              mainTrajectoryUpdate: {
                stepsUpdate: { indices, steps, totalLength: conv.steps.length }
              },
              ...(conv.contextWindowUsage ? { contextWindowUsage: conv.contextWindowUsage } : {})
            }
          }
          if (conv.endError) {
            const end = encodeConnectFrame({ error: { code: 'internal' } })
            end[0] = 2
            return res.end(end)
          }
          if (opts.compressed) {
            const bytes = require('node:zlib').gzipSync(JSON.stringify(initial))
            const header = Buffer.alloc(5)
            header[0] = 1
            header.writeUInt32BE(bytes.length, 1)
            res.write(header.subarray(0, 3))
            setTimeout(() => res.write(Buffer.concat([header.subarray(3), bytes])), 10)
          } else {
            res.write(encodeConnectFrame(initial))
          }
          return
        }
        default:
          return json(501, { code: 'unimplemented', message: 'Unimplemented: ' + method })
      }
    })
  }

  async function start({ writeFile = true } = {}) {
    server = http.createServer(handleRequest)
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    port = server.address().port
    if (writeFile) writeDiscovery()
    return { port, token, pid }
  }

  async function stop({ removeFile = false } = {}) {
    for (const res of summarySubscribers) res.destroy()
    summarySubscribers.clear()
    for (const set of subscribers.values()) {
      for (const res of set) res.destroy()
      set.clear()
    }
    if (server) {
      await new Promise(resolve => server.close(resolve))
      server = null
    }
    if (removeFile) removeDiscovery()
  }

  async function restart({ newToken, newPid } = {}) {
    await stop({ removeFile: false })
    if (newToken) token = newToken
    if (newPid) pid = newPid
    return start({ writeFile: true })
  }

  return {
    start,
    stop,
    restart,
    writeDiscovery,
    removeDiscovery,
    makeConv,
    publishSummaries,
    set failSummaries(v) { opts.failSummaries = v },
    sendStepsUpdate,
    runExternalTurn,
    triggerApprovalStep,
    resolveApprovalExternally,
    cancelExternally,
    calls,
    conversations,
    deleted,
    get port() { return port },
    get token() { return token },
    get pid() { return pid },
    set quotaDelayMs(v) { quotaDelayMs = v },
    set quotaFail(v) { quotaFail = v },
    set quotaEmpty(v) { quotaEmpty = v },
    set userStatusFail(v) { userStatusFail = v },
    set streamTailOnlyOnReconnect(v) { streamTailOnlyOnReconnect = v }
  }
}

module.exports = { createFakeSharedServer }
