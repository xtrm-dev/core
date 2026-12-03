export type QuestionSource = 'journal' | 'chat'

export type Question = {
  qid: string
  q: string
  rec: string
  ref: string
  source: QuestionSource
  askedAt: number
  // The silent-turn count when it was first seen.
  askedTurn: number
  // When a board row was last filed or refreshed for it, as far as the session saw.
  boardAt: number | null
  remindedTurn: number | null
}

export type Promise_ = {
  qid: string
  text: string
  key: string
  at: number
  turn: number
  timerAt: number | null
  journalAt: number | null
  // Kept in chat: the operator pressed Kept, or the agent said so after a reminder.
  keptAt: number | null
  remindedTurn: number | null
}

export type ResolveOutcome = 'kept' | 'dropped' | 'not_a_promise' | 'not_a_question'

// An item the agent cleared with the resolve tool; the operator can undo it.
export type Resolution = {
  qid: string
  kind: 'promise' | 'question'
  text: string
  outcome: ResolveOutcome
  reason: string
  at: number
}

export type Desk = {
  role: string
  silentTurns: number
  totalTurns: number
  lastOperatorAt: number | null
  // End times of the last turns, for the reminder window.
  stops: number[]
  dismissed: string[]
}

declare module 'claude-code' {
  interface PluginState {
    'operator-desk': {
      questions: Shaped<Question[]>
      promises: Shaped<Promise_[]>
      desk: Shaped<Desk>
      resolved: Shaped<Resolution[]>
    }
  }
}
