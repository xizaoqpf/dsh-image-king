/**
 * Vision-model invocation for `dsh-image-king`.
 *
 * The reading model is always a model already configured in this DSH. The image
 * is handed to it out-of-band through `ctx.llm.stream` with NO `sessionId`, so
 * the call is an auxiliary request that never enters the session log; the
 * durable image is passed as an `ImageBlock` and resolved by the adapter.
 * Credentials come from the route's own profile, so this plugin never sees a
 * key.
 *
 * The chosen thinking (reasoning) level is resolved and dispatched through
 * `ctx.llm.prepareCall` when the host provides it, so the adapter's own
 * capability check runs (a stale or unsupported effort fails loudly instead of
 * being silently ignored) and the exact materialized config is what reaches the
 * adapter. The resolved `reasoningEffort` is always placed on the request, which
 * is what every adapter reads to pick its level — that is the "thinking level
 * actually takes effect" guarantee.
 *
 * The module returns only the model's reply text (or a classified failure); every
 * error is redacted by the caller. It never returns an image or a key.
 * @module dsh-image-king/core/vision
 */

/** Single request ceiling. */
export const REQUEST_TIMEOUT_MS = 600_000
/** Backoff before the sole retry. */
const RETRY_DELAY_MS = 1_000
/** A reply longer than this carries a length note (it is never truncated). */
const LARGE_TEXT_CHARS = 10_000

/** Classified vision failure. */
export class VisionError extends Error {
  /**
   * @param {string} code - stable class: TIMEOUT | RETRY_EXHAUSTED | RATE_LIMIT |
   *   SERVER | CONNECTION | AUTH | HTTP | EMPTY | NO_TRANSPORT | BAD_EFFORT | ABORTED | UNKNOWN.
   * @param {string} message - safe message (already redacted by the caller path).
   * @param {{ retried?: boolean, status?: number }} [meta]
   */
  constructor(code, message, meta = {}) {
    super(message)
    this.name = 'VisionError'
    this.code = code
    this.retried = meta.retried === true
    this.status = meta.status
  }
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    if (signal) {
      const onAbort = () => {
        clearTimeout(timer)
        reject(new VisionError('ABORTED', 'Cancelled'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
  })

/** Run one attempt under a fresh timeout-linked abort. */
async function withTimeout(callerSignal, timeoutMs, run) {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const onCallerAbort = () => controller.abort()
  if (callerSignal) callerSignal.addEventListener('abort', onCallerAbort, { once: true })
  try {
    return await run(controller.signal)
  } catch (error) {
    if (timedOut) throw new VisionError('TIMEOUT', `Vision model request timed out (${Math.round(timeoutMs / 1000)}s)`)
    if (callerSignal?.aborted) throw new VisionError('ABORTED', 'Cancelled')
    throw error
  } finally {
    clearTimeout(timer)
    if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort)
  }
}

/** Whether a failure is worth the single retry. */
function isRetryable(error) {
  if (error instanceof VisionError) {
    return error.code === 'RATE_LIMIT' || error.code === 'SERVER' || error.code === 'CONNECTION'
  }
  const msg = String(error?.message ?? error)
  return /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|socket hang up|network|fetch failed/i.test(msg)
}

/** Classify an HTTP status into a VisionError code. */
function codeForStatus(status) {
  if (status === 429) return 'RATE_LIMIT'
  if (status >= 500) return 'SERVER'
  if (status === 401 || status === 403) return 'AUTH'
  return 'HTTP'
}

/**
 * Whether an error raised while preparing a host call is an unsupported/stale
 * reasoning-effort rejection, versus a transport failure.
 * @param {unknown} error
 * @returns {boolean}
 */
function isEffortRejection(error) {
  const code = String(error?.code ?? '')
  if (/REASONING/i.test(code)) return true
  const msg = String(error?.message ?? error)
  return /reasoning effort|thinking level|UNSUPPORTED_REASONING/i.test(msg)
}

/**
 * Build the host request options for one attempt, resolving the thinking level
 * through the adapter when the host exposes `prepareCall`. The adapter's
 * capability check therefore runs, and the exact materialized `reasoningEffort`
 * reaches the wire. Falls back to a direct `stream` on hosts without
 * `prepareCall`, still placing `reasoningEffort` on the request.
 * @param {import('@deepseek-ai/dsh-llm').LlmRuntime} llm - the llm service.
 * @param {{ provider: string, model: string, reasoningEffort?: string }} target - the route.
 * @param {object[]} messages - request messages (text + image block).
 * @param {AbortSignal} signal - the attempt signal.
 * @returns {Promise<AsyncIterable<object>>} the chunk stream.
 */
async function openHostStream(llm, target, messages, signal) {
  const requested = typeof target.reasoningEffort === 'string' && target.reasoningEffort !== ''
    ? target.reasoningEffort
    : undefined

  if (typeof llm.prepareCall === 'function') {
    let prepared
    try {
      prepared = await llm.prepareCall(
        {
          provider: target.provider,
          model: target.model,
          ...(requested !== undefined ? { reasoningEffort: requested } : {}),
        },
        signal,
      )
    } catch (error) {
      if (signal?.aborted) throw new VisionError('ABORTED', 'Cancelled')
      if (isEffortRejection(error)) {
        throw new VisionError(
          'BAD_EFFORT',
          `该模型不支持所选的思考级别${requested !== undefined ? `「${requested}」` : ''}，请到插件设置页重新选择`,
        )
      }
      throw error
    }
    // The dispatch options must carry the FULL materialized config (provider,
    // model, reasoningEffort, and any adapter-materialized maxTokens/temperature/
    // stop), otherwise prepareCall's `callConfigEquals` guard rejects the call.
    return prepared.stream({
      ...prepared.config,
      messages,
      signal,
    })
  }

  return llm.stream({
    provider: target.provider,
    model: target.model,
    ...(requested !== undefined ? { reasoningEffort: requested } : {}),
    messages,
    signal,
  })
}

/**
 * One attempt of a host-transport call through `ctx.llm`.
 * @param {import('@deepseek-ai/dsh-llm').LlmRuntime} llm - the llm service.
 * @param {{ provider: string, model: string, reasoningEffort?: string }} target - the route.
 * @param {object[]} messages - request messages (text + image block).
 * @param {AbortSignal} signal - the attempt signal.
 * @returns {Promise<string>} the assembled reply text.
 */
async function hostAttempt(llm, target, messages, signal) {
  /**
   * Final text per text-block index, taken from `block-end` (authoritative:
   * that chunk carries the fully-assembled block text).
   * @type {Map<number, string>}
   */
  const settled = new Map()
  /**
   * Streamed fragments per text-block index, kept only as a fallback for an
   * adapter that never emits a `block-end` for its text block.
   * @type {Map<number, string[]>}
   */
  const deltas = new Map()
  let failure
  const stream = await openHostStream(llm, target, messages, signal)
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') {
      let fragments = deltas.get(chunk.index)
      if (fragments === undefined) {
        fragments = []
        deltas.set(chunk.index, fragments)
      }
      fragments.push(chunk.text)
    } else if (chunk.type === 'block-end' && chunk.block?.type === 'text') {
      // `block-end` carries the SAME content the `text-delta` fragments streamed
      // (the fully-assembled block text). It therefore REPLACES the fragments
      // collected for this index instead of being appended to them: appending
      // duplicated the whole reply (the double-return bug fixed in 2.0.1).
      settled.set(chunk.index, chunk.block.text)
    } else if (chunk.type === 'finish') {
      if (chunk.reason?.kind === 'error') failure = chunk.reason.failure
      else if (chunk.reason?.kind === 'aborted') failure = chunk.reason.failure ?? { code: 'ABORTED' }
    }
  }
  if (failure !== undefined) {
    const code = mappingForLlmFailure(failure)
    throw new VisionError(code, `${failure.message ?? 'Vision model call failed'}`, { status: failure.status })
  }
  const indexes = [...new Set([...settled.keys(), ...deltas.keys()])].sort((a, b) => a - b)
  return indexes
    .map((index) => settled.get(index) ?? (deltas.get(index) ?? []).join(''))
    .join('')
}

/** Map an LLM failure to a VisionError code, preserving retry-worthiness. */
function mappingForLlmFailure(failure) {
  const status = failure?.status
  if (typeof status === 'number') return codeForStatus(status)
  const code = String(failure?.code ?? '')
  if (/RATE_LIMIT|QUOTA/.test(code)) return 'RATE_LIMIT'
  if (/AUTH|CREDENTIAL/.test(code)) return 'AUTH'
  if (/REASONING/.test(code)) return 'BAD_EFFORT'
  if (/ABORT/.test(code)) return 'ABORTED'
  if (/NETWORK|CONNECTION|TIMEOUT/.test(code)) return 'CONNECTION'
  return 'UNKNOWN'
}

/**
 * Build one runner with the shared policy envelope.
 * @param {{ llm?: import('@deepseek-ai/dsh-llm').LlmRuntime }} services - optional host services.
 * @returns {{ run: Function }} the runner.
 */
export function createVisionRunner(services) {
  /**
   * Execute one vision read. Calls are not serialized: distinct sessions, and
   * multiple reads within one session, may proceed concurrently.
   * @param {object} request - inputs.
   * @param {{ kind: 'host', provider: string, model: string, reasoningEffort?: string }} request.target
   * @param {object[]} request.hostMessages - messages for the host transport.
   * @param {AbortSignal} [request.signal] - caller cancellation.
   * @returns {Promise<{ text: string, retried: boolean, lengthNote?: string }>}
   */
  async function run(request) {
    return execute(request)
  }

  async function attempt(request, signal) {
    const { target } = request
    if (services.llm === undefined) {
      throw new VisionError('NO_TRANSPORT', 'The host provides no llm service, so the configured reading model cannot be called')
    }
    return hostAttempt(services.llm, target, request.hostMessages, signal)
  }

  async function execute(request) {
    let retried = false
    let lastError
    for (let index = 0; index <= 1; index += 1) {
      if (index === 1) {
        retried = true
        await sleep(RETRY_DELAY_MS, request.signal)
      }
      try {
        const text = await withTimeout(request.signal, REQUEST_TIMEOUT_MS, (signal) => attempt(request, signal))
        const trimmed = typeof text === 'string' ? text : ''
        if (trimmed.trim() === '') {
          throw new VisionError('EMPTY', 'The vision model returned empty content')
        }
        const result = { text: trimmed, retried }
        if (trimmed.length > LARGE_TEXT_CHARS) {
          result.lengthNote = `[Length] The reply is ${trimmed.length} characters; returned in full without truncation`
        }
        return result
      } catch (error) {
        lastError = error
        if (error instanceof VisionError && error.code === 'ABORTED') throw error
        if (error instanceof VisionError && error.code === 'TIMEOUT') {
          // Timeouts are never retried.
          error.retried = retried
          throw error
        }
        if (!isRetryable(error)) {
          if (error instanceof VisionError) error.retried = retried
          throw error
        }
        // Retryable and this was the first attempt: loop once more.
        if (index === 1) break
      }
    }
    if (lastError instanceof VisionError) {
      lastError.retried = true
      throw lastError
    }
    throw new VisionError('RETRY_EXHAUSTED', 'Vision model call failed (1 retry already attempted)', { retried: true })
  }

  return { run }
}
