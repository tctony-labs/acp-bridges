const assert = require('node:assert/strict')
const { writeFileSync } = require('node:fs')
const { test } = require('node:test')
const { pathToFileURL } = require('node:url')
const { fixture, promptParams } = require('./harness/client.cjs')

const png = {
  type: 'image',
  mimeType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwC' +
    'AAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
}
const gif = {
  type: 'image', mimeType: 'image/gif',
  data: 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='
}
const jpg = { type: 'image', mimeType: 'image/jpeg', data: 'YWJj' }
const webp = { type: 'image', mimeType: 'image/webp', data: 'ZA==' }
const text = text => ({ type: 'text', text })
const link = (file, mimeType) => ({
  type: 'resource_link', uri: pathToFileURL(file).href, mimeType
})
const blob = image => ({
  type: 'resource',
  resource: { uri: 'file:///untrusted', mimeType: image.mimeType, blob: image.data }
})
const media = image => ({ mimeType: image.mimeType, inlineData: image.data })
const sends = server => server.calls.filter(c => c.method === 'SendUserCascadeMessage')
const userBlocks = seen => seen
  .filter(m => m.params?.update?.sessionUpdate === 'user_message_chunk')
  .map(m => m.params.update.content)

function requester(client) {
  let id = 100
  return async (method, params) => {
    const requestId = id++
    client.request(requestId, method, params)
    return client.readUntil(m => m.id === requestId && !m.method)
  }
}

test('image and blob share media encoding while resources preserve text and links', async t => {
  const { client, server, home: cwd } = await fixture(t)
  const a = client()
  const call = requester(a)
  const { init } = await a.handshake()
  assert.deepEqual(init.result.agentCapabilities.promptCapabilities,
    { image: true, embeddedContext: true })
  const { sessionId } = (await call('session/new', { cwd })).msg.result
  const resource = { type: 'resource', resource: { uri: 'file:///ignored', text: '正文' } }
  const file = cwd + '/a 图.png'
  writeFileSync(file, png.data, 'base64')
  const remote = { type: 'resource_link', uri: 'https://example.org/a.png', mimeType: 'image/png' }
  const cases = [
    [[png], [], [png]],
    [[blob(png)], [], [png]],
    [[jpg, webp, gif], [], [jpg, webp, gif]],
    [[link(file)], [], [png]],
    [[text('start'), gif, resource, link(file), blob(jpg), text('end')],
      ['start', '正文', 'end'], [gif, png, jpg]],
    [[text(file), link(cwd + '/a 文.txt'), remote],
      [file, '@' + cwd + '/a 文.txt', '@' + remote.uri], []],
    [[text('/usage'), link(file)], ['/usage'], [png]],
    [[text('/usage'), png], ['/usage'], [png]],
    [[text('/usage'), blob(webp)], ['/usage'], [webp]],
    [[{ type: 'resource', resource: { text: '/usage' } }], ['/usage'], []]
  ]
  for (const [prompt, items, images] of cases) {
    const { msg, seen } = await call('session/prompt', { sessionId, prompt })
    assert.equal(msg.result.stopReason, 'end_turn')
    assert.deepEqual(userBlocks(seen), [])
    const { body } = sends(server).at(-1)
    assert.deepEqual(body.items, items.map(text => ({ text })))
    assert.deepEqual(body.media ?? [], images.map(media))
  }
  assert.equal(sends(server).length, cases.length)
  assert.ok(!server.calls.some(c => c.method === 'RetrieveUserQuotaSummary'))
  const usage = await call('session/prompt', promptParams(sessionId, '/usage'))
  assert.equal(usage.msg.result.stopReason, 'end_turn')
  assert.equal(server.calls.at(-1).method, 'RetrieveUserQuotaSummary')
  assert.equal(sends(server).length, cases.length)
})

test('multiple local image links keep byte order and use the detected format', async t => {
  const { client, server, home } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  const jpegFile = home + '/a.JPEG'
  const webpFile = home + '/b.webp'
  const jpegHeader = Buffer.from('ffd8ffe000104a46494600', 'hex')
  const webpHeader = Buffer.from('524946460c0000005745425056503820', 'hex')
  writeFileSync(jpegFile, jpegHeader)
  writeFileSync(webpFile, webpHeader)
  const prompt = [link(webpFile), png, link(jpegFile)]
  const { msg } = await requester(a)('session/prompt', { sessionId, prompt })
  assert.equal(msg.result.stopReason, 'end_turn')
  assert.deepEqual(sends(server)[0].body.media, [
    { mimeType: 'image/webp', inlineData: webpHeader.toString('base64') },
    media(png),
    { mimeType: 'image/jpeg', inlineData: jpegHeader.toString('base64') }
  ])
})

test('missing and forged local image links reject the entire message', async t => {
  const { client, server, home } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  const call = requester(a)
  const fake = home + '/伪造 图片.jpg'
  writeFileSync(fake, 'not an image')
  const mismatch = home + '/mismatch.png'
  writeFileSync(mismatch, png.data, 'base64')
  for (const invalid of [link(home + '/missing.webp'), link(fake), link(mismatch, 'image/gif')]) {
    const prompt = [text('before'), gif, invalid, text('after')]
    const { msg } = await call('session/prompt', { sessionId, prompt })
    assert.equal(msg.error?.code, -32602)
    assert.match(msg.error.message, /image/i)
  }
  assert.equal(sends(server).length, 0)
})

test('invalid image or blob rejects the whole prompt before sending', async t => {
  const { client, server } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  const call = requester(a)
  for (const invalid of [
    { ...png, data: '' }, { ...png, data: 1 }, { ...png, data: 'a' },
    { ...png, data: 'ab=c' }, { ...png, data: 'ZA=' }, { ...png, data: '!!' },
    { ...png, mimeType: 'text/plain' }, { ...png, mimeType: null },
    blob({ data: png.data }), blob({ ...png, mimeType: 'application/pdf' }),
    blob({ ...png, data: 'not base64' }), blob({ ...png, data: null }),
    { type: 'resource', resource: { ...blob(png).resource, text: 'ambiguous' } }
  ]) {
    const prompt = [text('/usage'), gif, invalid]
    const { msg } = await call('session/prompt', { sessionId, prompt })
    assert.equal(msg.error?.code, -32602)
    assert.match(msg.error.message, /image|blob/i)
  }
  assert.equal(sends(server).length, 0)
  assert.ok(!server.calls.some(c => c.method === 'RetrieveUserQuotaSummary'))
})

test('steering images keeps the original turn open and uses next invocation', async t => {
  const { client, server, home } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  const call = requester(a)
  const steer = prompt => call('_session/steering', { sessionId, prompt })
  assert.deepEqual((await steer([gif])).msg.result, { outcome: 'promptRequired' })
  assert.equal(sends(server).length, 0)
  a.request(4, 'session/prompt', promptParams(sessionId, 'ask?'))
  const ask = (await a.readUntil(m => m.method === 'elicitation/create')).msg
  const invalid = await steer([png, blob({ ...gif, data: '?' })])
  assert.equal(invalid.msg.error?.code, -32602)
  assert.equal(sends(server).length, 1)
  const missing = await steer([png, link(home + '/missing.jpg')])
  assert.equal(missing.msg.error?.code, -32602)
  assert.equal(sends(server).length, 1)
  const file = home + '/追加 图片'
  writeFileSync(file, gif.data, 'base64')
  const reply = await steer([png, link(file, gif.mimeType), blob(jpg)])
  assert.deepEqual(reply.msg.result, { outcome: 'injected' })
  assert.equal(sends(server).length, 2)
  const [original, next] = sends(server)
  assert.equal(next.body.deliveryStrategy, 'MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION')
  assert.notEqual(next.body.clientMessageId, original.body.clientMessageId)
  assert.deepEqual(next.body.media, [png, gif, jpg].map(media))
  assert.deepEqual(next.body.items, [])
  assert.ok(!server.calls.some(c => c.method === 'HandleCascadeUserInteraction'))
  a.send({ id: ask.id, result: { action: 'accept', content: { question_0: 'b' } } })
  const end = await a.readUntil(m => m.id === 4)
  assert.equal(end.msg.result.stopReason, 'end_turn')
  const frames = [...invalid.seen, ...missing.seen, ...reply.seen, ...end.seen]
  assert.deepEqual(userBlocks(frames), [])
  assert.ok(frames.some(m => m.params?.update?.content?.text === 'answer received'))
  assert.ok(!server.calls.some(c => c.method === 'CancelCascadeInvocation'))
})

test('images sync once across clients and replay from media and legacy images', async t => {
  const { client, server, home: cwd } = await fixture(t)
  const a = client()
  const b = client()
  const { sessionId } = await a.open()
  await b.handshake()
  const call = requester(b)
  await call('session/resume', { cwd, sessionId })
  const history = []
  const send = requester(a)
  for (const prompt of [[png], [text('see'), jpg, png, png]]) {
    const sent = await send('session/prompt', { sessionId, prompt })
    assert.deepEqual(userBlocks(sent.seen), [])
    const { seen } = await b.readUntil(m => m.params?.update?.sessionUpdate === 'session_push_end')
    b.send({ id: seen.find(m => m.method === 'session/push').id, result: null })
    assert.deepEqual(userBlocks(seen), prompt)
    history.push(...prompt)
  }
  const conv = server.conversations.get(sessionId)
  const index = conv.steps.length
  const file = cwd + '/history.png'
  writeFileSync(file, png.data, 'base64')
  conv.steps.push({
    type: 'CORTEX_STEP_TYPE_USER_INPUT',
    userInput: {
      media: [
        media(gif), { mimeType: 'audio/wav', inlineData: 'ZA==' },
        { mimeType: 'image/png', uri: pathToFileURL(file).href },
        { mimeType: 'image/png', inlineData: '?' }
      ],
      images: [
        { mimeType: gif.mimeType, base64Data: gif.data },
        { mimeType: jpg.mimeType, base64Data: jpg.data }, null
      ]
    }
  })
  server.sendStepsUpdate(conv, [index], { status: 'CASCADE_RUN_STATUS_RUNNING' })
  server.sendStepsUpdate(conv, [index], { status: 'CASCADE_RUN_STATUS_IDLE' })
  const { seen } = await b.readUntil(m => m.params?.update?.sessionUpdate === 'session_push_end')
  assert.deepEqual(userBlocks(seen), [gif, jpg])
  await call('session/close', { sessionId })
  assert.deepEqual(userBlocks((await call('session/load', { cwd, sessionId })).seen),
    [...history, gif, jpg])
})
