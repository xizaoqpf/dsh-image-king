/**
 * Host-level harness tests: drive the plugin's `apply(ctx)` with a mock Cordis
 * context. This exercises the plugin boundary exactly as it runs inside DSH
 * (tool registration, read_image masking, settings RPC dispatch) without
 * booting a full Host and without any real model request.
 *
 * Run: node --test tests/test-host.mjs
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'

import { apply } from '../lib/index.js'

const here = dirname(fileURLToPath(import.meta.url))
const workdir = join(here, '..')

// The repository intentionally ships no test images; tests generate a
// synthetic JPEG fixture (valid magic bytes + padding) at runtime instead.
const fixtureDir = await mkdtemp(join(tmpdir(), 'ik-fixture-'))
const fixtureJpg = join(fixtureDir, 'sample.jpg')
await writeFile(fixtureJpg, Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2048, 7)]))
after(() => rm(fixtureDir, { recursive: true, force: true }))

const DEFAULT_MODELS = [{ provider: 'provider-a', id: 'test-model-v1', name: 'Flash' }]
const DEFAULT_REASONING = { efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }], defaultEffort: 'high' }

/** A minimal mock of the Cordis context surface the plugin touches. */
function makeMockCtx({
  visionText = '图中有一只猫，背景是地板。',
  models = DEFAULT_MODELS,
  reasoning = DEFAULT_REASONING,
  fs,
  cwd = workdir,
} = {}) {
  const registered = []
  const routes = []
  const onHandlers = new Map()
  const streamCalls = []

  const hasModel = (provider, model) => models.some((m) => m.provider === provider && m.id === model)

  const llm = {
    listProviders: () => [...new Set(models.map((m) => m.provider))].map((id) => ({ id, name: id })),
    listModels: async (provider) => models.filter((m) => m.provider === provider).map((m) => ({ id: m.id, name: m.name })),
    resolveModelInfo: async (provider, model) => {
      if (!hasModel(provider, model)) throw new Error('no such model')
      const entry = models.find((m) => m.provider === provider && m.id === model)
      return { provider, id: model, name: entry.name, reasoning }
    },
    stream: (options) => {
      streamCalls.push(options)
      return (async function* () {
        // Emit the fake description using the full DSH stream protocol: deltas
        // followed by a block-end carrying the assembled text. This is what real
        // adapters emit; the plugin must not return the text twice.
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: visionText.slice(0, 4) }
        yield { type: 'text-delta', index: 0, text: visionText.slice(4) }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: visionText } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const attachments = {
    saveImage: async ({ mediaType }) => ({ attachmentId: 'att_fake', mediaType, bytes: 1, width: 1, height: 1 }),
  }
  const agents = {
    list: () => [],
    // One known Session, so a pasted image resolves its working directory.
    get: (id) => (id === 'sess-1' ? { id, session: { id, header: { cwd } } } : undefined),
  }
  const workingDirectory = { get: () => cwd }

  const ctx = {
    get(name) {
      if (name === 'llm') return llm
      if (name === 'attachments') return attachments
      if (name === 'agents') return agents
      if (name === 'workingDirectory') return workingDirectory
      if (name === 'fs') return fs
      if (name === 'connection') return { fetch: { register: (route) => { routes.push(route); return async () => {} } } }
      return undefined
    },
    logger: { warn() {}, info() {} },
    on(event, handler) { const arr = onHandlers.get(event) ?? []; arr.push(handler); onHandlers.set(event, arr); return () => {} },
    effect(fn) { const out = fn(); return () => (typeof out === 'function' ? out() : undefined) },
    inject(names, cb) {
      // Real Cordis hands a scoped context whose injected services are properties.
      const injected = Object.create(ctx)
      for (const name of names) injected[name] = ctx.get(name)
      cb(injected)
    },
    tools: { register: (tool) => { registered.push(tool); return () => {} } },
  }
  return { ctx, registered, routes, onHandlers, streamCalls }
}

/** Build a mock ToolRunContext for the tool's execute. */
function mockExec() {
  const agent = {
    session: { id: 'sess-1', header: () => ({ cwd: workdir }) },
    ctx: { tools: { register: () => () => {}, restrict: () => () => {} }, effect: (fn) => { fn(); return () => {} } },
  }
  return { agent, signal: undefined }
}

/** Seed a temp private store with the given host selection; returns { dir, cleanup }. */
async function withState(host) {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const dir = await mkdtemp(join(tmpdir(), 'ik-state-'))
  await writeFile(join(dir, 'settings.json'), JSON.stringify({ host }))
  const prev = process.env.DSH_IMAGE_KING_STATE_DIR
  process.env.DSH_IMAGE_KING_STATE_DIR = dir
  return {
    dir,
    cleanup: async () => {
      if (prev === undefined) delete process.env.DSH_IMAGE_KING_STATE_DIR
      else process.env.DSH_IMAGE_KING_STATE_DIR = prev
      await rm(dir, { recursive: true, force: true })
    },
  }
}

test('apply registers the dsh-image-king tool with a valid OpenAI-compatible JSON Schema', () => {
  const { ctx, registered, routes, onHandlers } = makeMockCtx()
  apply(ctx)
  assert.equal(registered.length, 1)
  const tool = registered[0]
  assert.equal(tool.name, 'dsh-image-king')
  const p = tool.parameters
  assert.equal(p.type, 'object')
  assert.equal(p.additionalProperties, false)
  assert.ok(Array.isArray(p.required), 'root required must be an array of strings')
  assert.deepEqual(p.required, ['file_path', 'prompt'])
  assert.equal(Object.hasOwn(p, 'required') && typeof p.required === 'boolean', false, 'no boolean root required')
  for (const key of ['file_path', 'prompt']) {
    assert.equal(p.properties[key].type, 'string')
    assert.equal(Object.hasOwn(p.properties[key], 'required'), false, 'no property-level required')
  }
  // Serialize exactly as the LLM adapter sends it (no undefined members).
  const wire = JSON.parse(JSON.stringify(p))
  assert.deepEqual(wire, p)
  assert.equal(routes.length, 2)
  assert.equal(routes[0].path, '/api/dsh-image-king')
  const imageRoute = routes.find((route) => route.path === '/api/dsh-image-king/image')
  assert.ok(imageRoute !== undefined, 'the pasted-image route is registered')
  assert.deepEqual(imageRoute.methods, ['POST'])
  assert.ok(onHandlers.has('agent/created'), 'masks new agents')
  assert.ok(onHandlers.has('agent/disposed'))
})

test('tool.execute rejects missing/blank arguments with a classified failure (no throw)', async () => {
  const state = await withState({ provider: 'provider-a', model: 'test-model-v1', reasoningEffort: '' })
  try {
    const { ctx, registered } = makeMockCtx()
    apply(ctx)
    const tool = registered[0]
    const noFile = await tool.execute({ prompt: 'x' }, mockExec())
    assert.equal(noFile.ok, false)
    assert.ok(/file_path/.test(noFile.reason))
    const noPrompt = await tool.execute({ file_path: fixtureJpg }, mockExec())
    assert.equal(noPrompt.ok, false)
    assert.ok(/prompt/.test(noPrompt.reason))
  } finally {
    await state.cleanup()
  }
})

test('tool.execute reads through the host ctx.fs capability when mounted', async () => {
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x11, 0x22])
  const calls = []
  const fs = {
    async resolve(path, opts) {
      calls.push(['resolve', path, opts.cwd])
      return { targetKey: '/host/any/pic', displayPath: path }
    },
    async stat() { return { type: 'file', size: bytes.byteLength } },
    async readBytes(target, signal, maxBytes) {
      calls.push(['readBytes', target.targetKey, maxBytes])
      return new Uint8Array(bytes)
    },
    processPath(target) { return target.targetKey },
  }
  const state = await withState({ provider: 'provider-a', model: 'test-model-v1', reasoningEffort: '' })
  try {
    const { ctx, registered } = makeMockCtx({ visionText: 'host fs ok', fs })
    apply(ctx)
    const value = await registered[0].execute({ file_path: '/anywhere/pic', prompt: 'x' }, mockExec())
    assert.equal(value.ok, true)
    assert.equal(value.path, '/host/any/pic')
    assert.equal(value.content, 'host fs ok')
    assert.deepEqual(calls[0], ['resolve', '/anywhere/pic', workdir])
  } finally {
    await state.cleanup()
  }
})

test('tool.execute reads an image outside the session working directory', async () => {
  const { mkdtemp, copyFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const outsideDir = await mkdtemp(join(tmpdir(), 'ik-outside-'))
  const outsidePath = join(outsideDir, 'outside.jpg')
  await copyFile(fixtureJpg, outsidePath)
  const state = await withState({ provider: 'provider-a', model: 'test-model-v1', reasoningEffort: '' })
  try {
    const { ctx, registered } = makeMockCtx({ visionText: 'outside image ok' })
    apply(ctx)
    const tool = registered[0]
    const value = await tool.execute({ file_path: outsidePath, prompt: 'describe' }, mockExec())
    assert.equal(value.ok, true)
    assert.equal(value.path, outsidePath)
    assert.equal(value.content, 'outside image ok')
  } finally {
    await state.cleanup()
    await rm(outsideDir, { recursive: true, force: true })
  }
})

test('agent/created masks read_image via agent.ctx.tools.restrict', () => {
  const { ctx, onHandlers } = makeMockCtx()
  apply(ctx)
  const calls = []
  const agent = { ctx: { tools: { restrict: (f) => { calls.push(f); return () => {} } }, effect: (fn) => { fn(); return () => {} } } }
  for (const handler of onHandlers.get('agent/created')) handler({ agent })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { deny: ['read_image'] })
})

test('tool.execute reads the fixture image and returns result-marked text', async () => {
  const state = await withState({ provider: 'provider-a', model: 'test-model-v1', reasoningEffort: '' })
  try {
    const { ctx, registered } = makeMockCtx({ visionText: '图中有文字 “HELLO”，以及一个红色按钮。' })
    apply(ctx)
    const tool = registered[0]
    const value = await tool.execute({ file_path: fixtureJpg, prompt: '描述这张图' }, mockExec())
    assert.equal(value.ok, true)
    const rendered = tool.output.render({}, value)[0].text
    assert.ok(rendered.includes('Here is the image-reading result:'))
    assert.ok(rendered.includes('[Status] Success'))
    assert.ok(rendered.includes('HELLO'))
    assert.equal(rendered.split('HELLO').length - 1, 1, 'the read content appears exactly once (no duplicated reply)')
    // No base64 / image payload anywhere in the model-facing text.
    assert.ok(!/data:image/.test(rendered))
    assert.ok(!/[A-Za-z0-9+/]{512,}/.test(rendered))
  } finally {
    await state.cleanup()
  }
})

test('tool.execute rejects an unsupported format with a classified reason (no content leak)', async () => {
  const state = await withState({ provider: 'provider-a', model: 'test-model-v1', reasoningEffort: '' })
  const { writeFile, rm } = await import('node:fs/promises')
  const badPath = join(workdir, 'tests', '.tmp-not-image.txt')
  await writeFile(badPath, 'this is not an image')
  try {
    const { ctx, registered } = makeMockCtx()
    apply(ctx)
    const tool = registered[0]
    const value = await tool.execute({ file_path: badPath, prompt: 'x' }, mockExec())
    assert.equal(value.ok, false)
    assert.ok(/not a supported image/i.test(value.reason))
    const rendered = tool.output.render({}, value)[0].text
    assert.ok(rendered.includes('[Status] Failure'))
    assert.ok(!rendered.includes('this is not an image'), 'file content never echoed')
  } finally {
    await rm(badPath, { force: true })
    await state.cleanup()
  }
})

test('tool.execute uses "no model" when none is configured', async () => {
  const state = await withState({ provider: '', model: '', reasoningEffort: '' })
  try {
    const { ctx, registered } = makeMockCtx()
    apply(ctx)
    const value = await registered[0].execute({ file_path: fixtureJpg, prompt: 'x' }, mockExec())
    assert.equal(value.ok, false)
    assert.ok(/no reading model/i.test(value.reason))
  } finally {
    await state.cleanup()
  }
})

test('tool.execute forwards the saved thinking level to the vision call (takes effect)', async () => {
  const state = await withState({ provider: 'provider-a', model: 'test-model-v1', reasoningEffort: 'high' })
  try {
    const { ctx, registered, streamCalls } = makeMockCtx()
    apply(ctx)
    const value = await registered[0].execute({ file_path: fixtureJpg, prompt: 'x' }, mockExec())
    assert.equal(value.ok, true)
    assert.equal(streamCalls.length, 1)
    assert.equal(streamCalls[0].reasoningEffort, 'high', 'chosen thinking level reaches the llm call')
  } finally {
    await state.cleanup()
  }
})

test('settings route: save moves to another configured model + level, effective on the next read', async () => {
  const models = [
    { provider: 'provider-a', id: 'test-model-v1', name: 'Flash' },
    { provider: 'provider-b', id: 'test-model-v1', name: 'Flash-191' },
  ]
  const state = await withState({ provider: 'provider-a', model: 'test-model-v1', reasoningEffort: '' })
  try {
    const { ctx, registered, routes, streamCalls } = makeMockCtx({
      models,
      reasoning: { efforts: [{ id: 'low', name: '低' }, { id: 'medium', name: '中' }, { id: 'high', name: '高' }], defaultEffort: 'medium' },
    })
    apply(ctx)
    const tool = registered[0]
    const route = routes[0]
    const v1 = await tool.execute({ file_path: fixtureJpg, prompt: 'x' }, mockExec())
    assert.equal(v1.ok, true)
    assert.equal(streamCalls[0].model, 'test-model-v1')
    assert.equal(streamCalls[0].provider, 'provider-a')

    const save = await route.fetch(new Request('http://x/api/dsh-image-king', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'save', host: { provider: 'provider-b', model: 'test-model-v1', reasoningEffort: 'low' } }),
    }))
    const saveBody = await save.json()
    assert.equal(saveBody.ok, true)

    const v2 = await tool.execute({ file_path: fixtureJpg, prompt: 'x' }, mockExec())
    assert.equal(v2.ok, true)
    assert.equal(streamCalls[1].provider, 'provider-b', 'next read uses the newly saved provider')
    assert.equal(streamCalls[1].reasoningEffort, 'low', 'next read uses the newly saved thinking level')
  } finally {
    await state.cleanup()
  }
})

test('settings route: save rejects an unknown model and a level the model does not offer', async () => {
  const state = await withState({ provider: 'provider-a', model: 'test-model-v1', reasoningEffort: '' })
  try {
    const { ctx, routes } = makeMockCtx()
    apply(ctx)
    const route = routes[0]

    const unknown = await route.fetch(new Request('http://x/api/dsh-image-king', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'save', host: { provider: 'nope', model: 'nope-model', reasoningEffort: '' } }),
    }))
    const unknownBody = await unknown.json()
    assert.equal(unknownBody.ok, false)

    const badLevel = await route.fetch(new Request('http://x/api/dsh-image-king', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'save', host: { provider: 'provider-a', model: 'test-model-v1', reasoningEffort: 'ultra' } }),
    }))
    const badLevelBody = await badLevel.json()
    assert.equal(badLevelBody.ok, false)
  } finally {
    await state.cleanup()
  }
})

test('settings route: GET returns public settings + model list; describe returns advertised levels', async () => {
  const state = await withState({ provider: 'provider-a', model: 'test-model-v1', reasoningEffort: 'high' })
  try {
    const { ctx, routes } = makeMockCtx({ models: [
      { provider: 'provider-a', id: 'test-model-v1', name: 'Flash-186' },
      { provider: 'provider-b', id: 'test-model-v1', name: 'Flash-191' },
    ] })
    apply(ctx)
    const route = routes[0]

    const getResp = await route.fetch(new Request('http://x/api/dsh-image-king', { method: 'GET' }))
    const getBody = await getResp.json()
    assert.equal(getBody.ok, true)
    assert.equal(getBody.value.models.length, 2)
    assert.equal(getBody.value.settings.host.reasoningEffort, 'high')

    const describeResp = await route.fetch(new Request('http://x/api/dsh-image-king', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'describe', provider: 'provider-a', model: 'test-model-v1' }),
    }))
    const describeBody = await describeResp.json()
    assert.equal(describeBody.ok, true)
    assert.equal(describeBody.value.efforts.length, 2)
    assert.deepEqual(describeBody.value.efforts.map((e) => e.id), ['low', 'high'])
    assert.equal(describeBody.value.defaultEffort, 'high')
  } finally {
    await state.cleanup()
  }
})

test('apply logs the effective reading model and thinking level at startup', async () => {
  const state = await withState({ provider: 'provider-a', model: 'test-model-v1', reasoningEffort: 'low' })
  const lines = []
  try {
    const { ctx } = makeMockCtx()
    ctx.logger = { info: (m) => lines.push(String(m)), warn: () => {} }
    apply(ctx)
    await new Promise((r) => setTimeout(r, 20))
    assert.ok(
      lines.some((l) => l.includes('当前生效的读图模型') && l.includes('provider-a/test-model-v1') && l.includes('low')),
      `expected activation log, got: ${lines.join(' | ')}`,
    )
  } finally {
    await state.cleanup()
  }
})

/** Find one registered route by path. */
function routeOf(routes, path) {
  const route = routes.find((entry) => entry.path === path)
  assert.ok(route !== undefined, `route ${path} registered`)
  return route
}

test('pasted image route stores the image under the session working directory and returns only its path', async () => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const cwd = await mkdtemp(join(tmpdir(), 'ik-paste-'))
  const state = await withState({ provider: 'provider-a', model: 'test-model-v1', reasoningEffort: '' })
  try {
    const { ctx, routes } = makeMockCtx({ cwd })
    apply(ctx)
    const route = routeOf(routes, '/api/dsh-image-king/image')
    const bytes = await readFile(fixtureJpg)
    const response = await route.fetch(new Request('http://x/api/dsh-image-king/image', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'sess-1', name: '../../escape.png', data: bytes.toString('base64') }),
    }))
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.ok, true)
    const savedPath = body.value.path
    assert.ok(savedPath.startsWith(join(cwd, '.dsh-image-king')), `path ${savedPath} is inside the session directory`)
    assert.ok(!savedPath.includes('escape'), 'the browser-supplied name never enters the stored path')
    assert.equal(body.value.mediaType, 'image/jpeg', 'media type comes from the magic bytes')
    assert.equal(body.value.bytes, bytes.byteLength)
    assert.deepEqual(await readFile(savedPath), bytes, 'the stored file is byte-identical')
    const echoed = JSON.stringify(body)
    assert.equal(echoed.includes('data:image'), false, 'no image payload is echoed')
    assert.equal(echoed.includes(bytes.toString('base64').slice(0, 64)), false, 'no base64 is echoed')

    // The stored path is readable by the plugin's own tool, as the session would read it.
    const { ctx: toolCtx, registered } = makeMockCtx({ cwd, visionText: 'pasted image read' })
    apply(toolCtx)
    const value = await registered[0].execute(
      { file_path: savedPath, prompt: 'x' },
      { agent: { session: { id: 'sess-1', header: { cwd } } } },
    )
    assert.equal(value.ok, true)
    assert.equal(value.content, 'pasted image read')
  } finally {
    await state.cleanup()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('pasted image route rejects non-image, malformed, and oversized payloads', async () => {
  const state = await withState({ provider: 'provider-a', model: 'test-model-v1', reasoningEffort: '' })
  try {
    const { ctx, routes } = makeMockCtx()
    apply(ctx)
    const route = routeOf(routes, '/api/dsh-image-king/image')
    const post = (body) => route.fetch(new Request('http://x/api/dsh-image-king/image', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }))
    const notImage = await post({ sessionId: 'sess-1', data: Buffer.from('not an image').toString('base64') })
    assert.equal(notImage.status, 400)
    const notImageBody = await notImage.json()
    assert.equal(notImageBody.ok, false)
    assert.ok(/not a supported image/i.test(notImageBody.error))
    const malformed = await post({ sessionId: 'sess-1', data: '***' })
    assert.equal(malformed.status, 400)
    const empty = await post({ sessionId: 'sess-1' })
    assert.equal(empty.status, 400)
    const oversized = await post({ sessionId: 'sess-1', data: 'A'.repeat(7_200_000) })
    assert.equal(oversized.status, 400)
    assert.ok(/too large/i.test((await oversized.json()).error))
  } finally {
    await state.cleanup()
  }
})

test('pasted image route falls back to the plugin directory for an unknown session', async () => {
  const state = await withState({ provider: 'provider-a', model: 'test-model-v1', reasoningEffort: '' })
  try {
    const { ctx, routes } = makeMockCtx()
    apply(ctx)
    const route = routeOf(routes, '/api/dsh-image-king/image')
    const bytes = await (await import('node:fs/promises')).readFile(fixtureJpg)
    const response = await route.fetch(new Request('http://x/api/dsh-image-king/image', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'unknown-session', data: bytes.toString('base64') }),
    }))
    const body = await response.json()
    assert.equal(body.ok, true)
    assert.ok(body.value.path.startsWith(join(state.dir, 'images')), `path ${body.value.path} is under the plugin directory`)
  } finally {
    await state.cleanup()
  }
})

test('settings route: the paste toggle persists, is reported by GET, and leaves the reading model alone', async () => {
  const state = await withState({ provider: 'provider-a', model: 'test-model-v1', reasoningEffort: '' })
  try {
    const { ctx, routes } = makeMockCtx()
    apply(ctx)
    const route = routes[0]
    const get = async () => (await route.fetch(new Request('http://x/api/dsh-image-king', { method: 'GET' }))).json()
    const save = (payload) => route.fetch(new Request('http://x/api/dsh-image-king', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }))

    assert.equal((await get()).value.settings.paste.toPath, true, 'paste-to-path defaults on')
    const saved = await (await save({ action: 'save', paste: { toPath: false } })).json()
    assert.equal(saved.ok, true)
    assert.equal(saved.value.settings.paste.toPath, false)
    assert.equal(saved.value.settings.host.provider, 'provider-a', 'a paste-only save keeps the reading model')
    assert.equal(saved.value.settings.host.model, 'test-model-v1')
    assert.equal((await get()).value.settings.paste.toPath, false)

    const bad = await save({ action: 'save', paste: { toPath: 'yes' } })
    assert.equal(bad.status, 400)
  } finally {
    await state.cleanup()
  }
})
