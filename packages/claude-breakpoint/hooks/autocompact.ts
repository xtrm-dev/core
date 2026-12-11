import type { EngineInterface } from 'claude-code'

// Claude Code compacts at its own window, not the model's. With a 400k
// auto-compact window inside a 1M model it summarizes at 40% of what this mod
// called the window, so the 75% ceiling was never reached and the 40% floor was
// crossed only at the compaction itself (CORE-2899).
//
// The limit is taken from what Claude Code states, never guessed. In order:
//   1. a size Claude Code states: CLAUDE_CODE_AUTO_COMPACT_WINDOW, then the
//      modelSettings.<model-id>.autoCompactWindow setting (top-level
//      autoCompactWindow as a fallback);
//   2. the threshold a compaction reported (thresholdTokens), when the host
//      reports one;
//   3. the preTokens of an automatic compaction this session saw;
//   4. the breakpoint setting compactWindowTokens (default 360000).
// The model window is used only when auto-compact is off.
//
// The host sends only { cwd, surface, isInteractive } at session start (probed
// on a live session, 2.1.346): no transcript path and no model id arrive there,
// so the window is not read from the session's transcript.

export const MIN_AUTO_COMPACT = 100_000
/** The observed auto compactions were at 367k-377k tokens, so 360k keeps the ceiling before one. */
export const DEFAULT_COMPACT_WINDOW = 360_000

export type WindowSource = 'env' | 'settings' | 'reported' | 'learned' | 'default' | 'off'

export type CompactWindow = { limit: number | null; source: WindowSource }

export type LimitQuery = {
  /** The threshold a compaction reported (thresholdTokens). */
  reported?: number | null
  /** Auto-compact preTokens of the last automatic compaction this session saw. */
  learned: number | null
  /** The breakpoint setting used when nothing states or reports a size. */
  fallback: number
  /** The model this session runs, from the host payload when it names one. */
  model?: string
}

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

// The project root's .claude, then the user's. The walk stops at the git
// checkout: a .claude planted in a parent folder above the repository is not
// this project's settings, and Claude Code does not read it either.
export function settingsPaths(cwd: string | undefined, home: string, root: string | null | undefined): string[] {
  const project = root ?? cwd
  const paths: string[] = []
  if (project) {
    paths.push(`${project.replace(/\/+$/, '')}/.claude/settings.local.json`)
    paths.push(`${project.replace(/\/+$/, '')}/.claude/settings.json`)
  }
  if (home) paths.push(`${home.replace(/\/+$/, '')}/.claude/settings.json`)

  return paths
}

// The checkout the session runs in, so the settings walk knows where to stop.
// A .git file (a worktree) counts as a root, like a .git folder.
export async function projectRoot($: EngineInterface, cwd: string | undefined): Promise<string | null> {
  let dir = (cwd ?? '').replace(/\/+$/, '')
  while (dir.startsWith('/')) {
    const head = await $.fs.read(`${dir}/.git/HEAD`).catch(() => null)
    const file = head ? null : await $.fs.read(`${dir}/.git`).catch(() => null)
    if (head || file) return dir
    const cut = dir.lastIndexOf('/')
    dir = cut <= 0 ? '' : dir.slice(0, cut)
  }

  return cwd && cwd.startsWith('/') ? cwd.replace(/\/+$/, '') || '/' : null
}

type SettingsValues = {
  top: unknown
  modelSettings: Record<string, unknown>
  model: string | undefined
  off: boolean
}

// A key resolves at the highest-precedence file that states it: the project's
// local file, the project's, then the user's.
async function readSettings($: EngineInterface, cwd: string | undefined): Promise<SettingsValues> {
  const rawHome = await $.env.get('HOME')
  const home = typeof rawHome === 'string' ? rawHome.trim() : ''
  const values: SettingsValues = { top: undefined, modelSettings: {}, model: undefined, off: false }
  let sawWindow = false
  let sawEnabled = false
  let sawModel = false
  for (const path of settingsPaths(cwd, home, await projectRoot($, cwd))) {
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
    if (!sawWindow && 'autoCompactWindow' in o) {
      sawWindow = true
      values.top = o.autoCompactWindow
    }
    if (!sawEnabled && 'autoCompactEnabled' in o) {
      sawEnabled = true
      values.off = disablesBySetting(o.autoCompactEnabled)
    }
    if (!sawModel && typeof o.model === 'string' && o.model.trim()) {
      sawModel = true
      values.model = o.model.trim()
    }
    if (o.modelSettings && typeof o.modelSettings === 'object') {
      for (const [id, entry] of Object.entries(o.modelSettings as Record<string, unknown>)) {
        if (!(id in values.modelSettings)) values.modelSettings[id] = (entry as Record<string, unknown> | null)?.autoCompactWindow
      }
    }
  }

  return values
}

// The model id, in the order Claude Code itself would take it: what the host
// said, then the model setting, then ANTHROPIC_MODEL.
export function modelId(fromHost: string | undefined, fromSettings: string | undefined, fromEnv: string | undefined): string | undefined {
  const first = [fromHost, fromSettings, fromEnv].map(v => (typeof v === 'string' ? v.trim() : '')).find(v => v.length > 0)

  return first || undefined
}

// The per-model autoCompactWindow, for the exact model id and no other: a row
// for "claude-opus-4" must not decide the window for "claude-opus-4-5".
export function perModelSize(map: Record<string, unknown>, model: string | undefined): unknown {
  if (!model) return undefined
  const entry = map[model]
  if (entry === undefined) return undefined
  if (!entry || typeof entry !== 'object') return entry

  return (entry as Record<string, unknown>).autoCompactWindow
}

// What Claude Code states about the auto-compact window this session runs with.
export async function resolveLimit($: EngineInterface, cwd: string | undefined, query: LimitQuery): Promise<CompactWindow> {
  const envOff = disablesByEnv(await $.env.get('DISABLE_AUTO_COMPACT'))
  const values = await readSettings($, cwd)
  if (envOff || values.off) return { limit: null, source: 'off' }

  const rawModel = await $.env.get('ANTHROPIC_MODEL')
  const model = modelId(query.model, values.model, typeof rawModel === 'string' ? rawModel : undefined)
  const fromEnv = parseSize(await $.env.get('CLAUDE_CODE_AUTO_COMPACT_WINDOW'))
  if (fromEnv !== null) return { limit: fromEnv, source: 'env' }

  const row = perModelSize(values.modelSettings, model)
  const perModel = parseSize(row)
  if (perModel !== null) return { limit: perModel, source: 'settings' }
  // An "auto" row states no size; the top-level key is the fallback.
  const top = parseSize(values.top)
  if (top !== null) return { limit: top, source: 'settings' }

  if (typeof query.reported === 'number' && query.reported >= MIN_AUTO_COMPACT) {
    return { limit: Math.round(query.reported), source: 'reported' }
  }
  if (query.learned !== null && query.learned >= MIN_AUTO_COMPACT) return { limit: Math.round(query.learned), source: 'learned' }

  return { limit: query.fallback, source: 'default' }
}

export type Learned = { reported?: number; learned?: number }

const tokenCount = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= MIN_AUTO_COMPACT ? Math.round(value) : null

// What a compaction teaches about Claude Code's window. A threshold it reports
// is the window; otherwise only an automatic compaction that this mod did not
// queue says anything — a person's /compact and the mod's own request do not
// describe Claude Code's own decision.
export function learnFrom(
  result: { tokensBefore?: unknown; thresholdTokens?: unknown },
  trigger: string | undefined,
  byMod: boolean,
): Learned {
  const threshold = tokenCount(result.thresholdTokens)
  if (threshold !== null) return { reported: threshold }
  const before = tokenCount(result.tokensBefore)
  if (before !== null && trigger === 'auto' && !byMod) return { learned: before }

  return {}
}

export type Measured = {
  modelWindow: number | null
  /** The auto-compact limit, when one is known. */
  limit: number | null
  /** What percent is measured against: the limit, else the model window. */
  window: number | null
  /** The context share, rescaled onto the effective window. */
  percent: number | null
  source: WindowSource
}

// The engine reports the share of the model window. Remeasure it against the
// window Claude Code actually compacts at: 30% of a 1M model is 300k tokens,
// which is 83% of a 360k auto-compact window.
export function measure(modelWindow: number | null, percent: number | null, found: CompactWindow): Measured {
  const limit = found.limit !== null && modelWindow !== null && found.limit > modelWindow ? modelWindow : found.limit
  const window = limit ?? modelWindow
  const scaled =
    percent === null || window === null || modelWindow === null || window === modelWindow
      ? percent
      : (percent * modelWindow) / window

  return { modelWindow, limit, window, percent: scaled, source: found.source }
}
