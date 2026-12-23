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

function stepUpdates(bytes: Buffer, id: string, v2: boolean): Wire[] {
  const step = fields(bytes)
  if (step.first(1)) return [chunk('agent_message_chunk', fields(step.first(1)).text(1) ?? '', id)]
  if (step.first(3)) return [chunk('agent_thought_chunk', fields(step.first(3)).text(1) ?? '', id)]
  if (!step.first(2)) return []
  const call = fields(step.first(2))
  const names = new Map([
    [1, 'shell'], [3, 'delete'], [4, 'glob'], [5, 'grep'], [8, 'read'], [9, 'updateTodos'],
    [12, 'edit'], [13, 'ls'], [15, 'mcp'], [18, 'webSearch'], [19, 'task'], [23, 'askQuestion']
  ])
  const [tag, name] = [...names].find(([tag]) => call.first(tag)) ?? [0, 'tool']
  const body = fields(call.first(tag))
  const args = fields(body.first(1))
  const result = fields(body.first(2))
  const output = fields(result.first(1) ?? result.first(2))
  const detailsByTool: Wire = {
    shell: { stdout: output.text(5), stderr: output.text(6), exitCode: output.integer(3) ?? 0 },
    read: { content: output.text(1) },
    edit: { linesAdded: output.integer(3), linesRemoved: output.integer(4),
      diffString: output.text(5) }
  }
  const failed = !result.first(1) && ['shell', 'edit', 'read'].includes(name)

  const details = {
    args: name === 'shell' ? { command: args.text(1) }
      : [3, 8, 12, 13].includes(tag) ? { path: args.text(1) } : {},
    result: { [failed ? 'failure' : 'success']: detailsByTool[name] ?? {} }
  }
  const event = { callId: call.text(57) || id, toolCall: { [name + 'ToolCall']: details } }
  const update = tool(event, true, v2)
  if (!v2) update.sessionUpdate = 'tool_call'
  return [update]
}

// Use a bounded read for untitled list entries. Never write a preview over a manual title.
export async function preview(host: Host, sessionId: string) {
  const { page } = await host.call('ListSessionTurns', {
    sessionId, pageParams: { limit: 1, maxPageBytes: '65536' }
  })
  const read = (id?: string) => {
    const blob = page.blobs?.find((b: Wire) => b.blobId === id)
    return fields(blob && Buffer.from(blob.data, 'base64'))
  }
  const turn = read(page.turns?.[0]?.turnBlobId)
  const message = read(fields(turn.first(1)).ref(1))
  return message.text(1)?.trim().replace(/\s+/g, ' ').slice(0, 100)
}

export async function history(host: Host, sessionId: string, v2: boolean,
  skip?: Set<string>) {
  const pages: Wire[][] = []
  let before
  do {
    const { page } = await host.call('ListSessionTurns', { sessionId, before })
    const updates: Wire[] = []
    const blobs = new Map<string, Buffer>()
    for (const blob of page.blobs ?? []) blobs.set(blob.blobId, Buffer.from(blob.data, 'base64'))
    for (const row of page.turns ?? []) {
      if (skip?.has(row.turnBlobId)) continue
      if (row.omitted) {
        updates.push(chunk('agent_message_chunk', '[History unavailable]'))
        continue
      }
      const agent = fields(blobs.get(row.turnBlobId)).first(1)
      if (!agent) continue
      const turn = fields(agent)
      const user = fields(blobs.get(turn.ref(1) ?? ''))
      const selectedImages = fields(user.first(3)).all(1).map(bytes => {
        const image = fields(bytes)
        return {
          blobId: image.ref(1), mimeType: image.text(7),
          data: image.ref(8) ?? fields(image.first(9)).ref(2)
        }
      })
      const text = user.text(1) || blobs.get(user.ref(18) ?? '')?.toString()
      updates.push(...await userUpdates(host, sessionId, {
        isSimulatedMsg: !!user.integer(5), text, messageId: user.text(2),
        selectedContext: { selectedImages }
      }))
      for (const ref of turn.all(2)) {
        const key = ref.toString('base64')
        const step = blobs.get(key)
        if (step) updates.push(...stepUpdates(step, key, v2))
      }
    }
    pages.unshift(updates)
    before = page.nextCursor
  } while (before)
  return pages.flat()
}
