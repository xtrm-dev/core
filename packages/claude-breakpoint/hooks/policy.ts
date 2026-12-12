import type { BreakEvent, BreakKind, Policy } from '../types'
import { DEFAULT_COMPACT_WINDOW } from './autocompact'

export type Settings = {
  floorPercent: number
  coldFloorPercent: number
  ceilingPercent: number
  cooldownMinutes: number
  cooldownTurns: number
  cacheTtlMinutes: number
  ceilingFallback: boolean
  pollSeconds: number
  substrateCwd: string
  /** The window used when Claude Code states no auto-compact size and none is learned. */
  compactWindowTokens: number
}

export const DEFAULTS: Settings = {
  floorPercent: 40,
  coldFloorPercent: 25,
  ceilingPercent: 75,
  cooldownMinutes: 60,
  cooldownTurns: 15,
  cacheTtlMinutes: 60,
  ceilingFallback: true,
  pollSeconds: 120,
  substrateCwd: '',
  compactWindowTokens: DEFAULT_COMPACT_WINDOW,
}

export function settingsFrom(options: unknown): Settings {
  const o = (options ?? {}) as Record<string, unknown>
  const num = (k: keyof Settings, min: number, max: number): number => {
    const v = o[k]
    const d = DEFAULTS[k] as number

    return typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : d
  }

  return {
    floorPercent: num('floorPercent', 0, 100),
    coldFloorPercent: num('coldFloorPercent', 0, 100),
    ceilingPercent: num('ceilingPercent', 1, 100),
    cooldownMinutes: num('cooldownMinutes', 0, 24 * 60),
    cooldownTurns: num('cooldownTurns', 0, 1000),
    cacheTtlMinutes: num('cacheTtlMinutes', 1, 24 * 60),
    ceilingFallback: typeof o.ceilingFallback === 'boolean' ? o.ceilingFallback : DEFAULTS.ceilingFallback,
    pollSeconds: num('pollSeconds', 15, 3600),
    substrateCwd: typeof o.substrateCwd === 'string' ? o.substrateCwd : '',
    compactWindowTokens: num('compactWindowTokens', 100_000, 10_000_000),
  }
}

// A score of 2 makes a break: one strong signal, or two milestones.
export const WEIGHTS: Record<BreakKind, number> = {
  result: 2,
  handoff: 2,
  'pr-merged': 2,
  'issue-closed': 2,
  'claim-released': 2,
  milestone: 1,
}

export const BREAK_SCORE = 2

export type VerdictState = 'held' | 'no-break' | 'below-floor' | 'cooldown' | 'ready' | 'ceiling'

export type Verdict = {
  state: VerdictState
  score: number
  floor: number
  isCold: boolean
  cooldownLeftMs: number
  turnsLeft: number
  holdLeftMs: number
}

export const scoreOf = (breaks: readonly BreakEvent[], since: number | null): number =>
  breaks.filter(b => since === null || b.at > since).reduce((n, b) => n + b.weight, 0)

export function evaluate(
  p: Policy,
  breaks: readonly BreakEvent[],
  s: Settings,
  now: number,
  sessionStartedAt: number,
): Verdict {
  const score = scoreOf(breaks, p.lastCompactAt)
  const isCold = p.lastActivityAt !== null && now - p.lastActivityAt > s.cacheTtlMinutes * 60_000
  const floor = isCold ? s.coldFloorPercent : s.floorPercent
  const since = p.lastCompactAt ?? sessionStartedAt
  const cooldownLeftMs = Math.max(0, s.cooldownMinutes * 60_000 - (now - since))
  const turnsLeft = Math.max(0, s.cooldownTurns - p.turnsSince)
  const pct = p.percent ?? 0
  const holdLeftMs = p.holdUntil != null ? Math.max(0, p.holdUntil - now) : 0
  const base = { score, floor, isCold, cooldownLeftMs, turnsLeft, holdLeftMs }

  // A hold (a production window) outranks everything, the ceiling included.
  if (holdLeftMs > 0) return { ...base, state: 'held' }

  if (pct >= s.ceilingPercent) return { ...base, state: 'ceiling' }
  if (score < BREAK_SCORE) return { ...base, state: 'no-break' }
  if (pct < floor) return { ...base, state: 'below-floor' }
  if (cooldownLeftMs > 0 || turnsLeft > 0) return { ...base, state: 'cooldown' }

  return { ...base, state: 'ready' }
}

// `/breakpoint hold` takes `HH:MMZ` (the next such UTC time) or a number of
// minutes. Returns epoch ms, or null when the argument is neither.
export function parseHold(arg: string, now: number): number | null {
  const a = arg.trim()
  const clock = a.match(/^([01]?\d|2[0-3]):([0-5]\d)\s*Z$/i)
  if (clock) {
    const d = new Date(now)
    let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), Number(clock[1]), Number(clock[2]))
    if (t <= now) t += 24 * 60 * 60_000
    return t
  }
  const mins = a.match(/^(\d{1,4})\s*(m|min|minutes?)?$/i)
  if (mins && Number(mins[1]) > 0) return now + Number(mins[1]) * 60_000

  return null
}

export const hhmmZ = (t: number): string => new Date(t).toISOString().slice(11, 16) + 'Z'

export const ago = (ms: number): string => {
  const m = Math.max(0, Math.round(ms / 60_000))
  if (m < 1) return 'just now'
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h}h ${String(m % 60).padStart(2, '0')}m ago`

  return `${Math.floor(h / 24)}d ago`
}

export const span = (ms: number): string => {
  const m = Math.max(0, Math.round(ms / 60_000))
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h}h ${String(m % 60).padStart(2, '0')}m`

  return `${Math.floor(h / 24)}d`
}

export const kTokens = (n: number | null): string =>
  n === null ? '?' : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n)

// A window size as the status line says it: 400k, 1M.
export const tokens = (n: number | null): string =>
  n === null ? '?' : n >= 1_000_000 && n % 1_000_000 === 0 ? `${n / 1_000_000}M` : kTokens(n)

export type WindowInfo = Pick<Policy, 'window' | 'modelWindow' | 'autoCompactWindow' | 'windowSource' | 'modelUnresolved'>

// How the status names the window percent is measured against, and where the
// number came from: the environment, the settings, the last compaction this
// session saw, the breakpoint default, or the model window when auto-compact
// is off. When a model name is set but no full id is resolved yet, the per-model
// row was not read, and the status says the model is not known yet — except on
// an explicit environment window, which states its size whatever the model is.
export const windowLabel = (p: WindowInfo): string => {
  if (p.window === null) return 'the window'
  const size = tokens(p.window)
  const where = (() => {
    switch (p.windowSource) {
      case 'env':
        return `the ${size} auto-compact window, from the environment`
      case 'settings':
        return `the ${size} auto-compact window, from the settings`
      case 'reported':
        return `the ${size} auto-compact window, reported by Claude Code`
      case 'learned':
        return `the ${size} auto-compact window, learned from the automatic compaction`
      case 'default':
        return `the ${size} auto-compact window, the breakpoint default`
      case 'off':
        return `the ${size} model window, auto-compact off`
      default:
        return `the ${size} window`
    }
  })()

  return p.modelUnresolved && p.windowSource !== 'off' && p.windowSource !== 'env'
    ? `${where} (model not known yet)`
    : where
}
