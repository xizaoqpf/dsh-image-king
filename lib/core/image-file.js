/**
 * Image-file access for the `dsh-image-king` tool.
 *
 * The model supplies a path; this module decides whether that path names a
 * supported image inside the limits, and returns the raw bytes for the vision
 * call. It never returns file content to a caller that would echo it, and its
 * failures are pure classifications (never bytes, never a header dump).
 *
 * Path access follows what the session itself can read:
 *  - when the host's `ctx.fs` service is available, resolution and byte reads
 *    go through that same filesystem capability the session's `read` tool
 *    uses (relative paths resolve against the session working directory, and
 *    absolute paths anywhere the session can read are accepted);
 *  - without `ctx.fs`, a local Node `fs` fallback does the same, with no
 *    working-directory containment check;
 *  - only regular files are accepted, the real format is detected from magic
 *    bytes (extension is ignored), and files above the byte cap are refused
 *    before the whole body is read.
 * @module dsh-image-king/core/image-file
 */

import { open, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, resolve as resolvePath } from 'node:path'

/** Classified failure reasons surfaced to the session (never file content). */
export const IMAGE_FILE_ERROR = {
  NOT_FOUND: 'File not found',
  NOT_IMAGE: 'Not a supported image (only PNG/JPEG/WebP/GIF are supported)',
  TOO_LARGE: 'File too large (exceeds the size limit)',
  NOT_REGULAR: 'Not a regular file (directories/devices/pipes are not accepted)',
  READ_FAILED: 'Read failed',
}

/** A stable, classified error for the tool to render. */
export class ImageFileError extends Error {
  /**
   * @param {string} reason - one of {@link IMAGE_FILE_ERROR}.
   * @param {string} [detail] - an internal diagnostic not shown raw to the model.
   */
  constructor(reason, detail) {
    super(reason)
    this.name = 'ImageFileError'
    this.reason = reason
    this.detail = detail
  }
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const JPEG = [0xff, 0xd8, 0xff]

function startsWith(buf, bytes) {
  if (buf.length < bytes.length) return false
  for (let i = 0; i < bytes.length; i += 1) if (buf[i] !== bytes[i]) return false
  return true
}

function asciiAt(buf, offset, value) {
  if (buf.length < offset + value.length) return false
  for (let i = 0; i < value.length; i += 1) if (buf[offset + i] !== value.charCodeAt(i)) return false
  return true
}

/**
 * Detect the real media type from magic bytes.
 * @param {Uint8Array} buf - at least the first 12 bytes of the file.
 * @returns {string | undefined} a media type, or undefined for unsupported bytes.
 */
export function sniffMediaType(buf) {
  if (startsWith(buf, PNG)) return 'image/png'
  if (startsWith(buf, JPEG)) return 'image/jpeg'
  if (asciiAt(buf, 0, 'GIF87a') || asciiAt(buf, 0, 'GIF89a')) return 'image/gif'
  if (asciiAt(buf, 0, 'RIFF') && asciiAt(buf, 8, 'WEBP')) return 'image/webp'
  return undefined
}

/** Map a host `FsError` (or any failure) onto a classified ImageFileError. */
function mapFsError(error) {
  if (error instanceof ImageFileError) return error
  const code = typeof error?.code === 'string' ? error.code : ''
  if (code === 'FS_NOT_FOUND') return new ImageFileError(IMAGE_FILE_ERROR.NOT_FOUND)
  if (code === 'FS_NOT_REGULAR_FILE') return new ImageFileError(IMAGE_FILE_ERROR.NOT_REGULAR)
  if (code === 'FS_TOO_LARGE') return new ImageFileError(IMAGE_FILE_ERROR.TOO_LARGE)
  if (code === 'FS_ABORTED') return new ImageFileError(IMAGE_FILE_ERROR.READ_FAILED, 'Cancelled')
  return new ImageFileError(IMAGE_FILE_ERROR.READ_FAILED, error instanceof Error ? error.message : String(error))
}

/**
 * Read one image through the host's `ctx.fs` capability (the same seam the
 * session's file tools use). No working-directory containment is applied:
 * whatever path the session can resolve and read is accepted.
 * @param {object} fs - the host FileSystem service.
 * @param {string} filePath - the model-supplied path.
 * @param {string} cwd - the session working directory for relative paths.
 * @param {number} maxBytes - the byte cap.
 * @param {AbortSignal} [signal] - cancellation.
 * @returns {Promise<{ data: Uint8Array, mediaType: string, bytes: number, path: string }>}
 * @throws {ImageFileError} a classified failure.
 */
async function readWithHostFs(fs, filePath, cwd, maxBytes, signal) {
  let target
  try {
    target = await fs.resolve(filePath, { cwd, signal })
  } catch (error) {
    throw mapFsError(error)
  }

  let info
  try {
    info = await fs.stat(target, signal)
  } catch (error) {
    throw mapFsError(error)
  }
  if (info === undefined) throw new ImageFileError(IMAGE_FILE_ERROR.NOT_FOUND)
  if (info.type !== 'file') throw new ImageFileError(IMAGE_FILE_ERROR.NOT_REGULAR)
  if (typeof info.size === 'number' && info.size > maxBytes) {
    throw new ImageFileError(IMAGE_FILE_ERROR.TOO_LARGE, `${info.size} > ${maxBytes}`)
  }

  let data
  try {
    data = await fs.readBytes(target, signal, maxBytes)
  } catch (error) {
    throw mapFsError(error)
  }
  if (!(data instanceof Uint8Array)) data = new Uint8Array(data ?? [])
  if (data.byteLength > maxBytes) throw new ImageFileError(IMAGE_FILE_ERROR.TOO_LARGE)
  const mediaType = sniffMediaType(data)
  if (mediaType === undefined) {
    throw new ImageFileError(IMAGE_FILE_ERROR.NOT_IMAGE)
  }
  let displayPath
  try {
    displayPath = typeof fs.processPath === 'function' ? fs.processPath(target) : undefined
  } catch {
    displayPath = undefined
  }
  if (typeof displayPath !== 'string' || displayPath === '') {
    displayPath = typeof target?.displayPath === 'string' && target.displayPath !== ''
      ? target.displayPath
      : String(target?.targetKey ?? filePath)
  }
  return { data, mediaType, bytes: data.byteLength, path: displayPath }
}

/** Expand a leading `~` or `~/` like the local filesystem backend does. */
function expandHome(input) {
  if (input === '~') return homedir()
  if (input.startsWith('~/') || input.startsWith('~\\')) return resolvePath(homedir(), input.slice(2))
  return input
}

/**
 * Local Node `fs` fallback when the host exposes no `ctx.fs`. No working
 * directory containment is applied.
 * @param {string} filePath - the model-supplied path.
 * @param {string} cwd - working directory for a relative path.
 * @param {number} maxBytes - the byte cap.
 * @returns {Promise<{ data: Uint8Array, mediaType: string, bytes: number, path: string }>}
 * @throws {ImageFileError} a classified failure.
 */
async function readWithNodeFs(filePath, cwd, maxBytes) {
  const expanded = expandHome(filePath)
  const base = isAbsolute(expanded) ? expanded : resolvePath(cwd, expanded)
  let real
  try {
    real = await realpath(base)
  } catch {
    // A missing path is a not-found; a symlink loop or EACCES also lands here.
    throw new ImageFileError(IMAGE_FILE_ERROR.NOT_FOUND)
  }

  let info
  try {
    info = await stat(real)
  } catch {
    throw new ImageFileError(IMAGE_FILE_ERROR.NOT_FOUND)
  }
  if (!info.isFile()) {
    throw new ImageFileError(IMAGE_FILE_ERROR.NOT_REGULAR)
  }
  if (info.size > maxBytes) {
    throw new ImageFileError(IMAGE_FILE_ERROR.TOO_LARGE, `${info.size} > ${maxBytes}`)
  }

  let handle
  try {
    handle = await open(real, 'r')
    // Read the whole file within the cap plus a 1-byte overshoot guard.
    const buf = Buffer.alloc(Math.min(info.size, maxBytes + 1))
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
    const data = new Uint8Array(buf.buffer, buf.byteOffset, bytesRead)
    if (bytesRead > maxBytes) throw new ImageFileError(IMAGE_FILE_ERROR.TOO_LARGE)
    const mediaType = sniffMediaType(data)
    if (mediaType === undefined) {
      throw new ImageFileError(IMAGE_FILE_ERROR.NOT_IMAGE)
    }
    return { data, mediaType, bytes: bytesRead, path: real }
  } catch (error) {
    if (error instanceof ImageFileError) throw error
    throw new ImageFileError(IMAGE_FILE_ERROR.READ_FAILED, error instanceof Error ? error.message : String(error))
  } finally {
    if (handle !== undefined) await handle.close().catch(() => {})
  }
}

/**
 * Read one image file after every safety check.
 * @param {object} options - inputs.
 * @param {string} options.filePath - the model-supplied path.
 * @param {string} options.cwd - working directory for a relative path.
 * @param {number} options.maxBytes - the byte cap.
 * @param {object} [options.fs] - the host FileSystem service (`ctx.fs`), when available.
 * @param {AbortSignal} [options.signal] - cancellation.
 * @returns {Promise<{ data: Uint8Array, mediaType: string, bytes: number, path: string }>}
 * @throws {ImageFileError} a classified failure.
 */
export async function readImageFile({ filePath, cwd, maxBytes, fs, signal }) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new ImageFileError(IMAGE_FILE_ERROR.NOT_FOUND)
  }
  if (fs !== undefined && fs !== null) {
    return readWithHostFs(fs, filePath, cwd, maxBytes, signal)
  }
  return readWithNodeFs(filePath, cwd, maxBytes)
}
