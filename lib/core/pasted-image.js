/**
 * Saving an image the user pasted (or picked) in the Web composer as a local
 * file, so the session reads it by path with the `dsh-image-king` tool and the
 * image bytes never enter the model context.
 *
 * The browser sends the encoded image to the plugin's own authenticated route;
 * the Host decodes it, verifies the real format from magic bytes (never from
 * the declared type or the file name), enforces the same byte cap as the tool,
 * and writes one private file into the session working directory. The result
 * is the absolute path only: no bytes, no base64, and the user-supplied name is
 * never used in the stored path.
 * @module dsh-image-king/core/pasted-image
 */

import { randomBytes } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { sniffMediaType } from './image-file.js'

/** Byte cap for one pasted image, identical to the tool's own read cap. */
export const PASTED_IMAGE_MAX_BYTES = 5 * 1024 * 1024

/** Directory (under the session working directory) that holds pasted images. */
export const PASTED_IMAGE_DIR = '.dsh-image-king'

const EXTENSION = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

/** A classified failure to store one pasted image (never carries bytes). */
export class PastedImageError extends Error {
  /**
   * @param {string} reason - a short, model- and user-safe classification.
   * @param {string} [detail] - internal diagnostic, never shown raw.
   */
  constructor(reason, detail) {
    super(reason)
    this.name = 'PastedImageError'
    this.reason = reason
    this.detail = detail
  }
}

/**
 * Decode one base64 image payload (an optional `data:` URL prefix is accepted).
 * The payload is rejected before decoding when its encoded size already
 * exceeds the byte cap.
 * @param {unknown} value - the request's base64 string.
 * @returns {Uint8Array} the decoded bytes.
 * @throws {PastedImageError} when the payload is missing, not base64, or too large.
 */
export function decodeImageBase64(value) {
  if (typeof value !== 'string') throw new PastedImageError('Image data must be a base64 string')
  const trimmed = value.trim()
  if (trimmed === '') throw new PastedImageError('Image data is empty')
  const comma = trimmed.startsWith('data:') ? trimmed.indexOf(',') : -1
  const payload = (comma === -1 ? trimmed : trimmed.slice(comma + 1)).replace(/\s+/g, '')
  if (payload === '' || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload) || payload.length % 4 !== 0) {
    throw new PastedImageError('Image data is not valid base64')
  }
  // 4 base64 characters encode 3 bytes; refuse before allocating an oversized buffer.
  if (Math.floor(payload.length / 4) * 3 > PASTED_IMAGE_MAX_BYTES + 3) {
    throw new PastedImageError('Image is too large (max 5 MB)')
  }
  return new Uint8Array(Buffer.from(payload, 'base64'))
}

/**
 * Store one pasted image as a private file and report its absolute path.
 * @param {{ bytes: Uint8Array, directory: string }} input - decoded bytes and the target directory.
 * @returns {Promise<{ path: string, mediaType: string, bytes: number }>}
 * @throws {PastedImageError} for empty, oversized, or unsupported image bytes.
 */
export async function savePastedImage(input) {
  const { bytes, directory } = input ?? {}
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new PastedImageError('Image data is empty')
  }
  if (bytes.byteLength > PASTED_IMAGE_MAX_BYTES) {
    throw new PastedImageError('Image is too large (max 5 MB)')
  }
  const mediaType = sniffMediaType(bytes)
  if (mediaType === undefined) {
    throw new PastedImageError('Not a supported image (only PNG/JPEG/WebP/GIF are supported)')
  }
  if (typeof directory !== 'string' || directory === '') {
    throw new PastedImageError('No directory to store the image')
  }
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const filename = `pasted-${stamp}-${randomBytes(3).toString('hex')}.${EXTENSION[mediaType]}`
  const path = join(directory, filename)
  await writeFile(path, bytes, { mode: 0o600 })
  return { path, mediaType, bytes: bytes.byteLength }
}
