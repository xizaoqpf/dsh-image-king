/**
 * Desensitization for anything that could carry image bytes or credentials.
 *
 * The plugin never puts image base64, an image block, or a credential value
 * into a tool result, a log line, or an error. As a defense in depth, every
 * string that derived from a vision-model error body or from an exception
 * passes through `redact()` before it can reach the session: data URLs,
 * long base64 runs, Authorization headers, and API-key/token fragments are
 * stripped, and the result is length-capped.
 * @module dsh-image-king/core/redact
 */

/** Longest arbitrary text fragment kept after redaction. */
const MAX_KEEP = 2000

// data:<mime>;base64,<payload>  (the payload can be huge; match greedily).
const DATA_URL = /data:[a-z0-9.+/-]*;base64,[A-Za-z0-9+/=\s]+/gi
// A bare long base64/hex-looking run (>=120 chars) that is not obviously prose.
const LONG_BASE64 = /[A-Za-z0-9+/]{120,}={0,2}/g
// Authorization header values, Bearer tokens, and common key shapes.
const AUTH_HEADER = /\b(authorization|proxy-authorization)\b\s*[:=]\s*[^\r\n]*/gi
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi
const API_KEY = /\b(sk|pk|ak|api[-_]?key|token|secret|password)\b\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{6,}["']?/gi
// A standalone JWT.
const JWT = /\beyJ[A-Za-z0-9._-]{5,}\.[A-Za-z0-9._-]{5,}\.[A-Za-z0-9._-]{4,}\b/g

/**
 * Remove image-byte and credential material from one string and cap its length.
 * @param {unknown} input - the value to clean (coerced to string).
 * @returns {string} a safe, bounded string with secrets and base64 removed.
 */
export function redact(input) {
  let text = input === undefined || input === null ? '' : String(input)
  text = text
    .replace(DATA_URL, '[image data removed]')
    .replace(JWT, '[token removed]')
    .replace(BEARER, 'Bearer [removed]')
    .replace(AUTH_HEADER, '$1: [removed]')
    .replace(API_KEY, '$1: [removed]')
    .replace(LONG_BASE64, '[long encoded string removed]')
  if (text.length > MAX_KEEP) {
    text = `${text.slice(0, MAX_KEEP)}...[truncated; original length ${text.length} characters]`
  }
  return text
}

/**
 * Turn any thrown value into a short, safe, classified message.
 * @param {unknown} error - a thrown error or value.
 * @returns {string} redacted message text.
 */
export function redactError(error) {
  if (error instanceof Error) return redact(error.message || error.name || 'error')
  return redact(error)
}
