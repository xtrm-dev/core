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
  percent: number | null
  window: number | null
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
