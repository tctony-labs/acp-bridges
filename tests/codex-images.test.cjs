const assert = require('node:assert/strict')
const { writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')
const { test } = require('node:test')
const { fixture, initialize, threadId, turn, ended, user, agent } = require('./harness/codex.cjs')

const png = { type: 'image', mimeType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAA' +
    'C0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }
const gif = { type: 'image', mimeType: 'image/gif',
  data: 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==' }
const link = { type: 'resource_link', name: '图 1.png', uri: 'file:///tmp/%E5%9B%BE%201.png' }
const resource = data => ({ type: 'resource', resource: { uri: link.uri, ...data } })
const blob = image => resource({ mimeType: image.mimeType, blob: image.data })
const imageInput = image => ({
  type: 'image', url: 'data:' + image.mimeType + ';base64,' + image.data
})
const textInput = text => ({ type: 'text', text, text_elements: [] })
const params = prompt => ({ sessionId: threadId, prompt })
const calls = (a, method) => a.backend.filter(f => f.method === method)
const updates = a => a.frames.flatMap(f => f.params?.update ?? [])
const messages = a => updates(a).filter(u => u.sessionUpdate === 'user_message_chunk')
const contents = a => messages(a).map(u => u.content)

async function open(t, version) {
  const a = await fixture(t)
  const { result } = await a.request('initialize', initialize(version))
  const caps = version === 1 ? result.agentCapabilities.promptCapabilities
    : result.capabilities.session.prompt
  assert.ok(caps.image && caps.embeddedContext && result._meta.steering.supported)
  a.results['thread/start'].thread.name = 'Images'
  const setup = await a.request('session/new', { cwd: a.home })
  assert.equal(setup.result.sessionId, threadId)
  return a
}

function fileLink(a, name, image) {
  const path = join(a.home, name)
  if (image) writeFileSync(path, Buffer.from(image.data, 'base64'))
  return { type: 'resource_link', name, uri: pathToFileURL(path).href }
}

function echo(a, item) {
  a.notify('item/started', { item })
  a.notify('item/completed', { item })
}

for (const version of [1, 2]) {
  test('Codex v' + version + ' sends images and embedded resources in order', async t => {
    const a = await open(t, version)
    const photo = fileLink(a, '图 1.png', png)
    const animation = { ...fileLink(a, '动画 2', gif), mimeType: gif.mimeType }
    const document = fileLink(a, '说明 书.txt')
    const networkFile = { ...link, uri: 'file://example.invalid/photo.jpg' }
    const remote = { ...link, uri: 'https://example.invalid/a.png', mimeType: png.mimeType }
    const path = join(a.home, photo.name)
    const cases = [
      [[png], [imageInput(png)]],
      [[resource({ text: '正文' })], [textInput('正文')]],
      [[gif, png], [imageInput(gif), imageInput(png)]],
      [[photo], [imageInput(png)]],
      [[networkFile], [textInput(networkFile.uri)]],
      [[photo, gif, resource({ text: '正文' }), animation, blob(png), ...user.content],
        [imageInput(png), imageInput(gif), textInput('正文'), imageInput(gif), imageInput(png),
          textInput('Question')]],
      [[document, remote, { type: 'text', text: path }, { type: 'text', text: photo.uri }],
        [textInput(document.uri), textInput(remote.uri), textInput(path), textInput(photo.uri)]],
      [[blob(png)], [imageInput(png)]]
    ]
    for (const [index, [prompt, expected]] of cases.entries()) {
      const pending = a.request('session/prompt', params(prompt))
      const start = await a.wait(() => calls(a, 'turn/start')[index])
      assert.deepEqual(start.params.input, expected)
      const clientId = start.params.clientUserMessageId
      a.notify('turn/started', { turn })
      echo(a, { ...user, id: 'local' + index, clientId, content: start.params.input })
      a.notify('turn/completed', { turn: ended })
      const reply = await pending
      assert.deepEqual(reply.result, version === 1 ? { stopReason: 'end_turn' }
        : { messageId: clientId })
      const local = messages(a).filter(u => u.messageId === clientId)
      assert.equal(local.length, version === 1 ? 0 : expected.length)
    }
  })

  test('Codex v' + version + ' steers images without replacing or cancelling a turn', async t => {
    const a = await open(t, version)
    const original = a.request('session/prompt', params(user.content))
    const req = await a.wait(() => calls(a, 'turn/start')[0])
    a.notify('turn/started', { turn })
    echo(a, { ...user, clientId: req.params.clientUserMessageId })
    const photo = fileLink(a, '追加 图片.png', png)
    const animation = fileLink(a, '追加 动画.gif', gif)
    const additions = [photo, ...user.content, animation, png, blob(gif)]
    const pending = a.request('_session/steering', params(additions))
    const steer = await a.wait(() => calls(a, 'turn/steer')[0])
    const { input, clientUserMessageId: clientId, expectedTurnId } = steer.params
    assert.equal(expectedTurnId, turn.id)
    assert.deepEqual(input, [
      imageInput(png), textInput('Question'), imageInput(gif), imageInput(png), imageInput(gif)
    ])
    if (version === 2) assert.ok(!a.frames.some(f => f.id === 104 && !f.method))
    echo(a, { ...user, id: 'steered', clientId, content: input })
    assert.deepEqual((await pending).result, version === 1 ? { outcome: 'injected' }
      : { messageId: clientId })
    if (version === 1) assert.ok(!a.frames.some(f => f.id === 103 && !f.method))
    for (const bad of [fileLink(a, '缺失.png'), fileLink(a, '伪造.png', { data: 'YWJj' })]) {
      const rejected = await a.request('_session/steering', params([photo, bad]))
      assert.equal(rejected.error?.code, -32602)
      assert.match(rejected.error.message, /image/i)
    }
    assert.equal(calls(a, 'turn/steer').length, 1)
    a.results['turn/steer'] = ({ id }, rpc) => rpc({ id, error: { code: -1, message: 'busy' } })
    const failed = await a.request('_session/steering', params([gif]))
    assert.equal(failed.error.code, -32000)
    a.notify('turn/completed', { turn: ended })
    assert.ok((await original).result)
    assert.equal(calls(a, 'turn/start').length, 1)
    assert.equal(calls(a, 'turn/interrupt').length, 0)
    const inserted = [...user.content, png, ...user.content, gif, png, gif]
    assert.deepEqual(contents(a), version === 1 ? [] : inserted)
  })

  test('Codex v' + version + ' syncs images to another client once and replays them', async t => {
    const sender = await open(t, version)
    const receiver = await open(t, version)
    const pending = sender.request('session/prompt', params([png, ...user.content, blob(gif)]))
    const { input, clientUserMessageId } = (await sender.wait(() =>
      calls(sender, 'turn/start')[0])).params
    const item = { ...user, clientId: clientUserMessageId, content: input }
    for (const a of [sender, receiver]) {
      a.notify('turn/started', { turn })
      echo(a, item)
      a.notify('turn/completed', { turn: ended })
    }
    assert.ok((await pending).result)
    await receiver.wait(() => updates(receiver).some(u =>
      version === 1 ? u.sessionUpdate === 'session_push_end' : u.state === 'idle'))
    const expected = [png, ...user.content, gif]
    assert.deepEqual(contents(receiver), expected)
    assert.deepEqual(contents(sender), version === 1 ? [] : expected)
    receiver.results['thread/resume'].thread.turns = [{ ...ended, items: [item] }]
    const args = { sessionId: threadId, cwd: receiver.home, replayFrom: { type: 'start' } }
    const result = await receiver.request(version === 1 ? 'session/load' : 'session/resume', args)
    assert.ok(result.result)
    assert.deepEqual(contents(receiver), [...expected, ...expected])
  })
}

test('local JPEG and WebP signatures select the data URL MIME type', async t => {
  const a = await open(t, 1)
  const jpeg = { mimeType: 'image/jpeg',
    data: Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64') }
  const webp = { mimeType: 'image/webp', data: Buffer.from('RIFF....WEBP').toString('base64') }
  const prompt = [fileLink(a, 'camera.JPG', jpeg), fileLink(a, 'photo.webp', webp)]
  const pending = a.request('session/prompt', params(prompt))
  const start = await a.wait(() => calls(a, 'turn/start')[0])
  assert.deepEqual(start.params.input, [imageInput(jpeg), imageInput(webp)])
  a.notify('turn/completed', { turn: ended })
  assert.equal((await pending).result.stopReason, 'end_turn')
})

test('bad local images reject the entire prompt before turn/start', async t => {
  const a = await open(t, 1)
  const good = fileLink(a, '图片 1.png', png)
  for (const bad of [fileLink(a, 'missing.jpg'), fileLink(a, 'fake.webp', { data: 'YWJj' }),
    { ...good, mimeType: 'image/gif' },
    { ...fileLink(a, 'fake', { data: 'YWJj' }), mimeType: 'image/jpeg' }]) {
    const reply = await a.request('session/prompt', params([good, ...user.content, bad]))
    assert.equal(reply.error?.code, -32602)
    assert.match(reply.error.message, /image/i)
  }
  assert.equal(calls(a, 'turn/start').length, 0)
})

test('a remote turn accepts image steering and remains active', async t => {
  const a = await open(t, 1)
  a.notify('turn/started', { turn })
  await a.wait(() => a.frames.some(f => f.method === 'session/push'))
  const reply = await a.request('_session/steering', params([png]))
  assert.deepEqual(reply.result, { outcome: 'injected' })
  const [steer] = calls(a, 'turn/steer')
  assert.deepEqual(steer.params.input, [imageInput(png)])
  assert.equal(steer.params.expectedTurnId, turn.id)
  assert.equal(calls(a, 'turn/start').length, 0)
  assert.equal(calls(a, 'turn/interrupt').length, 0)
  assert.ok(!updates(a).some(u => u.sessionUpdate === 'session_push_end'))
  a.notify('turn/completed', { turn: ended })
  await a.wait(() => updates(a).some(u => u.sessionUpdate === 'session_push_end'))
})

test('rejects malformed image and binary inputs before sending any part', async t => {
  const a = await open(t, 1)
  for (const method of ['session/prompt', '_session/steering']) {
    if (method === '_session/steering') a.notify('turn/started', { turn })
    for (const bad of [{ ...png, mimeType: 'text/plain' }, { ...png, data: '' },
      { ...png, data: 'A' }, { ...png, data: 'not base64' }, { ...png, data: 123 },
      { ...png, mimeType: 'image/png;base64,bad' }, resource({ blob: png.data }),
      resource({ blob: png.data, mimeType: 'application/pdf' }),
      resource({ blob: '!!', mimeType: png.mimeType }),
      resource({ blob: png.data, mimeType: png.mimeType, text: 'ambiguous' })]) {
      const reply = await a.request(method, params([gif, bad]))
      assert.equal(reply.error?.code, -32602)
      assert.match(reply.error.message, /image|binary/i)
    }
  }
  assert.ok(!a.backend.some(f => f.method.startsWith('turn/')))
})

test('live and saved attachments use scoped reads without fetching arbitrary URIs', async t => {
  const a = await open(t, 2)
  const content = [{ type: 'localImage', path: '/tmp/图 1.png' },
    { type: 'image', imageRef: { sourceKey: 'saved' } },
    { type: 'image', fileId: 'expired' }, { type: 'image', url: 'https://example.invalid/a' },
    { type: 'image', url: 'file:///etc/passwd' }, ...user.content]
  const item = { ...user, content }
  a.results['thread/images/read'] = ({ id, params }, rpc) => params.index === 1
    ? rpc({ id, result: { url: imageInput(png).url } })
    : rpc({ id, error: { code: -1, message: 'expired' } })
  a.notify('turn/started', { turn })
  echo(a, item)
  a.notify('item/completed', { item: agent })
  a.notify('turn/completed', { turn: ended })
  await a.wait(() => updates(a).some(u => u.state === 'idle'))
  const missing = { type: 'text', text: '[Image unavailable]' }
  const expected = [link, png, missing, { type: 'resource_link', name: 'Image',
    uri: content[3].url }, missing, ...user.content]
  assert.deepEqual(contents(a), expected)
  a.results['thread/resume'].thread.turns = [{ ...ended, items: [item, agent] }]
  const reply = await a.request('session/resume', {
    sessionId: threadId, cwd: a.home, replayFrom: { type: 'start' }
  })
  assert.ok(reply.result)
  assert.deepEqual(contents(a), [...expected, ...expected])
  const ids = { threadId, turnId: turn.id, itemId: item.id }
  const reads = [{ ...ids, index: 1, sourceKey: 'saved' }, { ...ids, index: 2 }]
  assert.deepEqual(calls(a, 'thread/images/read').map(f => f.params), [...reads, ...reads])
  assert.ok(!a.backend.some(f => f.method.startsWith('fs/')))
  assert.equal(updates(a).filter(u => u.content?.text === 'Reply').length, 2)
})
