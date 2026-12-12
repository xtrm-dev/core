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
// The model id the per-model row is read under is the full id of the model the
// session runs (CORE-2902): /autocompact writes its size under the full id, so
// a settings file that says "model": "opus" must not miss it. The host states
// that id on every turn — turn.complete carries usage.model, probed on a live
// 2.1.346 session. Session start sends only { cwd, surface, isInteractive }:
// no transcript path and no model id arrive there. A configured alias resolves
// through ANTHROPIC_DEFAULT_<ALIAS>_MODEL and by no other rule: a settings key
// matched by family could apply another model's size (lead ruling, CORE-2902).

export const MIN_AUTO_COMPACT = 100_000
/** The observed auto compactions were at 367k-377k tokens, so 360k keeps the ceiling before one. */
export const DEFAULT_COMPACT_WINDOW = 360_000

export type WindowSource = 'env' | 'settings' | 'reported' | 'learned' | 'default' | 'off'

export type CompactWindow = {
  limit: number | null
  source: WindowSource
  /**
   * True when the person set a model name but no full id is resolved yet, so no
   * per-model row was read; the status says the model is not known yet.
   */
  modelUnresolved?: boolean
}

export type LimitQuery = {
  /** The threshold a compaction reported (thresholdTokens). */
  reported?: number | null
  /** Auto-compact preTokens of the last automatic compaction this session saw. */
  learned: number | null
  /** The breakpoint setting used when nothing states or reports a size. */
  fallback: number
  /** The full id of the model the running turn reports (turn.complete usage.model). */
  running?: string | null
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

// The model id, in the order Claude Code itself would take it: the model
// setting, then ANTHROPIC_MODEL. The host sends no model id at session start.
export function modelId(fromSettings: string | undefined, fromEnv: string | undefined): string | undefined {
  const first = [fromSettings, fromEnv].map(v => (typeof v === 'string' ? v.trim() : '')).find(v => v.length > 0)

  return first || undefined
}

// The aliases that name exactly one model family. The others (best, default,
// opusplan) name none or two, so no default variable resolves them.
const FAMILY_ALIASES = new Set(['opus', 'sonnet', 'haiku'])

// A versioned suffix (the [1m] context marker) does not change the model id.
const stripSuffix = (value: string): string => value.trim().replace(/\[[^\]]*\]$/, '')
const lower = (value: string): string => stripSuffix(value).toLowerCase()

// A full model id in the forms Claude Code accepts: claude-…, a Vertex id
// (us.anthropic.claude-…), a Bedrock profile ARN, with an optional [1m] suffix.
export function isFullModelId(value: string): boolean {
  const base = lower(value)

  return base.startsWith('arn:aws:bedrock:') || /(^|\.)claude-[a-z0-9][a-z0-9.-]*$/.test(base)
}

// The family an alias names, when it names exactly one.
const familyOfAlias = (alias: string): string | null => {
  const base = lower(alias)

  return FAMILY_ALIASES.has(base) ? base : null
}

export type ModelResolution = {
  /** The full id of the model the session runs. */
  id: string
  /**
   * The same model in another spelling: the person's own [1m] form when the id
   * comes from the host (which strips the suffix), or the unstripped form of an
   * ANTHROPIC_DEFAULT_<ALIAS>_MODEL value. Only the same base id qualifies.
   */
  also?: string[]
}

// The full id of the model the session runs, in the order Claude Code resolves
// it:
//   1. the id the host states for the running turn (turn.complete usage.model);
//   2. the model setting or ANTHROPIC_MODEL when it is already a full id;
//   3. an alias resolved by Claude Code's own rule, ANTHROPIC_DEFAULT_<ALIAS>_MODEL.
// Null when the session's model stays unresolved — a bare alias with no default
// variable — and the window then falls through to the reported, learned and
// default sources. No settings key is ever matched by family: that could apply
// another model's size.
// The model the session states on its own: a full id, or an alias resolved by
// ANTHROPIC_DEFAULT_<ALIAS>_MODEL. The rule's own [1m] spelling is the same
// model in another spelling, kept as an alternate key, not a different model.
const statedModel = (
  value: string,
  defaults: { opus?: unknown; sonnet?: unknown; haiku?: unknown },
): ModelResolution | null => {
  if (isFullModelId(value)) return { id: value }
  const family = familyOfAlias(value)
  if (family === null) return null
  const byRule = defaults[family as 'opus' | 'sonnet' | 'haiku']
  if (typeof byRule !== 'string' || !byRule.trim()) return null
  const raw = byRule.trim()
  const id = stripSuffix(raw)

  return id === raw ? { id } : { id, also: [raw] }
}

export function resolveModel(
  running: string | null | undefined,
  stated: string | undefined,
  defaults: { opus?: unknown; sonnet?: unknown; haiku?: unknown },
): ModelResolution | null {
  const host = typeof running === 'string' ? running.trim() : ''
  const value = typeof stated === 'string' ? stated.trim() : ''
  const own = value ? statedModel(value, defaults) : null
  if (!host) return own
  // The host states the id on every turn, and it strips the [1m] suffix: carry
  // the same model's other spelling from what the session states, so the row is
  // read before and after the first turn alike. A different base id never
  // qualifies, and neither does another model's row.
  const alternates =
    own && lower(own.id) === lower(host) ? [own.id, ...(own.also ?? [])].filter(id => id !== host) : []

  return { id: host, ...(alternates.length > 0 ? { also: alternates } : {}) }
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
  const stated = modelId(values.model, typeof rawModel === 'string' ? rawModel : undefined)
  const model = resolveModel(query.running, stated, {
    opus: await $.env.get('ANTHROPIC_DEFAULT_OPUS_MODEL'),
    sonnet: await $.env.get('ANTHROPIC_DEFAULT_SONNET_MODEL'),
    haiku: await $.env.get('ANTHROPIC_DEFAULT_HAIKU_MODEL'),
  })
  // A model name the session states but no full id resolves: no per-model row is
  // read, and the status says the model is not known yet.
  const unresolved = stated !== undefined && model === null
  const know = (w: CompactWindow): CompactWindow => (unresolved ? { ...w, modelUnresolved: true } : w)

  const fromEnv = parseSize(await $.env.get('CLAUDE_CODE_AUTO_COMPACT_WINDOW'))
  if (fromEnv !== null) return know({ limit: fromEnv, source: 'env' })

  // The exact row for the running model, then the person's own spelling of the
  // same model (the [1m] variant), and never another model's row.
  let readId = model?.id
  let perModel = parseSize(perModelSize(values.modelSettings, readId))
  for (const also of model?.also ?? []) {
    if (perModel !== null) break
    const alt = parseSize(perModelSize(values.modelSettings, also))
    if (alt !== null) {
      perModel = alt
      readId = also
    }
  }
  if (perModel !== null) return know({ limit: perModel, source: 'settings' })
  // An "auto" row states no size; the top-level key is the fallback.
  const top = parseSize(values.top)
  if (top !== null) return know({ limit: top, source: 'settings' })

  if (typeof query.reported === 'number' && query.reported >= MIN_AUTO_COMPACT) {
    return know({ limit: Math.round(query.reported), source: 'reported' })
  }
  if (query.learned !== null && query.learned >= MIN_AUTO_COMPACT) return know({ limit: Math.round(query.learned), source: 'learned' })

  return know({ limit: query.fallback, source: 'default' })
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
