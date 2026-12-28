const assert = require('node:assert/strict')
const { test } = require('node:test')
const { fixture, promptParams } = require('./harness/client.cjs')

const done = 'CORTEX_STEP_STATUS_DONE'
const running = 'CORTEX_STEP_STATUS_RUNNING'
const generating = 'CORTEX_STEP_STATUS_GENERATING'
const waiting = 'CORTEX_STEP_STATUS_WAITING'

function genericStep(id, name, args, extra = {}) {
  return {
    type: 'CORTEX_STEP_TYPE_GENERIC',
    status: done,
    metadata: {
      toolCall: {
        id,
        name,
        ...(args !== undefined
          ? { argumentsJson: typeof args === 'string' ? args : JSON.stringify(args) }
          : {})
      },
      ...(extra.metadata || {})
    },
    ...(extra.generic ? { generic: extra.generic } : {}),
    ...(extra.error ? { error: extra.error } : {}),
    ...(extra.requestedInteraction ? { requestedInteraction: extra.requestedInteraction } : {}),
    ...(extra.status ? { status: extra.status } : {}),
    ...(extra.type ? { type: extra.type } : {})
  }
}

test('maps generic tool calls to ACP kind, argument titles, locations, and summaries', async t => {
  const { client, server } = await fixture(t)
  const a = client()
  await a.handshake()

  const steps = [
    genericStep('t-read', 'read_file', {
      Path: '/repo/src/tools.ts', StartLine: 10, EndLine: 40
    }),
    genericStep('t-edit', 'edit_file', {
      Path: '/repo/src/tools.ts',
      Edits: [{ Target: 'a', Replacement: 'b' }, { Target: 'c', Replacement: 'd' }]
    }),
    genericStep('t-write', 'write_file', {
      Path: '/repo/notes.md',
      Content: 'secret body should not spam summary',
      ArtifactMetadata: { Summary: 'Created design notes' }
    }),
    genericStep('t-append', 'write_file', { Path: '/repo/log.txt', Append: true }),
    genericStep('t-del', 'delete_file', { Path: '/repo/old.ts' }),
    genericStep('t-move', 'move_file', { Source: '/repo/a.ts', Destination: '/repo/b.ts' }),
    genericStep('t-list', 'list_dir', { DirectoryPath: '/repo/packages' }),
    genericStep('t-grep', 'grep_search', {
      Query: 'extractToolInfo', SearchPath: '/repo/packages'
    }),
    genericStep('t-find', 'find_by_name', { Pattern: '*.ts', SearchDirectory: '/repo/packages' }),
    genericStep('t-mkt', 'search_marketplace', { queries: ['github', 'pr'] }),
    genericStep('t-cmd', 'run_command', {
      CommandLine: 'echo line1\necho line2',
      toolSummary: 'Print two lines'
    }),
    genericStep('t-steps', 'update_steps', {
      steps: [
        { status: 'done', title: 'Inspect payloads' },
        { status: 'in_progress', title: 'Fix generic mapping' },
        { status: 'pending', title: 'Run tests' }
      ]
    }),
    genericStep('t-web', 'search_web', { query: 'ACP ToolKind' }),
    genericStep('t-url', 'read_url_content', { Url: 'https://example.org/spec' }),
    genericStep('t-sub', 'invoke_subagent', {
      Role: 'Codebase Researcher', TypeName: 'research', Prompt: 'Inspect adapters'
    }),
    genericStep('t-task-fallback', 'manage_task', {
      Action: 'kill', TaskId: 'conv-123/task-40'
    }),
    genericStep('t-task-render', 'manage_task', { Action: 'status', TaskId: 'conv-123/task-40' }, {
      generic: {
        args: { Action: 'status', TaskId: 'conv-123/task-40' },
        result: {
          result: 'raw text',
          stepRenderInfo: {
            titlePrefix: 'Checked task',
            icon: 'task_alt',
            titleParts: [{ text: 'Run agy test suite' }],
            contentBlocks: [{ markdown: '**Status**: RUNNING' }]
          }
        }
      }
    }),
    genericStep('t-sched', 'schedule', { DurationSeconds: 15, Prompt: 'Check build' }, {
      generic: {
        result: {
          stepRenderInfo: {
            titlePrefix: 'Timed',
            icon: 'timer',
            titleParts: [{ text: '15s' }],
            contentBlocks: [{ markdown: 'Timer armed for 15s' }]
          }
        }
      }
    }),
    genericStep('t-unmapped', 'read_file', { Path: 'file:///repo/README.md' }, {
      type: 'CORTEX_STEP_TYPE_FUTURE_GENERIC'
    }),
    {
      type: 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT',
      status: done,
      metadata: { toolCall: { id: 't-sub-native', name: 'invoke_subagent' } },
      invokeSubagent: {
        subagents: [{ typeName: 'research', role: 'Protocol Auditor', initialPrompt: 'Audit v2' }]
      }
    },
    {
      type: 'CORTEX_STEP_TYPE_GENERATE_IMAGE',
      status: done,
      metadata: { toolCall: { id: 't-img', name: 'generate_image' } },
      generateImage: {
        imageName: 'arch-diagram',
        prompt: 'Draw architecture',
        generatedMedia: { uri: 'file:///tmp/arch.png' }
      }
    }
  ]

  server.makeConv('generic-tools', { steps })
  a.request(10, '_session/read', { sessionId: 'generic-tools' })
  const { msg } = await a.readUntil(m => m.id === 10)
  const byId = Object.fromEntries(msg.result.updates.map(u => [u.toolCallId, u]))

  assert.equal(byId['t-read'].kind, 'read')
  assert.equal(byId['t-read'].title, 'Read /repo/src/tools.ts')
  assert.deepEqual(byId['t-read'].locations, [{ path: '/repo/src/tools.ts', line: 10 }])
  assert.equal(byId['t-read'].content[0].content.text, 'Lines 10-40')

  assert.equal(byId['t-edit'].kind, 'edit')
  assert.equal(byId['t-edit'].title, 'Edit /repo/src/tools.ts')
  assert.deepEqual(byId['t-edit'].locations, [{ path: '/repo/src/tools.ts' }])
  assert.equal(byId['t-edit'].content[0].content.text, '2 edits')

  assert.equal(byId['t-write'].kind, 'edit')
  assert.equal(byId['t-write'].title, 'Write /repo/notes.md')
  assert.deepEqual(byId['t-write'].locations, [{ path: '/repo/notes.md' }])
  assert.equal(byId['t-write'].content[0].content.text, 'Created design notes')

  assert.equal(byId['t-append'].kind, 'edit')
  assert.equal(byId['t-append'].title, 'Append /repo/log.txt')

  assert.equal(byId['t-del'].kind, 'delete')
  assert.equal(byId['t-del'].title, 'Delete /repo/old.ts')
  assert.deepEqual(byId['t-del'].locations, [{ path: '/repo/old.ts' }])

  assert.equal(byId['t-move'].kind, 'move')
  assert.equal(byId['t-move'].title, 'Move /repo/a.ts -> /repo/b.ts')
  assert.deepEqual(byId['t-move'].locations, [{ path: '/repo/b.ts' }, { path: '/repo/a.ts' }])

  assert.equal(byId['t-list'].kind, 'read')
  assert.equal(byId['t-list'].title, 'List /repo/packages')
  assert.deepEqual(byId['t-list'].locations, [{ path: '/repo/packages' }])

  assert.equal(byId['t-grep'].kind, 'search')
  assert.equal(byId['t-grep'].title, 'Grep "extractToolInfo" in /repo/packages')
  assert.deepEqual(byId['t-grep'].locations, [{ path: '/repo/packages' }])

  assert.equal(byId['t-find'].kind, 'search')
  assert.equal(byId['t-find'].title, 'Find "*.ts" in /repo/packages')
  assert.deepEqual(byId['t-find'].locations, [{ path: '/repo/packages' }])

  assert.equal(byId['t-mkt'].kind, 'search')
  assert.equal(byId['t-mkt'].title, 'Search marketplace: github, pr')

  assert.equal(byId['t-cmd'].kind, 'execute')
  assert.equal(byId['t-cmd'].title, 'Run echo line1\necho line2')
  assert.equal(byId['t-cmd'].content[0].content.text, 'Print two lines')

  assert.equal(byId['t-steps'].kind, 'think')
  assert.equal(byId['t-steps'].title, 'Update steps (1/3): Fix generic mapping')
  assert.equal(
    byId['t-steps'].content[0].content.text,
    '- [x] Inspect payloads\n- [>] Fix generic mapping\n- [ ] Run tests'
  )
  assert.deepEqual(
    msg.result.updates.filter(u => u.sessionUpdate === 'plan'),
    [{
      sessionUpdate: 'plan',
      entries: [
        { content: 'Inspect payloads', priority: 'medium', status: 'completed' },
        { content: 'Fix generic mapping', priority: 'medium', status: 'in_progress' },
        { content: 'Run tests', priority: 'medium', status: 'pending' }
      ]
    }]
  )

  assert.equal(byId['t-web'].kind, 'fetch')
  assert.equal(byId['t-web'].title, 'Search web: ACP ToolKind')

  assert.equal(byId['t-url'].kind, 'fetch')
  assert.equal(byId['t-url'].title, 'Fetch https://example.org/spec')

  assert.equal(byId['t-sub'].kind, 'think')
  assert.equal(byId['t-sub'].title, 'Subagent: Codebase Researcher')
  assert.equal(byId['t-sub'].content[0].content.text, 'Inspect adapters')

  assert.equal(byId['t-task-fallback'].kind, 'execute')
  assert.equal(byId['t-task-fallback'].title, 'Stop task task-40')

  assert.equal(byId['t-task-render'].kind, 'execute')
  assert.equal(byId['t-task-render'].title, 'Checked task Run agy test suite')
  assert.equal(byId['t-task-render'].content[0].content.text, '**Status**: RUNNING')

  assert.equal(byId['t-sched'].kind, 'other')
  assert.equal(byId['t-sched'].title, 'Timed 15s')
  assert.equal(byId['t-sched'].content[0].content.text, 'Timer armed for 15s')

  assert.equal(byId['t-unmapped'].kind, 'read')
  assert.equal(byId['t-unmapped'].title, 'Read /repo/README.md')
  assert.deepEqual(byId['t-unmapped'].locations, [{ path: '/repo/README.md' }])

  assert.equal(byId['t-sub-native'].kind, 'think')
  assert.equal(byId['t-sub-native'].title, 'Subagent: Protocol Auditor')
  assert.deepEqual(byId['t-sub-native'].rawInput, {
    subagent: 'Protocol Auditor', prompt: 'Audit v2'
  })

  assert.equal(byId['t-img'].kind, 'other')
  assert.equal(byId['t-img'].title, 'Generate image: arch-diagram')
  assert.deepEqual(byId['t-img'].locations, [{ path: '/tmp/arch.png' }])
})

test('live updates propagate upgraded kind and locations across generic-to-typed transitions',
  async t => {
    const { client, server, until } = await fixture(t)
    const a = client()
    const { sessionId } = await a.open()
    const conv = server.conversations.get(sessionId)

    a.request(10, 'session/prompt', promptParams(sessionId, 'hold'))
    await until(() => conv.steps.length === 1)

    // 1) Step starts generating without tool name, then gets generic read_file args, then viewFile.
    conv.steps.push({
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: generating,
      metadata: { toolCall: { id: 'live-read' } }
    })
    server.sendStepsUpdate(conv, [1])

    conv.steps[1] = genericStep('live-read', 'read_file', {
      Path: '/repo/a.ts', StartLine: 5
    }, { status: running })
    server.sendStepsUpdate(conv, [1])

    conv.steps[1] = {
      type: 'CORTEX_STEP_TYPE_VIEW_FILE',
      status: done,
      metadata: { toolCall: { id: 'live-read', name: 'read_file' } },
      viewFile: { absolutePathUri: 'file:///repo/a.ts', startLine: 5, content: 'line 5' }
    }
    server.sendStepsUpdate(conv, [1])

    // 2) Step starts as generic running command (real Shared Server 1.6.2 shape), then RUN_COMMAND.
    conv.steps.push(genericStep('live-cmd', 'run_command', {
      CommandLine: 'pnpm test', toolSummary: 'Run tests'
    }, {
      status: running,
      generic: {
        args: { CommandLine: 'pnpm test', toolSummary: 'Run tests' },
        result: {
          stepRenderInfo: {
            titlePrefix: 'Running',
            icon: 'terminal',
            titleParts: [{ text: 'run tests' }],
            contentBlocks: [{ terminal: { command: 'pnpm test', cwd: '/repo' } }]
          }
        }
      }
    }))
    server.sendStepsUpdate(conv, [2])

    conv.steps[2] = {
      type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
      status: done,
      metadata: { toolCall: { id: 'live-cmd', name: 'run_command' } },
      runCommand: { commandLine: 'pnpm test', combinedOutput: { full: 'all pass' }, exitCode: 0 }
    }
    server.sendStepsUpdate(conv, [2], { status: 'CASCADE_RUN_STATUS_IDLE' })

    const { seen } = await a.readUntil(m => m.id === 10)
    const updates = seen.map(m => m.params?.update).filter(Boolean)
    const reads = updates.filter(u => u.toolCallId === 'live-read')
    assert.deepEqual(reads.map(u => [u.sessionUpdate, u.kind, u.title, u.status]), [
      ['tool_call', 'other', 'Tool', 'pending'],
      ['tool_call_update', 'read', 'Read /repo/a.ts', 'in_progress'],
      ['tool_call_update', 'read', 'Read /repo/a.ts', 'completed']
    ])
    assert.deepEqual(reads[1].locations, [{ path: '/repo/a.ts', line: 5 }])
    assert.equal(reads[2].content[0].content.text, 'line 5')

    const cmds = updates.filter(u => u.toolCallId === 'live-cmd')
    assert.deepEqual(cmds.map(u => [u.sessionUpdate, u.kind, u.title, u.status]), [
      ['tool_call', 'execute', 'Run pnpm test', 'in_progress'],
      ['tool_call_update', 'execute', 'Run pnpm test', 'completed']
    ])
    assert.equal(cmds[0].content[0].content.text, 'Run tests')
    assert.equal(cmds[1].content[0].content.text, 'all pass')
  })

test('handles malformed arguments, toolSummary precedence, errors, and generic permissions',
  async t => {
    const { client, server, until } = await fixture(t)
    const a = client()
    const { sessionId } = await a.open()
    const conv = server.conversations.get(sessionId)

    a.request(10, 'session/prompt', promptParams(sessionId, 'hold'))
    await until(() => conv.steps.length === 1)

    conv.steps.push(
      genericStep('bad-json', 'read_file', '{"Path":', { status: running }),
      genericStep('fallback-args', 'read_file', '{"broken', {
        generic: { args: { Path: '/repo/fallback.ts', StartLine: '12' } }
      }),
      genericStep('with-summary', 'edit_file', { Path: '/repo/a.ts' }, {
        metadata: { toolSummary: 'Custom edit summary' }
      }),
      genericStep('failed-generic', 'run_command', { CommandLine: 'false' }, {
        status: 'CORTEX_STEP_STATUS_ERROR',
        error: { userErrorMessage: 'Command failed' }
      }),
      genericStep('wait-edit', 'edit_file', { Path: '/repo/secret.ts' }, {
        status: waiting,
        requestedInteraction: {
          filePermission: { absolutePathUri: 'file:///repo/secret.ts' }
        }
      })
    )
    server.sendStepsUpdate(conv, [1, 2, 3, 4, 5])

    const { msg: perm, seen } = await a.readUntil(m => m.method === 'session/request_permission')
    assert.equal(perm.params.toolCall.toolCallId, 'wait-edit')
    assert.equal(perm.params.toolCall.kind, 'edit')
    assert.equal(perm.params.toolCall.title, 'Access /repo/secret.ts')
    assert.deepEqual(perm.params.toolCall.locations, [{ path: '/repo/secret.ts' }])

    const byId = Object.fromEntries(
      seen.map(m => m.params?.update).filter(u => u?.toolCallId).map(u => [u.toolCallId, u])
    )
    assert.equal(byId['bad-json'].kind, 'read')
    assert.equal(byId['bad-json'].title, 'Read file')
    assert.equal(byId['bad-json'].locations, undefined)

    assert.equal(byId['fallback-args'].kind, 'read')
    assert.equal(byId['fallback-args'].title, 'Read /repo/fallback.ts')
    assert.deepEqual(byId['fallback-args'].locations, [{ path: '/repo/fallback.ts', line: 12 }])

    assert.equal(byId['with-summary'].kind, 'edit')
    assert.equal(byId['with-summary'].title, 'Custom edit summary')
    assert.deepEqual(byId['with-summary'].locations, [{ path: '/repo/a.ts' }])

    assert.equal(byId['failed-generic'].kind, 'execute')
    assert.equal(byId['failed-generic'].status, 'failed')
    assert.equal(byId['failed-generic'].content[0].content.text, 'Command failed')

    server.sendStepsUpdate(conv, [], { status: 'CASCADE_RUN_STATUS_IDLE' })
    await a.readUntil(m => m.id === 10)
  })

test('preserves multiline command approval titles, validates line numbers, and guards locations',
  async t => {
    const { client, server, home, until } = await fixture(t)
    const a = client()
    const { sessionId } = await a.open()
    const conv = server.conversations.get(sessionId)

    // 1) _session/read without workspace: invalid line types never crash, empty {} falls back to
    //    generic.args, relative/URI paths omit locations, and indentation/whitespace is preserved.
    server.makeConv('edge-cases', {
      steps: [
        genericStep('bool-line', 'read_file', { Path: '/repo/a.ts', StartLine: true }),
        genericStep('obj-line', 'read_file', {
          Path: '/repo/a.ts', StartLine: { toString: null }, EndLine: 1.5
        }),
        genericStep('empty-args-json', 'read_file', '{}', {
          generic: { args: { Path: '/repo/from-generic.ts', StartLine: ' 12 ' } }
        }),
        genericStep('rel-read', 'read_file', { Path: 'src/index.ts' }),
        genericStep('uri-move', 'move_file', {
          Source: 'https://example.org/a', Destination: 'rel/b.ts'
        }),
        {
          type: 'CORTEX_STEP_TYPE_GENERATE_IMAGE',
          status: done,
          metadata: { toolCall: { id: 'rel-img', name: 'generate_image' } },
          generateImage: {
            imageName: 'diagram',
            generatedMedia: { uri: 'relative/out.png' }
          }
        },
        genericStep('indent-read', 'read_file', {
          Path: '/repo/app.py', StartLine: 1, EndLine: 2
        }, {
          generic: { result: { result: '    def foo():\n        return 1\n' } }
        }),
        genericStep('ws-read', 'read_file', { Path: '/repo/blank.txt', StartLine: 1, EndLine: 2 }, {
          generic: { result: { result: '   \n' } }
        })
      ]
    })
    a.request(20, '_session/read', { sessionId: 'edge-cases' })
    const read = (await a.readUntil(m => m.id === 20)).msg
    assert.ok(read.result, read.error?.message)
    const byId = Object.fromEntries(read.result.updates.map(u => [u.toolCallId, u]))

    assert.deepEqual(byId['bool-line'].locations, [{ path: '/repo/a.ts' }])
    assert.equal(byId['bool-line'].content, undefined)
    assert.deepEqual(byId['obj-line'].locations, [{ path: '/repo/a.ts' }])
    assert.equal(byId['obj-line'].content, undefined)

    assert.equal(byId['empty-args-json'].title, 'Read /repo/from-generic.ts')
    assert.deepEqual(byId['empty-args-json'].locations, [
      { path: '/repo/from-generic.ts', line: 12 }
    ])
    assert.deepEqual(byId['empty-args-json'].rawInput, {
      Path: '/repo/from-generic.ts', StartLine: ' 12 '
    })

    assert.equal(byId['rel-read'].title, 'Read src/index.ts')
    assert.equal(byId['rel-read'].locations, undefined)
    assert.equal(byId['uri-move'].locations, undefined)
    assert.equal(byId['rel-img'].locations, undefined)

    assert.equal(byId['indent-read'].content[0].content.text, '    def foo():\n        return 1\n')
    assert.equal(byId['ws-read'].content[0].content.text, '   \n')

    // 2) Live session with workspace resolves relative paths and preserves multiline command
    //    boundaries in permission requests.
    a.request(21, 'session/prompt', promptParams(sessionId, 'hold'))
    await until(() => conv.steps.length === 1)
    conv.steps.push(
      genericStep('live-rel', 'read_file', { Path: 'src/index.ts', StartLine: 3 }),
      genericStep('live-uri', 'read_file', { Path: 'https://example.org/doc.txt' }),
      {
        type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
        status: waiting,
        metadata: { toolCall: { id: 'multi-cmd', name: 'run_command' } },
        runCommand: { commandLine: 'echo ok\npwd', proposedCommandLine: 'echo ok\npwd' },
        requestedInteraction: { runCommand: {} }
      }
    )
    server.sendStepsUpdate(conv, [1, 2, 3])
    const { msg: perm, seen } = await a.readUntil(m => m.method === 'session/request_permission')
    assert.equal(perm.params.toolCall.toolCallId, 'multi-cmd')
    assert.equal(perm.params.toolCall.title, 'Run echo ok\npwd')

    const liveById = Object.fromEntries(
      seen.map(m => m.params?.update).filter(u => u?.toolCallId).map(u => [u.toolCallId, u])
    )
    assert.deepEqual(liveById['live-rel'].locations, [{ path: home + '/src/index.ts', line: 3 }])
    assert.equal(liveById['live-uri'].locations, undefined)

    server.sendStepsUpdate(conv, [], { status: 'CASCADE_RUN_STATUS_IDLE' })
    await a.readUntil(m => m.id === 21)
  })

test('emits ACP plan updates for completed update_steps across live, v2, load, and resume',
  async t => {
    const { client, server, until } = await fixture(t)
    const a = client()
    const { sessionId } = await a.open()
    const conv = server.conversations.get(sessionId)

    a.request(30, 'session/prompt', promptParams(sessionId, 'hold'))
    await until(() => conv.steps.length === 1)

    // Generating / running / failed / malformed / empty steps must not emit plan updates.
    conv.steps.push(
      genericStep('plan-1', 'update_steps', {
        steps: [
          { status: 'done', title: 'Inspect' },
          { status: 'in_progress', title: 'Implement' }
        ]
      }, { status: running }),
      genericStep('plan-err', 'update_steps', {
        steps: [{ status: 'pending', title: 'Ignored failure' }]
      }, { status: 'CORTEX_STEP_STATUS_ERROR' }),
      genericStep('plan-bad', 'update_steps', '{"steps":'),
      genericStep('plan-empty', 'update_steps', { steps: [] })
    )
    server.sendStepsUpdate(conv, [1, 2, 3, 4])

    // Completing plan-1 emits plan once; resending the same completed step does not duplicate it.
    conv.steps[1] = genericStep('plan-1', 'update_steps', {
      steps: [
        { status: 'done', title: 'Inspect' },
        { status: 'in_progress', title: 'Implement' },
        { status: 'pending', title: 'Verify' }
      ]
    })
    server.sendStepsUpdate(conv, [1])
    server.sendStepsUpdate(conv, [1])

    // A later update_steps step updates the plan and maps failed/skipped statuses cleanly.
    conv.steps.push(genericStep('plan-2', 'update_steps', '{}', {
      generic: {
        args: {
          steps: [
            { status: 'done', title: 'Inspect' },
            { status: 'skipped', title: 'Optional check' },
            { status: 'failed', title: 'Verify' }
          ]
        }
      }
    }))
    server.sendStepsUpdate(conv, [5], { status: 'CASCADE_RUN_STATUS_IDLE' })

    const { seen } = await a.readUntil(m => m.id === 30)
    const plans = seen.map(m => m.params?.update).filter(u => u?.sessionUpdate === 'plan')
    assert.deepEqual(plans, [
      {
        sessionUpdate: 'plan',
        entries: [
          { content: 'Inspect', priority: 'medium', status: 'completed' },
          { content: 'Implement', priority: 'medium', status: 'in_progress' },
          { content: 'Verify', priority: 'medium', status: 'pending' }
        ]
      },
      {
        sessionUpdate: 'plan',
        entries: [
          { content: 'Inspect', priority: 'medium', status: 'completed' },
          { content: 'Optional check (skipped)', priority: 'medium', status: 'completed' },
          { content: 'Verify', priority: 'medium', status: 'failed' }
        ]
      }
    ])

    // v2 resume without replay suppresses historical plans, while new completed update_steps emits.
    const b = client()
    b.request(39, 'initialize', { protocolVersion: 2, info: { name: 'test' }, capabilities: {} })
    assert.equal((await b.readUntil(m => m.id === 39)).msg.result.protocolVersion, 2)
    b.request(40, 'session/resume', { sessionId })
    const resumed = await b.readUntil(m => m.id === 40)
    const resumedPlans = resumed.seen
      .map(m => m.params?.update)
      .filter(u => u?.sessionUpdate === 'plan')
    assert.deepEqual(resumedPlans, [])

    conv.steps.push(genericStep('plan-3', 'update_steps', {
      steps: [{ status: 'done', title: 'All set' }]
    }))
    server.sendStepsUpdate(conv, [6])
    const livePlan = (await b.readUntil(m => m.params?.update?.sessionUpdate === 'plan')).msg
    assert.deepEqual(livePlan.params.update, {
      sessionUpdate: 'plan',
      entries: [{ content: 'All set', priority: 'medium', status: 'completed' }]
    })

    // v1 session/load replays completed plans in order.
    const c = client()
    await c.handshake()
    c.request(50, 'session/load', { sessionId, cwd: conv.cwd, mcpServers: [] })
    const loaded = await c.readUntil(m => m.id === 50)
    const loadedPlans = loaded.seen
      .map(m => m.params?.update)
      .filter(u => u?.sessionUpdate === 'plan')
    assert.equal(loadedPlans.length, 3)
    assert.deepEqual(loadedPlans[2].entries, [
      { content: 'All set', priority: 'medium', status: 'completed' }
    ])
  })

test('MCP proxy and native steps share arguments and retain the final result', async t => {
  const { client, server, until } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  const conv = server.conversations.get(sessionId)
  a.request(10, 'session/prompt', promptParams(sessionId, 'hold'))
  await until(() => conv.steps.length === 1)
  const args = { path: 'a', arguments: { value: 1 } }
  const proxy = { ServerName: 'demo', ToolName: 'lookup', Arguments: args }
  conv.steps.push(genericStep('call', 'call_mcp_tool', proxy, { status: running }))
  server.sendStepsUpdate(conv, [1])
  conv.steps[1] = {
    type: 'CORTEX_STEP_TYPE_MCP_TOOL', status: done,
    metadata: { toolCall: { id: 'call', name: 'call_mcp_tool' } },
    mcpTool: { serverName: 'demo',
      toolCall: { name: 'lookup', argumentsJson: JSON.stringify(args) },
      resultString: 'found', progressMessage: 'searching' }
  }
  server.sendStepsUpdate(conv, [1], { status: 'CASCADE_RUN_STATUS_IDLE' })
  const { seen } = await a.readUntil(m => m.id === 10)
  const calls = seen.map(m => m.params?.update).filter(u => u?.toolCallId === 'call')
  assert.deepEqual(calls.map(u => u.sessionUpdate), ['tool_call', 'tool_call_update'])
  for (const call of calls) {
    assert.equal(call.kind, 'other')
    assert.equal(call.title, 'demo: lookup')
    assert.deepEqual(call.rawInput, args)
    assert.deepEqual(call._meta, { is_mcp_tool_call: true })
  }
  assert.equal(calls[1].rawOutput, 'found')
  assert.deepEqual(calls[1].content, [
    { type: 'content', content: { type: 'text', text: 'found' } }
  ])
})

for (const version of [1, 2]) {
  test('agy v' + version + ' replays MCP proxy results and native errors', async t => {
    const { client, server, home } = await fixture(t)
    const sessionId = 'mcp-history'
    const result = { result: 'found', stepRenderInfo: { icon: 'edit' } }
    server.makeConv(sessionId, { steps: [
      genericStep('proxy', 'call_mcp_tool', '{', {
        generic: { args: { toolName: 'lookup', arguments: '{"q":"one"}' }, result }
      }),
      {
        type: 'CORTEX_STEP_TYPE_MCP_TOOL', status: 'CORTEX_STEP_STATUS_ERROR',
        metadata: { toolCall: { id: 'bad' } }, error: { userErrorMessage: 'denied' },
        mcpTool: { serverName: 'demo', toolCall: { name: 'read', argumentsJson: '[]' } }
      },
      genericStep('read', 'read_file', { Path: '/demo' }),
      genericStep('active', 'run_command', { CommandLine: 'pwd' }, { status: running })
    ] })
    const a = client()
    if (version === 1) await a.handshake()
    else {
      a.request(1, 'initialize', { protocolVersion: 2, info: { name: 'test' }, capabilities: {} })
      await a.readUntil(m => m.id === 1)
    }
    a.request(10, version === 1 ? 'session/load' : 'session/resume',
      { sessionId, cwd: home, replayFrom: { type: 'start' } })
    const { seen } = await a.readUntil(m => m.id === 10)
    const tools = seen.map(m => m.params?.update).filter(u => u?.toolCallId)
    assert.deepEqual(tools.map(u => u.toolCallId), version === 1
      ? ['proxy', 'proxy', 'bad', 'bad', 'read', 'read', 'active']
      : ['proxy', 'bad', 'read', 'active'])
    const [proxy, bad] = tools.filter(u => u.sessionUpdate === 'tool_call_update')
    assert.equal(proxy.title, 'lookup')
    assert.equal(proxy.kind, 'other')
    assert.deepEqual(proxy.rawInput, { q: 'one' })
    assert.deepEqual(proxy.rawOutput, result)
    assert.equal(proxy.content[0].content.text, 'found')
    assert.equal(bad.title, 'demo: read')
    assert.equal(bad.status, 'failed')
    assert.deepEqual(bad.rawInput, {})
    assert.equal(bad.content[0].content.text, 'denied')
    assert.equal(bad._meta.is_mcp_tool_call, true)
  })
}

test('a completed MCP step received without a start still delivers its body once', async t => {
  const { client, server, until } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  const conv = server.conversations.get(sessionId)
  a.request(10, 'session/prompt', promptParams(sessionId, 'hold'))
  await until(() => conv.steps.length === 1)
  const result = { resultStruct: { structuredContent: { total: 2 } } }
  conv.steps.push({
    type: 'CORTEX_STEP_TYPE_GENERIC', status: done,
    generic: { toolCallStep: { id: 'direct', mcpServerToolCall: {
      name: 'count', serverName: 'demo',
      arguments: { fields: [{ name: 'active', value: { boolValue: false } }] }
    } }, result }
  })
  server.sendStepsUpdate(conv, [1])
  server.sendStepsUpdate(conv, [1], { status: 'CASCADE_RUN_STATUS_IDLE' })
  const { seen } = await a.readUntil(m => m.id === 10)
  const tools = seen.map(m => m.params?.update).filter(u => u?.toolCallId === 'direct')
  assert.deepEqual(tools.map(u => u.sessionUpdate), ['tool_call', 'tool_call_update'])
  assert.equal(tools[0].title, 'demo: count')
  assert.deepEqual(tools[1].rawInput, { active: false })
  assert.deepEqual(tools[1].rawOutput, result)
  assert.deepEqual(JSON.parse(tools[1].content[0].content.text), { total: 2 })
})

test('generic MCP function envelopes decode nested GenAI values in read-only history', async t => {
  const { client, server } = await fixture(t)
  const a = client()
  await a.handshake()
  const fields = [
    { name: 'ServerName', value: { stringValue: 'demo' } },
    { name: 'ToolName', value: { stringValue: 'list' } },
    { name: 'Arguments', value: { structValue: { fields: [
      { name: 'ids', value: { listValue: { values: [{ numberValue: 0 }] } } }
    ] } } }
  ]
  const result = { toolResultStep: {
    callId: 'list', mcpServerToolResult: { result: { stringValue: 'saved' } }
  } }
  server.makeConv('saved', { steps: [{
    type: 'CORTEX_STEP_TYPE_GENERIC', status: done,
    generic: { toolCallStep: { functionCall: { name: 'call_mcp_tool', arguments: { fields } } },
      result }
  }] })
  a.request(10, '_session/read', { sessionId: 'saved' })
  const { msg } = await a.readUntil(m => m.id === 10)
  assert.equal(msg.result.updates.length, 1)
  const [tool] = msg.result.updates
  assert.equal(tool.title, 'demo: list')
  assert.deepEqual(tool.rawInput, { ids: [0] })
  assert.deepEqual(tool.rawOutput, result)
  assert.equal(tool.content[0].content.text, 'saved')
})
