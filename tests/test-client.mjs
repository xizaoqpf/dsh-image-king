/**
 * Browser-half smoke tests: load `client.js` into a fake page (a minimal React
 * hook runtime, a fake document, and a fake fetch) and drive the composer
 * paste path. These exercise the plugin's own browser module only; no DSH
 * client package, no real browser, and no real network request is involved.
 *
 * Run: node --test tests/test-client.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { readFile } from 'node:fs/promises'

const here = dirname(fileURLToPath(import.meta.url))
const source = await readFile(join(here, '..', 'client.js'), 'utf8')

/** A minimal React hook runtime: one render, effects run on mount. */
function createFakeReact() {
  const hooks = []
  let index = 0
  const effects = []
  const React = {
    Fragment: 'fragment',
    createElement(type, props, ...children) {
      const merged = { ...(props ?? {}) }
      if (children.length === 1) merged.children = children[0]
      else if (children.length > 1) merged.children = children
      return { type, props: merged }
    },
    useRef(initial) {
      const i = index++
      if (!(i in hooks)) hooks[i] = { current: initial }
      return hooks[i]
    },
    useState(initial) {
      const i = index++
      if (!(i in hooks)) hooks[i] = initial
      return [hooks[i], (value) => { hooks[i] = typeof value === 'function' ? value(hooks[i]) : value }]
    },
    useCallback(fn) {
      index += 1
      return fn
    },
    useEffect(fn) {
      index += 1
      effects.push(fn)
    },
  }
  return {
    React,
    reset() { index = 0; effects.length = 0 },
    render(component, props) {
      this.reset()
      const tree = component(props)
      for (const effect of effects) effect()
      return tree
    },
  }
}

/**
 * Load one fresh instance of the browser plugin.
 * @param {{ pasteToPath?: boolean, path?: string, uploadError?: string }} options - settings the fake Host answers with.
 */
function loadClient(options = {}) {
  const { pasteToPath = true, path = '/abs/saved.png', uploadError } = options
  const fakeReact = createFakeReact()
  const document = {
    activeElement: null,
    listeners: [],
    addEventListener(type, listener, capture) { this.listeners.push({ type, listener, capture }) },
    removeEventListener(type, listener, capture) {
      this.listeners = this.listeners.filter((entry) => !(entry.type === type && entry.listener === listener && entry.capture === capture))
    },
    listenerOf(type) { return this.listeners.find((entry) => entry.type === type)?.listener },
  }
  const calls = { uploads: [], fetches: [] }
  const fetch = async (url, init) => {
    calls.fetches.push({ url, init })
    if (url === '/api/dsh-image-king') {
      return { status: 200, json: async () => ({ ok: true, value: { settings: { paste: { toPath: pasteToPath } }, models: [] } }) }
    }
    if (url === '/api/dsh-image-king/image') {
      calls.uploads.push(JSON.parse(String(init.body)))
      if (uploadError !== undefined) {
        return { status: 400, json: async () => ({ ok: false, code: 'invalid-image', error: uploadError }) }
      }
      return { status: 200, json: async () => ({ ok: true, value: { path, mediaType: 'image/png', bytes: 8 } }) }
    }
    throw new Error(`unexpected fetch: ${String(url)}`)
  }
  class FakeFileReader {
    readAsDataURL(file) {
      this.result = `data:image/png;base64,${file.base64}`
      this.onload?.()
    }
  }
  let loaded
  const window = { __ModuleLoader__: { load(spec) { loaded = spec } } }
  // eslint-disable-next-line no-new-func -- the browser module is a plain script body.
  new Function('window', 'document', 'fetch', 'FileReader', source)(window, document, fetch, FakeFileReader)
  assert.ok(loaded !== undefined, 'the browser module registers itself')
  assert.equal(loaded.id, 'dsh-image-king')

  const plugin = loaded.factory((name) => {
    if (name === 'react') return fakeReact.React
    throw new Error(`unexpected require: ${name}`)
  })

  const registrations = []
  const ctx = {
    effect(fn) {
      const dispose = fn()
      return () => { if (typeof dispose === 'function') dispose() }
    },
    locale: {
      register: () => () => {},
      bind: () => (key, params) => {
        if (key === 'insertedPath') return `[Image saved as ${String(params?.path)}; read it with dsh-image-king]`
        return key
      },
    },
    slots: {
      inject(_name, fn) { fn(); return () => {} },
      register(opts, component) {
        registrations.push({ opts, component })
        return () => {}
      },
    },
  }
  plugin.apply(ctx)
  return { plugin, registrations, document, calls, fakeReact, ctx }
}

/** A fake composer: a button inside a card that also holds one contenteditable editor. */
function fakeComposer() {
  const editor = { isContentEditable: true, nodeType: 1, querySelector: () => null, parentElement: null }
  editor.closest = () => editor
  const button = { nodeType: 1, parentElement: null, querySelector: () => null }
  const card = {
    nodeType: 1,
    parentElement: null,
    contains: (node) => node === editor || node === button,
    querySelector: (selector) => (selector === '[contenteditable="true"]' ? editor : null),
  }
  button.parentElement = card
  return { editor, button, card }
}

/** Build one paste event whose clipboard carries image files. */
function pasteEvent(files, path) {
  const flags = { prevented: false, stopped: false, immediate: false }
  const event = {
    defaultPrevented: false,
    clipboardData: {
      items: files.map((file) => ({ kind: 'file', getAsFile: () => file })),
    },
    composedPath: () => path,
    preventDefault() { flags.prevented = true },
    stopPropagation() { flags.stopped = true },
    stopImmediatePropagation() { flags.immediate = true },
  }
  return { event, flags }
}

const flush = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

/** Children of one fake element, as a flat array. */
function childrenOf(tree) {
  const raw = tree?.props?.children
  if (raw === undefined || raw === null) return []
  return Array.isArray(raw) ? raw : [raw]
}

/** Render a registered slot component, following function components one level at a time. */
function renderDeep(fakeReact, component, props) {
  let tree = fakeReact.render(component, props)
  for (let depth = 0; depth < 5 && typeof tree?.type === 'function'; depth += 1) {
    tree = fakeReact.render(tree.type, tree.props)
  }
  return tree
}

/** Mount the composer toolbar entry and return its input actions recorder. */
function mountComposer({ registrations, fakeReact, sessionId = 'sess-1' }) {
  const entry = registrations.find((r) => r.opts.name === 'conversation.input.right')
  assert.ok(entry !== undefined, 'the composer toolbar entry is registered')
  assert.equal(entry.opts.id, 'dsh-image-king')
  const inserted = []
  const notices = []
  const actions = {
    captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }),
    insertText: (text, span) => { inserted.push({ text, span }); return true },
    notify: (level, text) => { notices.push({ level, text }) },
  }
  const tree = renderDeep(fakeReact, entry.component, { sessionId, inputActions: actions })
  const button = childrenOf(tree).find((child) => child?.type === 'button')
  return { entry, actions, inserted, notices, tree, button }
}

test('client: the composer toolbar entry renders a picker button and registers its own files', () => {
  const { registrations, fakeReact } = loadClient()
  const entry = registrations.find((r) => r.opts.name === 'conversation.input.right')
  assert.ok(entry !== undefined)
  assert.equal(entry.opts.id, 'dsh-image-king')
  assert.equal(typeof entry.opts.order, 'number')
  const settings = registrations.find((r) => r.opts.name === 'settings.section')
  assert.ok(settings !== undefined, 'the settings page is still registered')
  const tree = renderDeep(fakeReact, entry.component, {
    sessionId: 'sess-1',
    inputActions: { captureInsertion: () => ({}), insertText: () => true, notify: () => {} },
  })
  const children = childrenOf(tree)
  const button = children.find((child) => child?.type === 'button')
  const input = children.find((child) => child?.type === 'input')
  assert.ok(button !== undefined, 'a toolbar button is rendered')
  assert.equal(button.props['aria-label'], 'pasteButton')
  assert.equal(input.props.type, 'file')
  assert.equal(input.props.accept, 'image/png,image/jpeg,image/webp,image/gif')
  assert.equal(input.props.multiple, true)
})

test('client: pasting an image into the composer saves it and inserts the path instead of an attachment', async () => {
  const { registrations, document, calls, fakeReact } = loadClient({ path: '/tmp/pasted/x.png' })
  await flush()
  const composer = fakeComposer()
  const mounted = mountComposer({ registrations, fakeReact })
  // The fake React assigned the button ref during render; point it at our composer.
  mounted.button.props.ref.current = composer.button
  const file = { type: 'image/png', name: 'shot.png', base64: 'iVBORw0KGgo=' }
  const { event, flags } = pasteEvent([file], [composer.editor])
  document.listenerOf('paste')(event)
  await flush()
  assert.equal(flags.prevented, true, 'the built-in paste handling is suppressed')
  assert.equal(flags.stopped, true)
  assert.equal(flags.immediate, true)
  assert.equal(calls.uploads.length, 1)
  assert.equal(calls.uploads[0].sessionId, 'sess-1')
  assert.equal(calls.uploads[0].data, 'iVBORw0KGgo=')
  assert.equal(mounted.inserted.length, 1)
  assert.ok(mounted.inserted[0].text.includes('/tmp/pasted/x.png'), 'the saved path is inserted')
  assert.ok(!/data:image|base64/.test(mounted.inserted[0].text), 'no image payload is inserted')
})

test('client: a text paste is left to the built-in composer', async () => {
  const { registrations, document, calls, fakeReact } = loadClient()
  await flush()
  const composer = fakeComposer()
  const mounted = mountComposer({ registrations, fakeReact })
  mounted.button.props.ref.current = composer.button
  const { event, flags } = pasteEvent([], [composer.editor])
  document.listenerOf('paste')(event)
  await flush()
  assert.equal(flags.prevented, false)
  assert.equal(calls.uploads.length, 0)
})

test('client: paste interception stays off when the Host setting turns it off', async () => {
  const { registrations, document, calls, fakeReact } = loadClient({ pasteToPath: false })
  await flush()
  const composer = fakeComposer()
  const mounted = mountComposer({ registrations, fakeReact })
  mounted.button.props.ref.current = composer.button
  const file = { type: 'image/png', name: 'shot.png', base64: 'iVBORw0KGgo=' }
  const { event, flags } = pasteEvent([file], [composer.editor])
  document.listenerOf('paste')(event)
  await flush()
  assert.equal(flags.prevented, false, 'the built-in image attachment behaviour is restored')
  assert.equal(calls.uploads.length, 0)
})

test('client: a paste into an unrelated text field is never intercepted', async () => {
  const { registrations, document, calls, fakeReact } = loadClient()
  await flush()
  const composer = fakeComposer()
  const mounted = mountComposer({ registrations, fakeReact })
  mounted.button.props.ref.current = composer.button
  const searchInput = { isContentEditable: false, nodeType: 1, closest: () => searchInput }
  const file = { type: 'image/png', name: 'shot.png', base64: 'iVBORw0KGgo=' }
  const { event, flags } = pasteEvent([file], [searchInput])
  document.listenerOf('paste')(event)
  await flush()
  assert.equal(flags.prevented, false)
  assert.equal(calls.uploads.length, 0)
})

test('client: an upload failure surfaces a notice and inserts nothing', async () => {
  const { registrations, document, fakeReact } = loadClient({ uploadError: 'Not a supported image' })
  await flush()
  const composer = fakeComposer()
  const mounted = mountComposer({ registrations, fakeReact })
  mounted.button.props.ref.current = composer.button
  const file = { type: 'image/png', name: 'shot.png', base64: 'iVBORw0KGgo=' }
  const { event } = pasteEvent([file], [composer.editor])
  document.listenerOf('paste')(event)
  await flush()
  assert.equal(mounted.inserted.length, 0, 'nothing is inserted when the save fails')
  assert.equal(mounted.notices.length, 1)
  assert.equal(mounted.notices[0].level, 'error')
  assert.ok(mounted.notices[0].text.includes('Not a supported image'), 'the failure reason is shown')
})
