export type JournalRow = { seq: number; kind: string; at: number; summary: string }

export type PrRow = {
  number: number
  repository: string
  url: string
  state: string | null
  mergedAt: number | null
}

export type Candidate = { ref: string; title: string; state: string; claimedBy: string | null }

export type Claim = { holder: string; expiresAt: number | null }

export type IssueView = {
  id: string
  projectId: string
  ref: string
  title: string
  state: string
  priority: number | null
  success: string
  claim: Claim | null
  journal: JournalRow[]
  prs: PrRow[]
  readAt: number
}

export type BreakKind =
  | 'result'
  | 'milestone'
  | 'handoff'
  | 'pr-merged'
  | 'issue-closed'
  | 'claim-released'

export type BreakEvent = {
  id: string
  kind: BreakKind
  label: string
  detail: string
  at: number
  weight: number
}

export type Queued = { instructions: string; at: number; reason: 'handoff' | 'ceiling' }

export type Policy = {
  lastCompactAt: number | null
  turnsSince: number
  lastTokensBefore: number | null
  lastTokensAfter: number | null
  queued: Queued | null
  nudgedScore: number
  ceilingNudges: number
  /** The context share, measured against the window below. */
  percent: number | null
  /** The window percent is measured against: the auto-compact limit, else the model window. */
  window: number | null
  /** The model's full context window, in tokens. */
  modelWindow: number | null
  /** The auto-compact limit in tokens, when Claude Code states one; null otherwise. */
  autoCompactWindow: number | null
  /** Where the window above came from, for the status line. */
  windowSource: 'env' | 'settings' | 'reported' | 'learned' | 'default' | 'off' | null
  /**
   * True when the person set a model name but no full id is resolved yet — a
   * bare alias with no ANTHROPIC_DEFAULT_<ALIAS>_MODEL, before the first turn
   * states the running model. No per-model row is read then, and the status
   * says the model is not known yet.
   */
  modelUnresolved: boolean
  lastActivityAt: number | null
  /** Epoch ms until which no reminder is sent and nothing compacts; null when no hold. */
  holdUntil: number | null
  /** Who set the hold: the person (command, pane) or the agent (breakpoint_hold tool). */
  holdBy: 'person' | 'agent' | null
  /** Why, as the agent gave it; null for a person's hold. */
  holdReason: string | null
}

declare module 'claude-code' {
  interface PluginState {
    breakpoint: {
      ref: string | null
      issue: Shaped<IssueView | null>
      breaks: Shaped<BreakEvent[]>
      policy: Shaped<Policy>
      candidates: Shaped<Candidate[]>
    }
  }
}
