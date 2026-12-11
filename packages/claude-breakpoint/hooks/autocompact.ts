import type { EngineInterface } from 'claude-code'

// Claude Code compacts at its own window, not the model's. With a 400k
// auto-compact window inside a 1M model it summarizes at 40% of what this mod
// called the window, so the 75% ceiling was never reached and the 40% floor was
// crossed only at the compaction itself (CORE-2899).
//
// The limit is taken from what Claude Code states, never guessed: the
// CLAUDE_CODE_AUTO_COMPACT_WINDOW environment first (it takes precedence over
// the setting), then the autoCompactWindow setting in the files the person
// owns. Anything else — an "auto" size, or nothing at all — leaves the model
// window, and the status says so.

export const MIN_AUTO_COMPACT = 100_000

export type WindowSource = 'env' | 'settings' | 'off' | 'auto' | 'unset'

export type CompactWindow = { limit: number | null; source: WindowSource }

const SIZE = /^(\d+(?:\.\d+)?)\s*([kmKM]?)$/

// "400000", "400k", "1.5m" → tokens. Null when it is not a usable size:
// Claude Code itself ignores a size under 100k, and so does this.
export function parseSize(value: unknown): number | null {
  const round = (n: number): number | null => (n >= MIN_AUTO_COMPACT ? Math.round(n) : null)
  if (typeof value === 'number' && Number.isFinite(value)) return round(value)
  if (typeof value !== 'string') return null
  const m = SIZE.exec(value.trim())
  if (!m) return null
  const unit = (m[2] ?? '').toLowerCase()
  const factor = unit === 'k' ? 1_000 : unit === 'm' ? 1_000_000 : 1

  return round(Number(m[1]) * factor)
}

// DISABLE_AUTO_COMPACT is switched on by being set to anything but a false
// word; the autoCompactEnabled setting is off when it says false.
const disablesByEnv = (value: unknown): boolean =>
  typeof value === 'string' ? !/^(|0|false|no|off)$/i.test(value.trim()) : value === true

const disablesBySetting = (value: unknown): boolean =>
  value === false || (typeof value === 'string' && /^(false|no|off)$/i.test(value.trim()))

// The files Claude Code reads the setting from, highest precedence first: the
// nearest project-local file, the nearest project file, then the user's. The
// walk goes from the session folder to the root. Managed policy is outside a
// plugin's reach and is not read.
export function settingsPaths(cwd: string | undefined, home: string): string[] {
  const dirs: string[] = []
  let dir = (cwd ?? '').replace(/\/+$/, '')
  while (dir && dir.startsWith('/')) {
    dirs.push(dir)
    const cut = dir.lastIndexOf('/')
    dir = cut <= 0 ? '' : dir.slice(0, cut)
  }
  const local = dirs.map(d => `${d}/.claude/settings.local.json`)
  const project = dirs.map(d => `${d}/.claude/settings.json`)
  const user = home ? [`${home}/.claude/settings.json`] : []

  return [...local, ...project, ...user]
}

type SettingsValues = { limit: number | null; auto: boolean; off: boolean }

// A function declaration, not a const arrow: the mod loader follows `$` past an
// import only into a declaration.
async function readSettings($: EngineInterface, cwd: string | undefined): Promise<SettingsValues> {
  const rawHome = await $.env.get('HOME')
  const home = typeof rawHome === 'string' ? rawHome.trim() : ''
  const values: SettingsValues = { limit: null, auto: false, off: false }
  let sawLimit = false
  let sawEnabled = false
  for (const path of settingsPaths(cwd, home)) {
    const raw = await $.fs.read(path).catch(() => null)
    if (!raw) continue
    let data: unknown
    try {
      data = JSON.parse(raw)
    } catch {
      continue
    }
    if (!data || typeof data !== 'object') continue
    const o = data as Record<string, unknown>
    // A key resolves at the highest-precedence file that states it.
    if (!sawLimit && 'autoCompactWindow' in o) {
      sawLimit = true
      if (typeof o.autoCompactWindow === 'string' && o.autoCompactWindow.trim().toLowerCase() === 'auto') values.auto = true
      else values.limit = parseSize(o.autoCompactWindow)
    }
    if (!sawEnabled && 'autoCompactEnabled' in o) {
      sawEnabled = true
      values.off = disablesBySetting(o.autoCompactEnabled)
    }
  }

  return values
}

// What Claude Code states about the auto-compact window this session runs with.
export async function resolveLimit($: EngineInterface, cwd: string | undefined): Promise<CompactWindow> {
  const fromEnv = parseSize(await $.env.get('CLAUDE_CODE_AUTO_COMPACT_WINDOW'))
  if (fromEnv !== null) return { limit: fromEnv, source: 'env' }

  const off = disablesByEnv(await $.env.get('DISABLE_AUTO_COMPACT'))
  const values = await readSettings($, cwd)
  if (off || values.off) return { limit: null, source: 'off' }
  if (values.auto) return { limit: null, source: 'auto' }
  if (values.limit !== null) return { limit: values.limit, source: 'settings' }

  return { limit: null, source: 'unset' }
}

export type Measured = {
  modelWindow: number | null
  /** The auto-compact limit, when Claude Code states one. */
  limit: number | null
  /** What percent is measured against: the limit, else the model window. */
  window: number | null
  /** The context share, rescaled onto the effective window. */
  percent: number | null
  source: WindowSource
}

// The engine reports the share of the model window. Remeasure it against the
// window Claude Code actually compacts at: 30% of a 1M model is 300k tokens,
// which is 75% of a 400k auto-compact window.
export function measure(modelWindow: number | null, percent: number | null, found: CompactWindow): Measured {
  const limit = found.limit !== null && modelWindow !== null && found.limit > modelWindow ? modelWindow : found.limit
  const window = limit ?? modelWindow
  const scaled =
    percent === null || window === null || modelWindow === null || window === modelWindow
      ? percent
      : (percent * modelWindow) / window

  return { modelWindow, limit, window, percent: scaled, source: found.source }
}
