/**
 * dsh-image-king — browser half.
 *
 * Two pieces of UI, both registered through the public Client surface:
 *
 *  - Settings → dsh-image-king: pick the reading model ONLY from the models
 *    already configured in this DSH, pick that model's thinking (reasoning)
 *    level, and choose whether a pasted image becomes a local file path.
 *  - The composer toolbar (`conversation.input.right`): a button that saves a
 *    picked image as a local file and inserts its path into the draft, plus a
 *    capture-phase paste handler that does the same for an image pasted into
 *    the composer. Either way the image is never attached to the prompt, so a
 *    text-only main model can send the message and the image never enters the
 *    model context; the main model then reads the path with `dsh-image-king`.
 *
 * The paste handler only runs while the plugin's Host half answers its settings
 * request (so an unavailable Host leaves the built-in composer untouched), and
 * the setting can turn it off from the settings page.
 *
 * The factory is a side-effect-free lazy module; all resources are registered
 * through ctx.effect / ctx.on so unmounting removes them. Styles use host theme
 * tokens (--dsw-alias-*) only.
 */
window.__ModuleLoader__.load({
  id: 'dsh-image-king',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'dsh-image-king'
    const ROUTE = '/api/dsh-image-king'
    const IMAGE_ROUTE = `${ROUTE}/image`
    const IMAGE_TYPES = 'image/png,image/jpeg,image/webp,image/gif'
    /** The controls that own their own paste, and the composer editor that does not. */
    const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])'

    const ZH = {
      nav: '读图模型',
      title: '读图模型设置',
      intro: '选择 dsh-image-king 读图时使用的视觉模型（仅可从本 DSH 已配置的模型中选择）及其思考级别。修改保存后，下一次读图立即生效，无需重启。',
      hostModel: '读图模型',
      hostHint: '从当前 DSH 已配置的模型中选择。',
      reasoning: '思考级别',
      reasoningHint: '选项由所选模型自身提供；选择“模型默认”则使用该模型的默认级别。',
      reasoningTip: '单纯的读图一般不需要复杂思考，建议将思考等级调至最低或关闭，可加快返回速度和省tokens。',
      reasoningDefault: '模型默认',
      reasoningLoading: '正在读取该模型可用的思考级别…',
      reasoningNone: '该模型未提供可选的思考级别（将使用模型默认行为）。',
      pasteToggle: '粘贴图片时保存为文件路径',
      pasteToggleHint: '开启后，在输入框粘贴图片会保存为本地文件，并把路径插入草稿，由 dsh-image-king 读图，图片不进入模型上下文（主模型不支持图片也能发送）。关闭则恢复内置行为：图片作为附件提交。',
      save: '保存',
      saving: '保存中…',
      saved: '已保存，下一次读图将使用新模型与思考级别。',
      loadError: '加载设置失败',
      saveError: '保存失败',
      noModels: '没有可用的已配置模型（请先在 DSH 模型设置中添加）',
      selectPlaceholder: '请选择一个模型',
      pasteButton: '图片转路径',
      pasteButtonHint: '选择图片，保存为本地文件并把路径插入输入框（图片不进入模型上下文）',
      insertedPath: '[图片已保存为 {path}，请用 dsh-image-king 读取]',
      insertFailed: '无法把图片路径插入输入框，请重试。',
      pasteFailed: '图片保存失败',
    }
    const EN = {
      nav: 'Vision model',
      title: 'Reading model',
      intro: 'Choose the vision model dsh-image-king uses to read images (only models already configured in this DSH) and its thinking level. A saved change applies to the next read — no restart.',
      hostModel: 'Reading model',
      hostHint: 'Pick from the models already configured in this DSH.',
      reasoning: 'Thinking level',
      reasoningHint: 'Options come from the selected model itself; “Model default” uses that model’s own default level.',
      reasoningTip: 'Plain image reading rarely needs heavy reasoning; set the thinking level to the lowest (or off) to speed up replies and save tokens.',
      reasoningDefault: 'Model default',
      reasoningLoading: 'Reading this model’s available thinking levels…',
      reasoningNone: 'This model offers no selectable thinking levels (its default behavior is used).',
      pasteToggle: 'Save pasted images as file paths',
      pasteToggleHint: 'When on, an image pasted into the composer is saved as a local file and its path is inserted into the draft for dsh-image-king to read — the image never enters the model context, and a text-only main model can send the message. Turn it off to restore the built-in behavior (the image is submitted as an attachment).',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved. The next read uses the new model and thinking level.',
      loadError: 'Failed to load settings',
      saveError: 'Save failed',
      noModels: 'No configured models available (add one in DSH Models first)',
      selectPlaceholder: 'Select a model',
      pasteButton: 'Image → path',
      pasteButtonHint: 'Pick an image, save it as a local file and insert its path into the composer (the image never enters the model context)',
      insertedPath: '[Image saved as {path}; read it with dsh-image-king]',
      insertFailed: 'Could not insert the image path into the composer; try again.',
      pasteFailed: 'Could not save the image',
    }

    const styles = {
      wrap: { boxSizing: 'border-box', height: '100%', overflowY: 'auto', padding: '28px 32px', color: 'var(--dsw-alias-label-primary)', fontSize: 13, lineHeight: 1.6 },
      inner: { maxWidth: 620, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 16 },
      h1: { fontSize: 16, fontWeight: 600, margin: 0 },
      intro: { color: 'var(--dsw-alias-label-secondary)' },
      card: { border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 10, padding: 16, display: 'flex', flexDirection: 'column', gap: 12 },
      row: { display: 'flex', flexDirection: 'column', gap: 6 },
      label: { fontWeight: 500 },
      hint: { color: 'var(--dsw-alias-label-tertiary)', fontSize: 12 },
      input: { height: 32, padding: '0 10px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)', font: 'inherit' },
      btn: { alignSelf: 'flex-start', height: 32, padding: '0 16px', borderRadius: 8, border: 0, background: 'var(--dsw-alias-button-primary-fill)', color: 'var(--dsw-alias-label-primary-inverted, #fff)', font: 'inherit', fontWeight: 500, cursor: 'pointer' },
      ok: { color: 'var(--dsw-alias-label-success, #2f9e44)' },
      err: { color: 'var(--dsw-alias-label-danger, #e03131)' },
      notice: { color: 'var(--dsw-alias-label-secondary)' },
      checkRow: { display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontWeight: 500 },
      checkbox: { margin: 0, width: 14, height: 14, accentColor: 'var(--dsw-alias-button-primary-fill)' },
      iconButton: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 28, height: 28, padding: 0, borderRadius: 8, border: 0, background: 'transparent', color: 'var(--dsw-alias-label-secondary)', font: 'inherit', cursor: 'pointer' },
      iconButtonBusy: { opacity: 0.6, cursor: 'default' },
      fileInput: { display: 'none' },
    }

    // --- Shared paste state (one closure per loaded browser plugin) ----------
    /** Whether a pasted image becomes a path; the Host settings route owns it. */
    const pasteState = { enabled: true, ready: false }
    /** Mounted composer toolbars, so a paste reaches the composer it came from. */
    const pasteTargets = new Set()
    let lastFocusedTarget = null

    /**
     * Image files in one clipboard payload, in clipboard order.
     * @param {DataTransfer | null | undefined} transfer - the clipboard payload.
     * @returns {File[]}
     */
    function clipboardImageFiles(transfer) {
      const files = []
      if (transfer === null || transfer === undefined || transfer.items === undefined) return files
      for (const item of transfer.items) {
        if (item.kind !== 'file') continue
        const file = item.getAsFile()
        if (file !== null && typeof file.type === 'string' && file.type.startsWith('image/')) files.push(file)
      }
      return files
    }

    /**
     * The composer card that owns one toolbar node: its nearest ancestor that
     * holds a contenteditable editor. Used only to route a paste to the right
     * composer, never to place anything.
     * @param {Element | null} node - the toolbar button.
     * @returns {Element | null}
     */
    function composerCardOf(node) {
      let element = node
      while (element !== null && element !== undefined) {
        if (typeof element.querySelector === 'function' && element.querySelector('[contenteditable="true"]') !== null) return element
        element = element.parentElement ?? null
      }
      return null
    }

    /**
     * The composer target that should receive one paste.
     * @param {Element | null} editable - the editable control the paste hit, if any.
     * @returns {{ accept: (files: File[]) => Promise<void>, card: () => Element | null, sessionId: string } | null}
     */
    function targetFor(editable) {
      if (editable !== null) {
        for (const target of pasteTargets) {
          const card = target.card()
          if (card !== null && card.contains(editable)) return target
        }
        return null
      }
      const active = document.activeElement
      if (active !== null && active !== undefined) {
        for (const target of pasteTargets) {
          const card = target.card()
          if (card !== null && card.contains(active)) return target
        }
      }
      if (lastFocusedTarget !== null && pasteTargets.has(lastFocusedTarget)) return lastFocusedTarget
      if (pasteTargets.size === 1) return [...pasteTargets][0]
      return null
    }

    /**
     * Capture-phase paste routing: an image pasted into the composer (or over
     * the composer's own editor) becomes a saved file path instead of an image
     * attachment. Text pastes, other inputs, and the built-in composer's own
     * handling stay untouched.
     * @param {ClipboardEvent} event - the document paste event.
     */
    function onPaste(event) {
      if (event.defaultPrevented === true) return
      const transfer = event.clipboardData
      if (transfer === null || transfer === undefined) return
      if (!pasteState.ready || !pasteState.enabled) return
      const files = clipboardImageFiles(transfer)
      if (files.length === 0) return
      const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target]
      const first = path[0]
      const editable = first !== null && first !== undefined && typeof first.closest === 'function' ? first.closest(EDITABLE) : null
      // A text field that is not the composer editor owns its own paste.
      if (editable !== null && editable.isContentEditable !== true) return
      const target = targetFor(editable)
      if (target === null) return
      event.preventDefault()
      event.stopPropagation()
      if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation()
      void target.accept(files)
    }

    /** Track the composer that most recently held focus, for pastes outside an editor. */
    function onFocusIn(event) {
      const node = event.target
      if (node === null || node === undefined || typeof node.nodeType !== 'number') return
      for (const target of pasteTargets) {
        const card = target.card()
        if (card !== null && card.contains(node)) {
          lastFocusedTarget = target
          return
        }
      }
    }

    /** Read one browser image as base64 without a data URL prefix. */
    function fileToBase64(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => {
          const result = typeof reader.result === 'string' ? reader.result : ''
          const comma = result.indexOf(',')
          resolve(comma === -1 ? result : result.slice(comma + 1))
        }
        reader.onerror = () => reject(reader.error === null ? new Error('image read failed') : reader.error)
        reader.readAsDataURL(file)
      })
    }

    /** Store one image on the Host and return its absolute path. */
    async function uploadImage(sessionId, file) {
      const data = await fileToBase64(file)
      const response = await fetch(IMAGE_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId,
          name: typeof file.name === 'string' ? file.name : '',
          data,
        }),
      })
      const body = await response.json().catch(() => ({}))
      if (body.ok !== true) {
        throw new Error(typeof body.error === 'string' && body.error !== '' ? body.error : `HTTP ${String(response.status)}`)
      }
      return body.value
    }

    /**
     * Insert the saved paths into the draft at the caret, as one undoable edit.
     * @param {object} actions - the composer's public input actions.
     * @param {string[]} paths - absolute paths returned by the Host.
     * @param {Function} t - the locale function.
     * @returns {boolean} whether the editor accepted the insertion.
     */
    function insertPaths(actions, paths, t) {
      const text = paths.map((path) => t('insertedPath', { path })).join('\n')
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const span = actions.captureInsertion()
        if (actions.insertText(text, span)) return true
      }
      return false
    }

    /** A small picture glyph, inheriting the host's control color. */
    function ImageIcon() {
      return h('svg', { viewBox: '0 0 16 16', width: 16, height: 16, 'aria-hidden': true, fill: 'none', stroke: 'currentColor', strokeWidth: 1.3 },
        h('rect', { x: 1.8, y: 2.6, width: 12.4, height: 10.8, rx: 2 }),
        h('circle', { cx: 5.6, cy: 6.2, r: 1.1, fill: 'currentColor', stroke: 'none' }),
        h('path', { d: 'M2.4 11.6l3.3-3 2.6 2.4 2.2-2 3.1 2.6', strokeLinecap: 'round', strokeLinejoin: 'round' }))
    }

    /**
     * Composer toolbar control: pick images, save them as local files on the
     * Host, and insert their paths into the draft.
     * @param {{ sessionId: string, inputActions: object, t: Function }} props
     */
    function PasteImageButton({ sessionId, inputActions, t }) {
      const buttonRef = React.useRef(null)
      const inputRef = React.useRef(null)
      const actionsRef = React.useRef(inputActions)
      actionsRef.current = inputActions
      const [busy, setBusy] = React.useState(false)

      const accept = React.useCallback(async (files) => {
        const actions = actionsRef.current
        if (actions === undefined || actions === null || typeof sessionId !== 'string' || sessionId === '') return
        setBusy(true)
        try {
          const saved = []
          for (const file of files) saved.push(await uploadImage(sessionId, file))
          if (!insertPaths(actions, saved.map((entry) => entry.path), t)) actions.notify('error', t('insertFailed'))
        } catch (error) {
          actions.notify('error', `${t('pasteFailed')}: ${String(error && error.message ? error.message : error)}`)
        } finally {
          setBusy(false)
        }
      }, [sessionId, t])

      React.useEffect(() => {
        const target = { sessionId, card: () => composerCardOf(buttonRef.current), accept }
        pasteTargets.add(target)
        return () => {
          pasteTargets.delete(target)
          if (lastFocusedTarget === target) lastFocusedTarget = null
        }
      }, [sessionId, accept])

      return h(React.Fragment, null,
        h('button', {
          ref: buttonRef,
          type: 'button',
          title: t('pasteButtonHint'),
          'aria-label': t('pasteButton'),
          disabled: busy || typeof sessionId !== 'string' || sessionId === '',
          style: busy ? { ...styles.iconButton, ...styles.iconButtonBusy } : styles.iconButton,
          onClick: () => { if (inputRef.current !== null) inputRef.current.click() },
        }, busy ? h('span', { style: styles.hint }, '…') : h(ImageIcon)),
        h('input', {
          ref: inputRef,
          type: 'file',
          accept: IMAGE_TYPES,
          multiple: true,
          style: styles.fileInput,
          onChange: (event) => {
            const files = [...(event.target.files === null ? [] : event.target.files)]
            event.target.value = ''
            if (files.length > 0) void accept(files)
          },
        }))
    }

    function Page({ t }) {
      const [loading, setLoading] = React.useState(true)
      const [loadError, setLoadError] = React.useState(null)
      const [hostValue, setHostValue] = React.useState('')
      const [reasoningEffort, setReasoningEffort] = React.useState('')
      const [models, setModels] = React.useState([])
      const [reasoning, setReasoning] = React.useState({ efforts: [], defaultEffort: null })
      const [reasoningLoading, setReasoningLoading] = React.useState(false)
      const [pasteToPath, setPasteToPath] = React.useState(true)
      const [saving, setSaving] = React.useState(false)
      const [notice, setNotice] = React.useState(null)

      const applySettings = (settings, modelList) => {
        const hv = settings.host.provider && settings.host.model ? `${settings.host.provider}\u0000${settings.host.model}` : ''
        setHostValue(hv)
        setReasoningEffort(settings.host.reasoningEffort || '')
        setPasteToPath(settings.paste === undefined ? true : settings.paste.toPath !== false)
        setModels(Array.isArray(modelList) ? modelList : [])
      }

      const describe = async (provider, model) => {
        if (!provider || !model) { setReasoning({ efforts: [], defaultEffort: null }); return }
        setReasoningLoading(true)
        try {
          const resp = await fetch(ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'describe', provider, model }),
          })
          const body = await resp.json()
          if (body.ok !== true) throw new Error(body.error || 'describe failed')
          setReasoning({
            efforts: Array.isArray(body.value.efforts) ? body.value.efforts : [],
            defaultEffort: typeof body.value.defaultEffort === 'string' ? body.value.defaultEffort : null,
          })
        } catch {
          setReasoning({ efforts: [], defaultEffort: null })
        } finally {
          setReasoningLoading(false)
        }
      }

      const load = async () => {
        setLoading(true)
        setLoadError(null)
        try {
          const resp = await fetch(ROUTE, { method: 'GET' })
          const body = await resp.json()
          if (body.ok !== true) throw new Error(body.error || 'load failed')
          applySettings(body.value.settings, body.value.models)
          const { provider, model } = body.value.settings.host
          await describe(provider, model)
        } catch (error) {
          setLoadError(String(error && error.message ? error.message : error))
        } finally {
          setLoading(false)
        }
      }

      React.useEffect(() => { void load() }, [])

      const onChooseModel = (value) => {
        setHostValue(value)
        // A model change invalidates the prior level; reset to model default and
        // load the new model's advertised levels.
        setReasoningEffort('')
        const [provider, model] = value.split('\u0000')
        void describe(provider, model)
      }

      const onSave = async () => {
        setSaving(true)
        setNotice(null)
        try {
          const [provider, model] = hostValue.split('\u0000')
          const payload = {
            action: 'save',
            host: { provider: provider || '', model: model || '', reasoningEffort },
            paste: { toPath: pasteToPath },
          }
          const resp = await fetch(ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          })
          const body = await resp.json()
          if (body.ok !== true) throw new Error(body.error || 'save failed')
          applySettings(body.value.settings, models)
          // Keep the composer's paste routing in step without a reload.
          pasteState.enabled = body.value.settings.paste === undefined ? true : body.value.settings.paste.toPath !== false
          pasteState.ready = true
          setNotice({ kind: 'ok', text: t('saved') })
        } catch (error) {
          setNotice({ kind: 'err', text: `${t('saveError')}: ${String(error && error.message ? error.message : error)}` })
        } finally {
          setSaving(false)
        }
      }

      if (loading) return h('div', { style: styles.wrap }, h('div', { style: styles.inner }, h('div', null, '…')))
      if (loadError) {
        return h('div', { style: styles.wrap }, h('div', { style: styles.inner },
          h('h1', { style: styles.h1 }, t('title')),
          h('div', { style: styles.err }, `${t('loadError')}: ${loadError}`),
          h('button', { type: 'button', style: styles.btn, onClick: () => void load() }, t('save'))))
      }

      const modelOptions = models.map((m) => {
        const value = `${m.provider}\u0000${m.id}`
        return h('option', { key: value, value }, `${m.provider} / ${m.name}`)
      })

      const effortOptions = [
        h('option', { key: '', value: '' }, t('reasoningDefault')),
        ...reasoning.efforts.map((effort) => h('option', { key: effort.id, value: effort.id }, effort.name)),
      ]

      const reasoningField = h('div', { style: styles.row },
        h('div', { style: styles.label }, t('reasoning')),
        h('div', { style: styles.hint }, t('reasoningHint')),
        reasoningLoading
          ? h('div', { style: styles.hint }, t('reasoningLoading'))
          : (reasoning.efforts.length === 0
              ? h(React.Fragment, null,
                  h('select', { style: styles.input, value: '', disabled: true },
                    h('option', { value: '' }, t('reasoningDefault'))),
                  h('div', { style: styles.hint }, t('reasoningNone')))
              : h('select', { style: styles.input, value: reasoningEffort, onChange: (e) => setReasoningEffort(e.target.value) },
                  effortOptions)),
        h('div', { style: styles.hint }, t('reasoningTip')))

      const pasteField = h('div', { style: styles.row },
        h('label', { style: styles.checkRow },
          h('input', {
            type: 'checkbox',
            style: styles.checkbox,
            checked: pasteToPath,
            onChange: (e) => setPasteToPath(e.target.checked),
          }),
          h('span', null, t('pasteToggle'))),
        h('div', { style: styles.hint }, t('pasteToggleHint')))

      return h('div', { style: styles.wrap },
        h('div', { style: styles.inner },
          h('h1', { style: styles.h1 }, t('title')),
          h('div', { style: styles.intro }, t('intro')),

          h('div', { style: styles.card },
            h('div', { style: styles.row },
              h('div', { style: styles.label }, t('hostModel')),
              h('div', { style: styles.hint }, t('hostHint')),
              models.length === 0
                ? h('div', { style: styles.err }, t('noModels'))
                : h('select', { style: styles.input, value: hostValue, onChange: (e) => onChooseModel(e.target.value) },
                    h('option', { value: '' }, t('selectPlaceholder')),
                    modelOptions)),
            reasoningField,
            pasteField),

          h('button', {
            type: 'button',
            style: styles.btn,
            disabled: saving || hostValue === '',
            onClick: () => void onSave(),
          }, saving ? t('saving') : t('save')),
          notice ? h('div', { style: notice.kind === 'ok' ? styles.ok : styles.err }, notice.text) : null,
          h('div', { style: styles.notice }, t('intro'))))
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }), 'dsh-image-king: dictionaries')
        const t = ctx.locale.bind(NS)
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'dsh-image-king',
          order: 40,
          label: () => t('nav'),
          locale: NS,
        }, (props) => h(Page, { t, close: props.close })))

        // The composer toolbar entry: image → saved file → path in the draft.
        ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
          name: 'conversation.input.right',
          id: 'dsh-image-king',
          order: 60,
          label: () => t('pasteButton'),
        }, (props) => h(PasteImageButton, { sessionId: props.sessionId, inputActions: props.inputActions, t })))

        // Learn whether pasted images become paths; until the Host answers, the
        // built-in composer keeps its own paste behaviour.
        ctx.effect(() => {
          let cancelled = false
          let timer = null
          const load = async (attempt) => {
            try {
              const resp = await fetch(ROUTE, { method: 'GET' })
              const body = await resp.json()
              const settings = body !== null && body !== undefined && body.ok === true ? body.value?.settings : undefined
              if (settings !== undefined && settings !== null && settings.paste !== undefined && settings.paste !== null) {
                pasteState.enabled = settings.paste.toPath !== false
                pasteState.ready = true
                return
              }
            } catch {
              /* retried below */
            }
            if (!cancelled && attempt < 5) timer = setTimeout(() => { void load(attempt + 1) }, 1500)
          }
          void load(0)
          return () => {
            cancelled = true
            if (timer !== null) clearTimeout(timer)
          }
        }, 'dsh-image-king: paste setting')

        // Capture phase: this runs before the composer's own paste handlers, so
        // an intercepted image paste never reaches them.
        ctx.effect(() => {
          document.addEventListener('paste', onPaste, true)
          document.addEventListener('focusin', onFocusIn, true)
          return () => {
            document.removeEventListener('paste', onPaste, true)
            document.removeEventListener('focusin', onFocusIn, true)
          }
        }, 'dsh-image-king: image paste routing')
      },
    }
  },
})
