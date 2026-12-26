/**
 * dsh-image-king — browser half.
 *
 * Renders the plugin's model-selection page inside Settings → dsh-image-king.
 * The page is a thin client of the Host settings RPC at /api/dsh-image-king:
 *  - pick the reading model ONLY from the models already configured in this DSH;
 *  - pick that model's thinking (reasoning) level, whose options come from the
 *    model itself (the `describe` action reports exactly the advertised levels);
 *  - a saved change applies to the next read with no restart (the Host re-reads
 *    its private 0600 store on every vision call).
 *
 * There is no manual endpoint and no API-key field: the reading model is always
 * a configured DSH route, so credentials stay where DSH already keeps them.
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

    const ZH = {
      nav: '读图模型',
      title: '读图模型设置',
      intro: '选择 dsh-image-king 读图时使用的视觉模型（仅可从本 DSH 已配置的模型中选择）及其思考级别。修改保存后，下一次读图立即生效，无需重启。',
      hostModel: '读图模型',
      hostHint: '从当前 DSH 已配置的模型中选择。',
      reasoning: '思考级别',
      reasoningHint: '选项由所选模型自身提供；选择“模型默认”则使用该模型的默认级别。',
      reasoningDefault: '模型默认',
      reasoningLoading: '正在读取该模型可用的思考级别…',
      reasoningNone: '该模型未提供可选的思考级别（将使用模型默认行为）。',
      save: '保存',
      saving: '保存中…',
      saved: '已保存，下一次读图将使用新模型与思考级别。',
      loadError: '加载设置失败',
      saveError: '保存失败',
      noModels: '没有可用的已配置模型（请先在 DSH 模型设置中添加）',
      selectPlaceholder: '请选择一个模型',
    }
    const EN = {
      nav: 'Vision model',
      title: 'Reading model',
      intro: 'Choose the vision model dsh-image-king uses to read images (only models already configured in this DSH) and its thinking level. A saved change applies to the next read — no restart.',
      hostModel: 'Reading model',
      hostHint: 'Pick from the models already configured in this DSH.',
      reasoning: 'Thinking level',
      reasoningHint: 'Options come from the selected model itself; “Model default” uses that model’s own default level.',
      reasoningDefault: 'Model default',
      reasoningLoading: 'Reading this model’s available thinking levels…',
      reasoningNone: 'This model offers no selectable thinking levels (its default behavior is used).',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved. The next read uses the new model and thinking level.',
      loadError: 'Failed to load settings',
      saveError: 'Save failed',
      noModels: 'No configured models available (add one in DSH Models first)',
      selectPlaceholder: 'Select a model',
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
    }

    function Page({ t }) {
      const [loading, setLoading] = React.useState(true)
      const [loadError, setLoadError] = React.useState(null)
      const [hostValue, setHostValue] = React.useState('')
      const [reasoningEffort, setReasoningEffort] = React.useState('')
      const [models, setModels] = React.useState([])
      const [reasoning, setReasoning] = React.useState({ efforts: [], defaultEffort: null })
      const [reasoningLoading, setReasoningLoading] = React.useState(false)
      const [saving, setSaving] = React.useState(false)
      const [notice, setNotice] = React.useState(null)

      const applySettings = (settings, modelList) => {
        const hv = settings.host.provider && settings.host.model ? `${settings.host.provider}\u0000${settings.host.model}` : ''
        setHostValue(hv)
        setReasoningEffort(settings.host.reasoningEffort || '')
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
          const payload = { action: 'save', host: { provider: provider || '', model: model || '', reasoningEffort } }
          const resp = await fetch(ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          })
          const body = await resp.json()
          if (body.ok !== true) throw new Error(body.error || 'save failed')
          applySettings(body.value.settings, models)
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
                  effortOptions)))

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
            reasoningField),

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
      },
    }
  },
})
