import { BinaryReader, WireType } from '@bufbuild/protobuf/wire'
import type { Rpc, Wire } from './connect'

export function textUpdate(role: 'agent' | 'user' | 'thought', text: string) {
  const sessionUpdate = role === 'thought' ? 'agent_thought_chunk' : role + '_message_chunk'
  return { sessionUpdate, content: { type: 'text', text } }
}

// Cursor stores turn and step protobufs in a content-addressed blob store.
// Only follow the length-delimited fields used for ACP text replay.
function fields(data: Uint8Array, number: number) {
  const reader = new BinaryReader(data)
  const values = []
  while (reader.pos < reader.len) {
    const [field, type] = reader.tag()
    if (field === number && type === WireType.LengthDelimited) values.push(reader.bytes())
    else reader.skip(type, field)
  }
  return values
}

function ref(bytes: Uint8Array) {
  return Buffer.from(bytes).toString('base64')
}

async function blobs(rpc: Rpc, sessionId: string, ids: string[]) {
  const data = new Map<string, Buffer>()
  const pending = [...new Set(ids)]
  while (pending.length) {
    const blobIds = pending.splice(0, 128)
    const reply = await rpc.call('GetSessionBlobs', { sessionId, blobIds })
    const remaining = reply.remainingBlobIds ?? []
    if (remaining.length >= blobIds.length || reply.oversizeBlobIds?.length) {
      throw new Error('Cursor history exceeds the server response limit')
    }
    pending.push(...remaining)
    for (const blob of reply.blobs ?? []) {
      data.set(blob.blobId, Buffer.from(blob.data ?? '', 'base64'))
    }
  }
  return (id: string) => {
    const value = data.get(id)
    if (!value) throw new Error('Missing Cursor history blob')
    return value
  }
}

export async function replay(rpc: Rpc, sessionId: string, state: Wire, emit: (u: Wire) => void) {
  const ids: string[] = state.turns ?? []
  for (let i = 0; i < ids.length; i += 32) {
    const batch = ids.slice(i, i + 32)
    const readTurn = await blobs(rpc, sessionId, batch)
    const turns = batch.flatMap(id => fields(readTurn(id), 1)).map(turn => ({
      user: fields(turn, 1).map(ref)[0],
      steps: fields(turn, 2).map(ref)
    }))
    const refs = turns.flatMap(t => [t.user, ...t.steps].filter(Boolean))
    const read = await blobs(rpc, sessionId, refs)
    for (const turn of turns) {
      const user = turn.user && fields(read(turn.user), 1)[0]
      if (user?.length) emit(textUpdate('user', Buffer.from(user).toString()))
      for (const id of turn.steps) {
        const step = read(id)
        const message = fields(step, 1)[0]
        const content = message ?? fields(step, 3)[0]
        const text = content && fields(content, 1)[0]
        if (text?.length) {
          emit(textUpdate(message ? 'agent' : 'thought', Buffer.from(text).toString()))
        }
      }
    }
  }
}
