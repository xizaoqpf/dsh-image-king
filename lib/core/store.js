/**
 * Plugin-private, hot-reloading settings store for `dsh-image-king`.
 *
 * The reading model is chosen in the plugin's settings page. The choice lives in
 * one plugin-private JSON file with the tightest practical permissions
 * (directory 0700, file 0600). The file is re-read on every vision request, so
 * a saved change applies to the very next read with no restart — this is the
 * hot-apply mechanism, independent of any host configuration cache.
 *
 * The reading model can only be one already configured in this DSH: the plugin
 * never stores endpoint or API-key data. Alongside the provider/model it stores
 * the chosen reasoning (thinking) effort for that exact route; the empty string
 * means "use the model's own default".
 * @module dsh-image-king/core/store
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'

/** Directory mode and file mode for the private store. */
const DIR_MODE = 0o700
const FILE_MODE = 0o600

/**
 * Resolve the harness home the store lives under.
 * @returns {string} an absolute directory.
 */
function harnessHome() {
  if (process.env.DSH_IMAGE_KING_STATE_DIR) return process.env.DSH_IMAGE_KING_STATE_DIR
  const home = process.env.DSH_HOME
  if (typeof home === 'string' && home.trim() !== '') return join(home, 'dsh-image-king')
  return join(homedir(), '.dsh', 'dsh-image-king')
}

/** Absolute path of the settings file. */
export function settingsPath() {
  return join(harnessHome(), 'settings.json')
}

/** The empty/default settings shape. */
function emptySettings() {
  return {
    // The reading model must be one already configured in this DSH.
    host: { provider: '', model: '', reasoningEffort: '' },
  }
}

/**
 * Read the stored settings, merged over defaults. Unknown/legacy fields (for
 * example a former `mode` or `openai` block) are ignored.
 * @returns {Promise<{ host: { provider: string, model: string, reasoningEffort: string } }>}
 */
export async function readSettings() {
  try {
    const text = await readFile(settingsPath(), 'utf8')
    const parsed = JSON.parse(text)
    return {
      host: {
        provider: typeof parsed?.host?.provider === 'string' ? parsed.host.provider : '',
        model: typeof parsed?.host?.model === 'string' ? parsed.host.model : '',
        reasoningEffort: typeof parsed?.host?.reasoningEffort === 'string' ? parsed.host.reasoningEffort : '',
      },
    }
  } catch {
    return emptySettings()
  }
}

/**
 * Merge and persist settings atomically at 0600.
 * @param {Record<string, unknown>} patch - partial update ({ host: { provider, model, reasoningEffort } }).
 * @returns {Promise<void>}
 */
export async function writeSettings(patch) {
  const current = await readSettings()
  const next = {
    host: {
      provider: pickString(patch?.host?.provider, current.host.provider),
      model: pickString(patch?.host?.model, current.host.model),
      // An explicit empty string means "use the model default"; an absent field keeps it.
      reasoningEffort: pickString(patch?.host?.reasoningEffort, current.host.reasoningEffort),
    },
  }
  const dir = harnessHome()
  await mkdir(dir, { recursive: true, mode: DIR_MODE })
  await chmod(dir, DIR_MODE).catch(() => {})
  const target = settingsPath()
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: FILE_MODE })
  await chmod(tmp, FILE_MODE).catch(() => {})
  await rename(tmp, target)
  await chmod(target, FILE_MODE).catch(() => {})
}

/** Coerce an optional string field, falling back when absent. */
function pickString(value, fallback) {
  if (value === undefined) return fallback
  return typeof value === 'string' ? value : fallback
}

/**
 * Report settings for the client. There is no secret here anymore, so the
 * public projection is the full stored selection.
 * @returns {Promise<{ host: { provider: string, model: string, reasoningEffort: string } }>}
 */
export async function publicSettings() {
  const s = await readSettings()
  return {
    host: {
      provider: s.host.provider,
      model: s.host.model,
      reasoningEffort: s.host.reasoningEffort,
    },
  }
}
