/**
 * Local unit tests for dsh-image-king core logic. Run with:
 *   node --test tests/test-core.mjs
 *
 * These import ONLY the plugin's own modules. They do not contact any model,
 * do not call the host, and never print image bytes: the image test reports
 * metadata (media type, byte count) only. Vision transports are exercised with
 * fakes so timeout/retry/concurrency/serialization/empty/large-text behavior is
 * verified without a real request.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { mkdtemp, writeFile, symlink, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'

import { redact, redactError } from '../lib/core/redact.js'
import { readImageFile, sniffMediaType, ImageFileError, IMAGE_FILE_ERROR } from '../lib/core/image-file.js'
import { createVisionRunner, VisionError } from '../lib/core/vision.js'
import { decodeImageBase64, savePastedImage, PastedImageError } from '../lib/core/pasted-image.js'

const here = dirname(fileURLToPath(import.meta.url))
const workdir = join(here, '..')

test('redact removes data URLs, long base64, auth headers, keys, JWTs', () => {
  const b64 = 'A'.repeat(400)
  const input = `prefix data:image/png;base64,${b64} suffix Authorization: Bearer sk-abcdef123456 token=ghp_1234567890abcdef eyJhbGciOi.eyJzdWIiOiIx.c2lnbmF0dXJl`
  const out = redact(input)
  assert.ok(!out.includes('data:image'), 'data url removed')
  assert.ok(!out.includes('A'.repeat(200)), 'long base64 removed')
  assert.ok(!/Bearer\s+sk-/.test(out), 'bearer removed')
  assert.ok(!out.includes('eyJhbGciOi'), 'jwt removed')
})

test('redact caps length with a note', () => {
  // Prose characters that are not base64-looking, so only the length cap applies.
  const out = redact('测'.repeat(5000))
  assert.ok(out.includes('truncated'))
  assert.ok(out.length < 5000)
})

test('sniffMediaType detects png/jpeg/gif/webp magic', () => {
  assert.equal(sniffMediaType(new Uint8Array([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a])), 'image/png')
  assert.equal(sniffMediaType(new Uint8Array([0xff,0xd8,0xff,0xe0])), 'image/jpeg')
  assert.equal(sniffMediaType(new TextEncoder().encode('GIF89a....')), 'image/gif')
  assert.equal(sniffMediaType(new Uint8Array([0x52,0x49,0x46,0x46,0,0,0,0,0x57,0x45,0x42,0x50])), 'image/webp')
  assert.equal(sniffMediaType(new TextEncoder().encode('not an image')), undefined)
})

test('readImageFile reads a real jpg and reports metadata only', async () => {
  // The repository ships no test images; generate a synthetic JPEG fixture.
  const tmp = await mkdtemp(join(tmpdir(), 'ik-fixture-'))
  const jpg = join(tmp, 'sample.jpg')
  await writeFile(jpg, Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2048, 7)]))
  const file = await readImageFile({ filePath: jpg, cwd: tmp, maxBytes: 5 * 1024 * 1024 })
  assert.equal(file.mediaType, 'image/jpeg')
  assert.ok(file.bytes > 1000)
  // Never assert on content; just that we got bytes and a canonical path.
  assert.ok(file.path.endsWith('sample.jpg'))
  await rm(tmp, { recursive: true, force: true })
})

test('readImageFile classifies missing / non-image / directory', async () => {
  await assert.rejects(
    () => readImageFile({ filePath: 'nope.jpg', cwd: workdir, maxBytes: 5e6 }),
    (e) => e instanceof ImageFileError && e.reason === IMAGE_FILE_ERROR.NOT_FOUND)

  const tmp = await mkdtemp(join(tmpdir(), 'ik-'))
  const txt = join(tmp, 'a.txt')
  await writeFile(txt, 'hello')
  await assert.rejects(
    () => readImageFile({ filePath: txt, cwd: tmp, maxBytes: 5e6 }),
    (e) => e instanceof ImageFileError && e.reason === IMAGE_FILE_ERROR.NOT_IMAGE)

  await assert.rejects(
    () => readImageFile({ filePath: tmp, cwd: tmp, maxBytes: 5e6 }),
    (e) => e instanceof ImageFileError && e.reason === IMAGE_FILE_ERROR.NOT_IMAGE ||
      e.reason === IMAGE_FILE_ERROR.NOT_REGULAR)
})

test('readImageFile reads images outside the working directory (absolute and symlink)', async () => {
  const outside = join(await mkdtemp(join(tmpdir(), 'ikout-')), 'x.jpg')
  await writeFile(outside, Buffer.from([0xff, 0xd8, 0xff, 0x00]))
  const direct = await readImageFile({ filePath: outside, cwd: workdir, maxBytes: 5e6 })
  assert.equal(direct.mediaType, 'image/jpeg')
  assert.equal(direct.path, outside)

  const tmp = await mkdtemp(join(tmpdir(), 'iklink-'))
  const link = join(tmp, 'link.jpg')
  await symlink(outside, link)
  const viaLink = await readImageFile({ filePath: link, cwd: tmp, maxBytes: 5e6 })
  assert.equal(viaLink.mediaType, 'image/jpeg')
  assert.equal(viaLink.path, outside)
})

test('readImageFile detects an extension-less image by magic bytes', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'iknoext-'))
  const png = join(tmp, 'picture')
  await writeFile(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]))
  const file = await readImageFile({ filePath: png, cwd: tmp, maxBytes: 5e6 })
  assert.equal(file.mediaType, 'image/png')
})

test('readImageFile refuses a file over the byte cap', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'ikbig-'))
  const big = join(tmp, 'big.jpg')
  await writeFile(big, Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(2048, 1)]))
  await assert.rejects(
    () => readImageFile({ filePath: big, cwd: tmp, maxBytes: 1024 }),
    (e) => e instanceof ImageFileError && e.reason === IMAGE_FILE_ERROR.TOO_LARGE)
})

test('readImageFile uses the host ctx.fs capability when provided', async () => {
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x11, 0x22])
  const calls = []
  const fs = {
    async resolve(path, opts) {
      calls.push(['resolve', path, opts.cwd])
      return { targetKey: '/remote/pic', displayPath: path }
    },
    async stat(target) {
      calls.push(['stat', target.targetKey])
      return { type: 'file', size: bytes.byteLength }
    },
    async readBytes(target, signal, maxBytes) {
      calls.push(['readBytes', target.targetKey, maxBytes])
      return new Uint8Array(bytes)
    },
    processPath(target) { return target.targetKey },
  }
  const file = await readImageFile({ filePath: 'pic', cwd: '/session/cwd', maxBytes: 1024, fs })
  assert.equal(file.mediaType, 'image/jpeg')
  assert.equal(file.path, '/remote/pic')
  assert.equal(file.bytes, bytes.byteLength)
  assert.deepEqual(calls[0], ['resolve', 'pic', '/session/cwd'])
  assert.deepEqual(calls[2], ['readBytes', '/remote/pic', 1024])
})

function fakeLlm(text) {
  return {
    stream({ signal }) {
      return (async function* () {
        for (const ch of [text.slice(0, 2), text.slice(2)]) yield { type: 'text-delta', index: 0, text: ch }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
}

test('vision runner returns host-transport text', async () => {
  const runner = createVisionRunner({ llm: fakeLlm('图片里有一只猫。') })
  const res = await runner.run({ sessionId: 's1', target: { kind: 'host', provider: 'p', model: 'm' }, hostMessages: [{}] })
  assert.equal(res.text, '图片里有一只猫。')
})

/**
 * A protocol-complete fake adapter: streams the text through `text-delta`
 * fragments AND ends the block with `block-end` carrying the fully-assembled
 * text — exactly what the DSH StreamChunk contract specifies and what real
 * adapters emit. This is the shape that used to trigger the double-return bug.
 */
function protocolFakeLlm(text) {
  let calls = 0
  return {
    streamCalls: () => calls,
    stream() {
      calls += 1
      return (async function* () {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: text.slice(0, 2) }
        yield { type: 'text-delta', index: 0, text: text.slice(2) }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
}

test('vision runner does NOT duplicate text when the adapter ends the block (block-end replaces deltas)', async () => {
  const llm = protocolFakeLlm('图片里有一只猫。')
  const runner = createVisionRunner({ llm })
  const res = await runner.run({ sessionId: 's6', target: { kind: 'host', provider: 'p', model: 'm' }, hostMessages: [{}] })
  assert.equal(res.text, '图片里有一只猫。', 'the reply is returned exactly once')
  assert.equal(res.text.split('图片里有一只猫。').length - 1, 1, 'no duplicated copy')
  assert.equal(llm.streamCalls(), 1, 'still exactly one vision request per read')
})

test('vision runner falls back to block-end text when no text-delta fragments arrive', async () => {
  const llm = {
    stream() {
      return (async function* () {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '只有 block-end' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const runner = createVisionRunner({ llm })
  const res = await runner.run({ sessionId: 's7', target: { kind: 'host', provider: 'p', model: 'm' }, hostMessages: [{}] })
  assert.equal(res.text, '只有 block-end')
})

test('vision runner assembles interleaved text blocks by index without duplication', async () => {
  const llm = {
    stream() {
      return (async function* () {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-start', index: 1, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: '第一' }
        yield { type: 'text-delta', index: 1, text: '第二' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '第一段' } }
        yield { type: 'text-delta', index: 0, text: '尾' }
        yield { type: 'block-end', index: 1, block: { type: 'text', text: '第二段' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const runner = createVisionRunner({ llm })
  const res = await runner.run({ sessionId: 's8', target: { kind: 'host', provider: 'p', model: 'm' }, hostMessages: [{}] })
  assert.equal(res.text, '第一段第二段')
})

/** A fake llm whose single stream first fails with a rate-limit finish, then succeeds. */
function flakyRateLimitLlm(text) {
  let calls = 0
  return {
    calls: () => calls,
    stream() {
      calls += 1
      const n = calls
      return (async function* () {
        if (n === 1) {
          yield { type: 'finish', reason: { kind: 'error', failure: { message: 'rate limited', code: 'RATE_LIMIT', status: 429 } } }
          return
        }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
}

test('vision runner retries once on a rate-limit failure then succeeds (host transport)', async () => {
  const llm = flakyRateLimitLlm('ok-text')
  const runner = createVisionRunner({ llm })
  const res = await runner.run({
    sessionId: 's2',
    target: { kind: 'host', provider: 'p', model: 'm', reasoningEffort: '' },
    hostMessages: [{}],
  })
  assert.equal(res.text, 'ok-text')
  assert.equal(res.retried, true)
  assert.equal(llm.calls(), 2)
})

test('vision runner retries once on 5xx then reports the failure (host transport)', async () => {
  let calls = 0
  const llm = {
    stream() {
      calls += 1
      return (async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'boom', code: 'SERVER', status: 500 } } }
      })()
    },
  }
  const runner = createVisionRunner({ llm })
  await assert.rejects(
    () => runner.run({ sessionId: 's3', target: { kind: 'host', provider: 'p', model: 'm' }, hostMessages: [{}] }),
    (e) => e instanceof VisionError && e.code === 'SERVER' && e.retried === true)
  assert.equal(calls, 2, 'one retry on 5xx')
})

test('vision runner dispatches the chosen thinking level through prepareCall (takes effect)', async () => {
  const seen = {}
  const llm = {
    async prepareCall(config) {
      seen.prepareConfig = config
      return {
        // A realistic prepared config can carry more than provider/model/effort.
        config: { provider: config.provider, model: config.model, reasoningEffort: 'high', maxTokens: 1024 },
        stream(options) {
          seen.dispatch = options
          return (async function* () {
            yield { type: 'text-delta', index: 0, text: 'ok' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }
    },
  }
  const runner = createVisionRunner({ llm })
  const res = await runner.run({
    sessionId: 'sc',
    target: { kind: 'host', provider: 'p', model: 'm', reasoningEffort: 'high' },
    hostMessages: [{}],
  })
  assert.equal(res.text, 'ok')
  assert.equal(seen.prepareConfig.reasoningEffort, 'high', 'selected level is resolved via prepareCall')
  // The dispatch carries the FULL materialized config (so a real runtime config-match guard passes).
  assert.equal(seen.dispatch.reasoningEffort, 'high', 'materialized level reaches adapter dispatch')
  assert.equal(seen.dispatch.maxTokens, 1024, 'other materialized config fields are preserved')
})

test('vision runner surfaces an unsupported thinking level as BAD_EFFORT without retry', async () => {
  let calls = 0
  const llm = {
    async prepareCall() {
      calls += 1
      const error = new Error('model does not support reasoning effort "xyz"')
      error.code = 'UNSUPPORTED_REASONING_EFFORT'
      throw error
    },
  }
  const runner = createVisionRunner({ llm })
  await assert.rejects(
    () => runner.run({ sessionId: 'sb', target: { kind: 'host', provider: 'p', model: 'm', reasoningEffort: 'xyz' }, hostMessages: [{}] }),
    (e) => e instanceof VisionError && e.code === 'BAD_EFFORT')
  assert.equal(calls, 1, 'a stale level is not retried')
})

test('vision runner treats empty reply as failure and does not silently pass', async () => {
  const runner = createVisionRunner({ llm: fakeLlm('') })
  await assert.rejects(
    () => runner.run({ sessionId: 's4', target: { kind: 'host', provider: 'p', model: 'm' }, hostMessages: [{}] }),
    (e) => e instanceof VisionError && (e.code === 'EMPTY' || e.code === 'UNKNOWN'))
})

test('vision runner runs calls concurrently with no same-session or global limit', async () => {
  let active = 0
  let maxActive = 0
  const order = []
  const llm = {
    stream({ signal }) {
      return (async function* () {
        active += 1; maxActive = Math.max(maxActive, active)
        order.push('start')
        await new Promise((r) => setTimeout(r, 30))
        active -= 1
        order.push('end')
        yield { type: 'text-delta', index: 0, text: 'x' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const runner = createVisionRunner({ llm })
  const mk = () => runner.run({ target: { kind: 'host', provider: 'p', model: 'm' }, hostMessages: [{}] })
  // Two identical (same-session) calls must overlap now — no serial chain.
  await Promise.all([mk(), mk()])
  assert.equal(maxActive, 2, 'same-session calls run concurrently')
  // More calls: no global cap, so all four run concurrently.
  maxActive = 0
  await Promise.all([mk(), mk(), mk(), mk()])
  assert.equal(maxActive, 4, `no global cap, saw ${maxActive}`)
})

test('vision runner flags large text without truncating', async () => {
  const big = 'Z'.repeat(120000)
  const runner = createVisionRunner({ llm: fakeLlm(big) })
  const res = await runner.run({ sessionId: 's5', target: { kind: 'host', provider: 'p', model: 'm' }, hostMessages: [{}] })
  assert.equal(res.text.length, 120000, 'not truncated')
  assert.ok(typeof res.lengthNote === 'string' && res.lengthNote.includes('120000'))
})

test('decodeImageBase64 accepts plain base64 and a data URL, rejects malformed payloads', () => {
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
  const encoded = bytes.toString('base64')
  assert.deepEqual(Buffer.from(decodeImageBase64(encoded)), bytes)
  assert.deepEqual(Buffer.from(decodeImageBase64(`data:image/png;base64,${encoded}`)), bytes)
  assert.deepEqual(Buffer.from(decodeImageBase64(` ${encoded}\n`)), bytes)
  assert.throws(() => decodeImageBase64('***'), PastedImageError)
  assert.throws(() => decodeImageBase64(''), PastedImageError)
  assert.throws(() => decodeImageBase64(undefined), PastedImageError)
  assert.throws(() => decodeImageBase64('A'.repeat(7_200_000)), /too large/i)
})

test('savePastedImage writes one private file whose type comes from the magic bytes', async () => {
  const { mkdtemp, readFile, stat, rm } = await import('node:fs/promises')
  const dir = await mkdtemp(join(tmpdir(), 'ik-pasted-'))
  try {
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 3)])
    const saved = await savePastedImage({ bytes: new Uint8Array(jpeg), directory: join(dir, 'nested') })
    assert.equal(saved.mediaType, 'image/jpeg')
    assert.equal(saved.bytes, jpeg.byteLength)
    assert.ok(saved.path.endsWith('.jpg'), `expected a .jpg file, got ${saved.path}`)
    assert.deepEqual(await readFile(saved.path), jpeg)
    const info = await stat(saved.path)
    assert.equal(info.mode & 0o777, 0o600, 'the stored image is private to the user')
    await assert.rejects(
      () => savePastedImage({ bytes: new Uint8Array(Buffer.from('not an image')), directory: dir }),
      /not a supported image/i,
    )
    await assert.rejects(() => savePastedImage({ bytes: new Uint8Array(0), directory: dir }), /empty/i)
    await assert.rejects(() => savePastedImage({ bytes: new Uint8Array(jpeg), directory: '' }), /directory/i)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
