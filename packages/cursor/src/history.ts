import { fromBinary, toJson } from '@bufbuild/protobuf'
import { StructSchema, ValueSchema } from '@bufbuild/protobuf/wkt'
import { BinaryReader } from '@bufbuild/protobuf/wire'
import { chunk, tool, userUpdates } from './content'
import type { Host, Wire } from './host'

// Session blobs contain binary ConversationTurnStructure, UserMessage and ConversationStep
// messages even on the JSON transport. Read only the fields needed for display.
function fields(bytes?: Buffer) {
  const values = new Map<number, Buffer[]>()
  const integers = new Map<number, number>()
  const reader = new BinaryReader(bytes ?? Buffer.alloc(0))
  while (reader.pos < reader.len) {
    const [id, wire] = reader.tag()
    if (wire === 0) {
      integers.set(id, reader.int32())
      continue
    }
    if (wire !== 2) {
      reader.skip(wire, id)
      continue
    }
    if (!values.has(id)) values.set(id, [])
    values.get(id)!.push(Buffer.from(reader.bytes()))
  }
  return {
    integer: (id: number) => integers.get(id),
    all: (id: number) => values.get(id) ?? [],
    first: (id: number) => values.get(id)?.[0],
    text: (id: number) => values.get(id)?.[0]?.toString(),
    ref: (id: number) => values.get(id)?.[0]?.toString('base64')
  }
}

type Fields = ReturnType<typeof fields>

const tools = new Map([
  [1, 'shell'], [3, 'delete'], [4, 'glob'], [5, 'grep'], [8, 'read'], [9, 'updateTodos'],
  [10, 'readTodos'], [12, 'edit'], [13, 'ls'], [14, 'readLints'], [15, 'mcp'], [16, 'semSearch'],
  [17, 'createPlan'], [18, 'webSearch'], [19, 'task'], [23, 'askQuestion'], [24, 'fetch'],
  [37, 'webFetch'], [1000, 'execute']
])

function grepLines(output: Fields) {
  const results = output.all(4).map(entry => fields(entry).first(2))
  if (output.first(5)) results.push(output.first(5))
  return results.flatMap(bytes => {
    const result = fields(bytes)
    if (result.first(1)) return fields(result.first(1)).all(1).map(fields)
      .map(row => row.text(1) + ': ' + (row.integer(2) ?? 0))
    if (result.first(2)) return fields(result.first(2)).all(1).map(file => file.toString())
    return fields(result.first(3)).all(1).map(fields).flatMap(file =>
      file.all(2).map(fields).map(line =>
        [file.text(1), line.integer(1), line.text(2)].filter(Boolean).join(':')))
  })
}

function toolLines(name: string, output: Fields) {
  switch (name) {
    case 'glob': return output.all(3).map(file => file.toString())
    case 'grep': return grepLines(output)
    case 'ls': {
      const root = fields(output.first(1))
      return [...root.all(2), ...root.all(3)].map(entry => fields(entry).text(1))
    }
    case 'readLints': return output.all(1).map(fields).flatMap(file =>
      file.all(2).map(fields).map(d => file.text(1) + ': ' + d.text(3)))
    case 'webSearch': return output.all(1).map(fields).map(item => item.text(2))
    case 'askQuestion': return output.all(1).map(fields).map(answer =>
      [...answer.all(2), answer.text(3)].filter(Boolean).join(', '))
    case 'updateTodos':
    case 'readTodos': return output.all(1).map(fields).map(todo => todo.text(2))
    case 'webFetch':
    case 'fetch': return [output.text(2)]
    case 'task': return [output.text(5)]
    case 'semSearch':
    case 'execute': return [output.text(1)]
    default: return []
  }
}

function mcpArgs(args: Fields) {
  // McpArgs.args is a map<string, google.protobuf.Value>.
  const entries = []
  for (const entry of args.all(2).map(fields)) {
    const key = entry.text(1)
    const bytes = entry.first(2)
    if (key === undefined || !bytes) continue
    entries.push([key, toJson(ValueSchema, fromBinary(ValueSchema, bytes))])
  }
  return {
    name: args.text(1), args: Object.fromEntries(entries), toolCallId: args.text(3),
    providerIdentifier: args.text(4), toolName: args.text(5), serverIdentifier: args.text(9)
  }
}

function mcpResult(tag: number, out: Fields) {
  if (tag === 2) return { error: { error: out.text(1) } }
  if (tag === 3) return { rejected: { reason: out.text(1) } }
  if (tag === 4) return { permissionDenied: { error: out.text(1) } }
  if (tag === 5) return { toolNotFound: { name: out.text(1) } }
  if (tag === 6) return { serverNotFound: { name: out.text(1) } }
  if (tag === 7) return { approved: {} }
  const content = out.all(1).map(fields).map(item => {
    const image = item.first(2)
    if (!image) return { text: { text: fields(item.first(1)).text(1) } }
    const data = fields(image)
    return { image: { data: data.ref(1), mimeType: data.text(2) } }
  })
  const struct = (bytes?: Buffer) => bytes && toJson(StructSchema, fromBinary(StructSchema, bytes))
  return { success: {
    content, isError: !!out.integer(2), structuredContent: struct(out.first(3)),
    resultMeta: struct(out.first(5))
  } }
}

function toolDetails(name: string, result: Fields, blobs: Map<string, Buffer>) {
  const tag = [1, 2, 3, 4, 5, 6, 7].find(id => result.first(id))
  if (!tag) return
  const out = fields(result.first(tag))
  if (name === 'mcp') return mcpResult(tag, out)
  if (name === 'shell') {
    if (tag === 3) return { failure: { message: 'Shell timeout', timeoutMs: out.integer(3) } }
    if (tag > 3) return { failure: { message: out.text(3) } }
    const stdout = out.text(5)
    const stderr = out.text(6)
    return { [tag === 1 ? 'success' : 'failure']: {
      stdout: stdout || (stderr ? undefined : out.text(tag === 1 ? 10 : 9)),
      stderr, exitCode: out.integer(3) ?? 0, signal: out.text(4)
    } }
  }
  if (tag !== 1) {
    if (tag === 4 && (name === 'askQuestion' || name === 'execute')) return { async: {} }
    if (name === 'ls' && tag === 4) return { failure: { message: 'Directory listing timeout' } }
    const pathError = ['delete', 'edit', 'ls', 'fetch'].includes(name) ||
      name === 'webFetch' && tag === 2
    const message = pathError ? out.text(2) || out.text(1000) || out.text(1) : out.text(1)
    return { failure: { message } }
  }
  if (name === 'edit') return { success: {
    linesAdded: out.integer(3), linesRemoved: out.integer(4), diffString: out.text(5),
    beforeFullFileContent: out.text(6), afterFullFileContent: out.text(7)
  } }
  if (name === 'read') {
    const content = out.text(1) ?? blobs.get(out.ref(10) ?? '')?.toString()
    return { success: { content } }
  }
  const content = toolLines(name, out).filter(Boolean).join('\n')
  return { success: { content } }
}

function stepUpdates(bytes: Buffer, id: string, v2: boolean, blobs: Map<string, Buffer>): Wire[] {
  const step = fields(bytes)
  if (step.first(1)) return [chunk('agent_message_chunk', fields(step.first(1)).text(1) ?? '', id)]
  if (step.first(3)) return [chunk('agent_thought_chunk', fields(step.first(3)).text(1) ?? '', id)]
  if (!step.first(2)) return []
  const saved = fields(step.first(2))
  const truncated = fields(saved.first(34))
  const original = blobs.get(truncated.ref(1) ?? '')
  const call = saved.first(34) ? fields(fields(original).first(2) ?? truncated.first(5)) : saved
  const [tag, name] = [...tools].find(([tag]) => call.first(tag)) ?? [0, 'tool']
  const body = fields(call.first(tag))
  const args = fields(body.first(1))
  const input: Wire = {}
  if (name === 'shell') input.command = args.text(1)
  if (['delete', 'read', 'edit', 'ls'].includes(name)) input.path = args.text(1)
  if (name === 'grep') Object.assign(input, { pattern: args.text(1), path: args.text(2) })
  if (name === 'glob') Object.assign(input, { globPattern: args.text(2), path: args.text(1) })
  if (name === 'mcp') Object.assign(input, mcpArgs(args))
  if (['webFetch', 'fetch'].includes(name)) input.url = args.text(1)
  if (['semSearch', 'webSearch'].includes(name)) input.query = args.text(1)
  if (name === 'askQuestion') input.title = args.text(1)
  if (name === 'task') input.description = args.text(1)
  const result = toolDetails(name, fields(body.first(2)), blobs)
  const toolCall = { [name + 'ToolCall']: { args: input, result } }
  const callId = call.text(57) || saved.text(57) || input.toolCallId || id
  const done = !!result || !!saved.first(34) || saved.integer(60) != null || !tag
  const update = tool({ callId, toolCall }, done, v2)
  const label = input.query || input.url || input.title || input.description
  if (label) update.title = name + ' ' + label
  if (!result && done) update.title += ' (result unavailable)'
  if (!v2) update.sessionUpdate = 'tool_call'
  return [update]
}

// Use a bounded read for untitled list entries. Never write a preview over a manual title.
export async function preview(host: Host, sessionId: string) {
  const { page } = await host.call('ListSessionTurns', {
    sessionId, pageParams: { limit: 1, maxPageBytes: '65536' }
  })
  const blob = (id?: string) => {
    const entry = page?.blobs?.find((b: Wire) => b.blobId === id)
    return entry && Buffer.from(entry.data, 'base64')
  }
  const turn = fields(blob(page?.turns?.[0]?.turnBlobId))
  const message = fields(blob(fields(turn.first(1)).ref(1)))
  const text = message.text(1) || blob(message.ref(18))?.toString()
  return text?.trim().replace(/\s+/g, ' ').slice(0, 100)
}

// An oversized turn is omitted from the page, but its root and steps remain
// addressable. GetSessionBlobs accepts at most 64 IDs per request.
async function fetchBlobs(host: Host, sessionId: string, blobs: Map<string, Buffer>,
  ids: string[]) {
  const missing = ids.filter(id => !blobs.has(id))
  for (let i = 0; i < missing.length; i += 64) {
    const blobIds = missing.slice(i, i + 64)
    const result = await host.call('GetSessionBlobs', { sessionId, blobIds }).catch(() => null)
    for (const blob of result?.blobs ?? []) {
      blobs.set(blob.blobId, Buffer.from(blob.data, 'base64'))
    }
  }
}

export async function historyTurns(host: Host, sessionId: string, v2: boolean,
  skip?: Set<string>) {
  const pages: Array<Array<{ id: string; updates: Wire[] }>> = []
  let before
  do {
    const { page } = await host.call('ListSessionTurns', { sessionId, before })
    const turns: Array<{ id: string; updates: Wire[] }> = []
    const blobs = new Map<string, Buffer>()
    for (const blob of page?.blobs ?? []) blobs.set(blob.blobId, Buffer.from(blob.data, 'base64'))
    for (const row of page?.turns ?? []) {
      if (skip?.has(row.turnBlobId)) continue
      const updates: Wire[] = []
      const oversized = row.omitted === 'AGENT_HOST_PAGED_TURN_OMISSION_TOO_LARGE'
      if (oversized) await fetchBlobs(host, sessionId, blobs, [row.turnBlobId])
      const agent = fields(blobs.get(row.turnBlobId)).first(1)
      if (row.omitted && (!oversized || !agent)) {
        console.error('cursor-acp: history turn unavailable')
        updates.push(chunk('agent_message_chunk', '[History unavailable]'))
        turns.push({ id: row.turnBlobId, updates })
        continue
      }
      if (!agent) continue
      const turn = fields(agent)
      const userId = turn.ref(1)
      const steps = turn.all(2).map(ref => ref.toString('base64'))
      if (oversized) {
        await fetchBlobs(host, sessionId, blobs, userId ? [userId, ...steps] : steps)
      }
      const user = fields(blobs.get(userId ?? ''))
      const selectedImages = fields(user.first(3)).all(1).map(bytes => {
        const image = fields(bytes)
        return {
          blobId: image.ref(1), mimeType: image.text(7),
          data: image.ref(8) ?? fields(image.first(9)).ref(2)
        }
      })
      const textId = user.ref(18)
      if (oversized && textId) await fetchBlobs(host, sessionId, blobs, [textId])
      const text = user.text(1) || blobs.get(textId ?? '')?.toString()
      if (oversized && ((userId && !blobs.has(userId)) || (textId && !text) ||
          steps.some(key => !blobs.has(key)))) {
        console.error('cursor-acp: oversized history turn incomplete')
        updates.push(chunk('agent_message_chunk', '[History unavailable]'))
      }
      updates.push(...await userUpdates(host, sessionId, {
        isSimulatedMsg: !!user.integer(5), text, messageId: user.text(2),
        selectedContext: { selectedImages }
      }))
      for (const key of steps) {
        const step = blobs.get(key)
        if (step) updates.push(...stepUpdates(step, key, v2, blobs))
      }
      turns.push({ id: row.turnBlobId, updates })
    }
    pages.unshift(turns)
    before = page?.nextCursor
  } while (before)
  return pages.flat()
}

export async function history(host: Host, sessionId: string, v2: boolean, skip?: Set<string>) {
  return (await historyTurns(host, sessionId, v2, skip)).flatMap(turn => turn.updates)
}
