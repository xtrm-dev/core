import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Desk, Promise_, Question, Resolution, ResolveOutcome } from '../types'
import { sbJson, sbPlace } from './sb'
import { detectQuestions, dueAt, extractPromises, isInjectedText, promiseVerdict, shellQuote } from './detect'

const PANE = 'operator-desk'
// A leading letter or digit: a ref never reads as an option.
const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/

const INITIAL_DESK: Desk = {
  role: 'worker',
  silentTurns: 0,
  totalTurns: 0,
  lastOperatorAt: null,
  stops: [],
  dismissed: [],
}

// Change a tag when that value's fields change: it declines what an earlier
// version stored, which outlives a reload.
const questionsAtom = atom({ plugin: 'operator-desk', key: 'questions' } as const, [], { shape: 'questions-1' })
const promisesAtom = atom({ plugin: 'operator-desk', key: 'promises' } as const, [], { shape: 'promises-2' })
const deskAtom = atom({ plugin: 'operator-desk', key: 'desk' } as const, INITIAL_DESK, { shape: 'desk-1' })
const resolvedAtom = atom({ plugin: 'operator-desk', key: 'resolved' } as const, [] as Resolution[], { shape: 'resolved-1' })

const RESOLVE_TOOL = 'resolve'
const RESOLVE_TOOL_ID = `mcp__operator-desk__${RESOLVE_TOOL}`
const OUTCOMES: readonly ResolveOutcome[] = ['kept', 'dropped', 'not_a_promise', 'not_a_question']

type Settings = {
  questionTurns: number
  promiseTurns: number
  remindRoles: string[]
  questionRefs: string[]
  operatorNames: string[]
  packDir: string
  pollSeconds: number
  substrateCwd: string
}

const list = (v: unknown): string[] =>
  typeof v === 'string'
    ? v
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
    : []

const num = (v: unknown, d: number, min: number, max: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : d

function settingsFrom(options: unknown): Settings {
  const o = (options ?? {}) as Record<string, unknown>
  const roles = list(o.remindRoles)

  return {
    questionTurns: num(o.questionTurns, 5, 0, 1000),
    promiseTurns: num(o.promiseTurns, 5, 0, 1000),
    remindRoles: roles.length ? roles : ['manager', 'lead'],
    questionRefs: list(o.questionRefs).filter(r => SAFE_REF.test(r)),
    operatorNames: list(o.operatorNames),
    packDir: typeof o.packDir === 'string' ? o.packDir : '',
    pollSeconds: num(o.pollSeconds, 120, 15, 3600),
    substrateCwd: typeof o.substrateCwd === 'string' ? o.substrateCwd : '',
  }
}

let settings: Settings = settingsFrom({})
let cwd: string | undefined
let boundRef: string | null = null
let operatorTurn = false
// Promises the agent was just reminded of: its next answer may say kept or dropped.
let askedAbout: string[] = []
let lastError: string | null = null
let refreshing: Promise<void> | null = null

const ago = (ms: number): string => {
  const m = Math.max(0, Math.round(ms / 60_000))
  if (m < 1) return 'just now'
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h}h ${String(m % 60).padStart(2, '0')}m ago`

  return `${Math.floor(h / 24)}d ago`
}

const span = (ms: number): string => ago(ms).replace(' ago', '').replace('just now', '0m')

const home = async ($: EngineInterface): Promise<string> => (await $.env.get('HOME')) ?? ''

const expand = async ($: EngineInterface, p: string): Promise<string> => p.replace(/^~(?=\/)/, await home($))

const packDir = async ($: EngineInterface): Promise<string> =>
  settings.packDir ? expand($, settings.packDir) : `${await home($)}/.xtrm/skills/optional/project-management/project-management`

// Substrate is read live through sb (see sb.ts), from the folder it resolves a
// server checkout in.
let place: string | undefined
let placeResolved = false
const placeOf = async ($: EngineInterface): Promise<string | undefined> => {
  if (!placeResolved) {
    place = await sbPlace($, cwd, settings.substrateCwd)
    placeResolved = true
  }

  return place
}

type JournalEntry = {
  id: string
  sequence: number
  kind: string
  createdAt: number
  semantic?: Record<string, unknown> | null
}

// One read per issue and kind per refresh.
let journalCache = new Map<string, Promise<JournalEntry[]>>()

const journalOf = async ($: EngineInterface, ref: string, kind: string | null, tail: number): Promise<JournalEntry[]> => {
  const key = `${ref}|${kind ?? '*'}|${tail}`
  const hit = journalCache.get(key)
  if (hit) return hit
  const at = await placeOf($)
  const read = sbJson<JournalEntry[]>(
    $,
    ['journal', 'show', ref, ...(kind ? ['--kind', kind] : []), '--tail', String(tail)],
    at,
  ).then(list => (Array.isArray(list) ? list : []))
  journalCache.set(key, read)

  return read
}

const resolveBound = async ($: EngineInterface): Promise<string | null> => {
  const env = (await $.env.get('SUBSTRATE_ISSUE_REF'))?.trim()
  if (env && SAFE_REF.test(env)) return env
  if (!cwd) return null
  const found = await $.fs.ancestors({ names: ['.substrate-issue'], of: cwd }).catch(() => [])
  const ref = found[0]?.content.split('\n')[0]?.trim()

  return ref && SAFE_REF.test(ref) ? ref : null
}

const resolveRole = async ($: EngineInterface): Promise<string> => {
  try {
    const run = await $.process.run(
      ['python3', `${await packDir($)}/scripts/pm_role.py`, 'show', ...(cwd ? ['--dir', cwd] : [])],
      { timeoutMs: 10_000 },
    )

    return run.exitCode === 0 ? (run.stdout.trim().split(/\s+/)[0] ?? 'worker') : 'worker'
  } catch {
    return 'worker'
  }
}

type BlockerRow = {
  id: string
  ref: string
  sequence: number
  created_at: number
  qid: string | null
  q: string | null
  rec: string | null
  summary: string | null
}

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null)

// Open operator blockers: kind=blocker, semantic.for=operator, and no later
// decision on the same issue that names its qid or entry id (pm_question close),
// as operator-questions.py reads them.
const readBlockers = async ($: EngineInterface, refs: string[]): Promise<BlockerRow[]> => {
  const out: BlockerRow[] = []
  for (const ref of refs) {
    const blockers = (await journalOf($, ref, 'blocker', 40)).filter(
      b => String(b.semantic?.for ?? '').toLowerCase() === 'operator',
    )
    if (blockers.length === 0) continue
    const decisions = await journalOf($, ref, 'decision', 80)
    for (const b of blockers) {
      const qid = text(b.semantic?.qid)
      const answered = decisions.some(d => {
        if (d.sequence <= b.sequence) return false
        const body = JSON.stringify(d.semantic ?? {})

        return (qid !== null && body.includes(qid)) || body.includes(b.id)
      })
      if (!answered) {
        out.push({
          id: b.id,
          ref,
          sequence: b.sequence,
          created_at: b.createdAt,
          qid,
          q: text(b.semantic?.q),
          rec: text(b.semantic?.rec),
          summary: text(b.semantic?.summary),
        })
      }
    }
  }

  return out.sort((a, b) => b.created_at - a.created_at).slice(0, 20)
}

// Promises kept in the journal: a later entry on the bound issue naming the key.
const journalKeeps = async ($: EngineInterface, ref: string, p: Promise_): Promise<number | null> => {
  const hit = (await journalOf($, ref, null, 60)).find(
    e => e.createdAt > p.at && JSON.stringify(e.semantic ?? {}).includes(p.key),
  )

  return hit?.createdAt ?? null
}

const doRefresh = async ($: EngineInterface): Promise<void> => {
  journalCache = new Map()
  try {
    boundRef = await resolveBound($)
    const refs = [...new Set([...(boundRef ? [boundRef] : []), ...settings.questionRefs])]
    const rows = await readBlockers($, refs)
    const desk = await read($, deskAtom)
    await update($, questionsAtom, qs => {
      const open = new Map(qs.map(q => [q.qid, q]))
      const fromJournal = new Set<string>()
      for (const r of rows) {
        const qid = r.qid ?? `q-${r.id.slice(-8)}`
        fromJournal.add(qid)
        const known = open.get(qid)
        open.set(qid, {
          qid,
          q: (r.q ?? r.summary ?? r.id).replace(/\s+/g, ' ').trim().slice(0, 300),
          rec: r.rec ?? '',
          ref: r.ref,
          source: 'journal',
          askedAt: known?.askedAt ?? r.created_at,
          askedTurn: known?.askedTurn ?? desk.silentTurns,
          // pm_question add writes the blocker and the board row together.
          boardAt: Math.max(known?.boardAt ?? 0, r.created_at),
          remindedTurn: known?.remindedTurn ?? null,
        })
      }
      // A journal question that is gone has been answered.
      return [...open.values()].filter(q => q.source === 'chat' || fromJournal.has(q.qid))
    })
    if (boundRef) {
      const ps = await read($, promisesAtom)
      for (const p of ps.filter(x => x.journalAt === null && x.timerAt === null && x.keptAt === null)) {
        const at = await journalKeeps($, boundRef, p)
        if (at !== null) {
          await update($, promisesAtom, all => all.map(x => (x.qid === p.qid ? { ...x, journalAt: at } : x)))
        }
      }
    }
    lastError = null
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error)
  }
}

const refresh = ($: EngineInterface): Promise<void> =>
  (refreshing ??= doRefresh($).finally(() => {
    refreshing = null
  }))

const remindsHere = (role: string): boolean =>
  settings.remindRoles.includes('all') || settings.remindRoles.includes(role)

// `cleared` holds the ids the agent resolved. They hide chat items only: a
// journal blocker stays open whatever the agent said about its id, so filing a
// question and clearing it cannot hide it from the operator.
const openQuestions = (qs: readonly Question[], desk: Desk, cleared: readonly string[] = []): Question[] =>
  qs.filter(q => !desk.dismissed.includes(q.qid) && !(q.source === 'chat' && cleared.includes(q.qid)))

const openPromises = (ps: readonly Promise_[], desk: Desk, cleared: readonly string[] = []): Promise_[] =>
  ps.filter(
    p =>
      !desk.dismissed.includes(p.qid) &&
      !cleared.includes(p.qid) &&
      p.timerAt === null &&
      p.journalAt === null &&
      p.keptAt === null,
  )

const clearedIds = async ($: EngineInterface): Promise<string[]> => (await read($, resolvedAtom)).map(r => r.qid)

const questionCommand = async ($: EngineInterface, q: Question, stale: boolean): Promise<string> => {
  const script = shellQuote(`${await packDir($)}/scripts/pm_question.py`)
  if (stale) return `python3 ${script} refresh --id=${shellQuote(q.qid)}`
  const ref = q.ref || boundRef || '<issue-ref>'

  return `python3 ${script} add --id=${shellQuote(q.qid)} --ref=${shellQuote(ref)} --q=${shellQuote(q.q)} --rec=${shellQuote(q.rec || '<your recommendation>')}`
}

// The reminder the agent reads on its next prompt: what pm_question.py files,
// and the board helper hand-off (v2 SKILL D8; references/manager.md "The operator"). No extra turn is spent on it.
const reminderText = async ($: EngineInterface): Promise<string | null> => {
  const [qs, ps, desk, cleared] = await Promise.all([read($, questionsAtom), read($, promisesAtom), read($, deskAtom), clearedIds($)])
  if (!remindsHere(desk.role)) return null
  const lines: string[] = []
  const n = settings.questionTurns
  if (n > 0 && desk.silentTurns >= n) {
    const windowStart = desk.stops.length > n ? (desk.stops[desk.stops.length - n - 1] ?? 0) : 0
    const due = openQuestions(qs, desk, cleared).filter(
      q =>
        desk.silentTurns - (q.source === 'chat' ? q.askedTurn : 0) >= n &&
        (q.remindedTurn === null || desk.silentTurns - q.remindedTurn >= n) &&
        (q.boardAt === null || q.boardAt < windowStart),
    )
    if (due.length) {
      lines.push(
        `[operator-desk] ${desk.silentTurns} turns without an operator reply. Open question(s) with no current Status board row (D8: one @operator comment via the board helper plus a questions row):`,
      )
      for (const [i, q] of due.slice(0, 3).entries()) {
        const stale = q.boardAt !== null
        lines.push(
          `${i + 1}. ${q.q}  (id ${q.qid})\n   ${stale ? 'refresh the stale row' : 'file the row'}: ${await questionCommand($, q, stale)}\n   Jira: hand the board helper an @operator comment for the Jira ticket of ${q.ref || boundRef || '<issue-ref>'}, exact text: ${JSON.stringify(q.q)}`,
        )
      }
      lines.push(`Run it once, then continue your task. If a question is no longer open, ignore it. If one taken from chat was never a question to the operator, call ${RESOLVE_TOOL_ID} with its id, outcome not_a_question and a one-line reason.`)
      await update($, questionsAtom, all =>
        all.map(q => (due.some(d => d.qid === q.qid) ? { ...q, remindedTurn: desk.silentTurns } : q)),
      )
    }
  }
  const pn = settings.promiseTurns
  if (pn > 0) {
    const due = openPromises(ps, desk, cleared).filter(p => desk.totalTurns - p.turn >= pn && p.remindedTurn === null)
    if (due.length) {
      const ref = boundRef ?? '<ref>'
      lines.push(
        `[operator-desk] You promised the operator something bound to a moment, and it has no timer and no journal entry${boundRef ? ` on ${boundRef}` : ''}:`,
      )
      for (const [i, p] of due.slice(0, 3).entries()) lines.push(`${i + 1}. "${p.text}"\n   key: ${p.key} · id ${p.qid}`)
      askedAbout = due.slice(0, 3).map(p => p.qid)
      lines.push(
        `A promise in chat is lost at compaction. For each one: CronCreate a timer that fires it (or name the existing timer's id), and sb journal append ${ref} --kind decision --semantic '{"summary":"promise: <text> due <key>","due_utc":"<UTC>","timer_id":"<cron id>"}'. If one is already kept, dropped, or was never a promise, call ${RESOLVE_TOOL_ID} with its id, the outcome and a one-line reason.`,
      )
      await update($, promisesAtom, all =>
        all.map(p => (due.some(d => d.qid === p.qid) ? { ...p, remindedTurn: desk.totalTurns } : p)),
      )
    }
  }

  return lines.length ? lines.join('\n') : null
}

// A prompt from a press or a command waits on the turn that press is holding:
// queue it from a timer instead.
const sendLater = ($: EngineInterface, text: string): void => {
  $.clock.after(0, () => void $.prompt.submit({ text, asUser: true }))
}

const markKept = async ($: EngineInterface, qids: readonly string[]): Promise<void> => {
  const now = await $.clock.now()
  await update($, promisesAtom, ps => ps.map(p => (qids.includes(p.qid) && p.keptAt === null ? { ...p, keptAt: now } : p)))
}

const answer = async ($: EngineInterface, q: Question, text: string): Promise<void> => {
  const reply = text.trim()
  if (!reply) return
  if (q.source === 'journal' && q.ref) {
    const run = await $.process.run(
      ['python3', `${await packDir($)}/scripts/pm_question.py`, 'close', `--ref=${q.ref}`, `--id=${q.qid}`, `--answer=${reply}`],
      { timeoutMs: 30_000, ...(cwd ? { cwd } : {}) },
    )
    if (run.exitCode !== 0) {
      $.ui.toast(`Answer sent to the agent; closing ${q.qid} failed: ${(run.stderr || run.stdout).trim().slice(0, 120)}`)
      // The journal still holds it open: the agent closes it, and the desk keeps it until then.
      sendLater($, `Answer to "${q.q}" (${q.qid}): ${reply}\n[operator-desk] Closing it in the journal failed; close it with pm_question.py close --ref=${q.ref} --id=${q.qid}.`)

      return
    }
  }
  await update($, questionsAtom, all => all.filter(x => x.qid !== q.qid))
  sendLater($, `Answer to "${q.q}" (${q.qid}): ${reply}`)
}

const dismiss = async ($: EngineInterface, qid: string): Promise<void> => {
  await update($, deskAtom, d => ({ ...d, dismissed: [...d.dismissed, qid].slice(-100) }))
}

const remindPromise = ($: EngineInterface, p: Promise_): void => {
  askedAbout = [p.qid]
  sendLater(
    $,
    `[operator-desk] You promised: "${p.text}" (key ${p.key}, id ${p.qid}). Set a CronCreate timer that fires it and record it in the journal${boundRef ? ` on ${boundRef}` : ''} with its due time and timer id, or call ${RESOLVE_TOOL_ID} with the id, the outcome (kept, dropped, not_a_promise) and a one-line reason.`,
  )
}

// The agent clears an item it can vouch for. Operator blockers from the
// journal are the operator's to answer, so the agent cannot clear those.
const resolveItem = async (
  $: EngineInterface,
  qid: string,
  outcome: ResolveOutcome,
  reason: string,
): Promise<{ text: string } | { deny: string }> => {
  // Read the journal first: a chat question filed with the same id is now a blocker.
  await refresh($)
  const [qs, ps, desk, cleared, now] = await Promise.all([
    read($, questionsAtom),
    read($, promisesAtom),
    read($, deskAtom),
    clearedIds($),
    $.clock.now(),
  ])
  const q = qs.find(x => x.qid === qid)
  if (q?.source === 'journal') {
    return { deny: `${qid} is an operator blocker in the journal (${q.ref}); only the operator's answer closes it.` }
  }
  const openQ = openQuestions(qs, desk, cleared).find(x => x.qid === qid)
  const openP = openPromises(ps, desk, cleared).find(x => x.qid === qid)
  if (!openQ && !openP) {
    const open = [...openPromises(ps, desk, cleared).map(x => x.qid), ...openQuestions(qs, desk, cleared).map(x => x.qid)]
    return { deny: `No open item ${qid}. Open ids: ${open.join(', ') || 'none'}.` }
  }
  if (openP && outcome === 'not_a_question') return { deny: `${qid} is a promise: use kept, dropped or not_a_promise.` }
  if (openQ && outcome !== 'not_a_question') return { deny: `${qid} is a question: the only outcome is not_a_question.` }
  // The clear lives only in its own record: it never touches the operator's
  // dismissals or Kept marks, so Undo removes exactly what it added.
  askedAbout = askedAbout.filter(x => x !== qid)
  const item: Resolution = { qid, kind: openP ? 'promise' : 'question', text: openP?.text ?? openQ?.q ?? '', outcome, reason, at: now }
  await update($, resolvedAtom, list => [...list.filter(r => r.qid !== qid), item].slice(-100))

  return { text: `Resolved ${qid} as ${outcome}; the operator sees it in /desk and can undo it.` }
}

const undoResolve = async ($: EngineInterface, r: Resolution): Promise<void> => {
  await update($, resolvedAtom, list => list.filter(x => x.qid !== r.qid))
}

export const register: Register = (on, options) => {
  settings = settingsFrom(options)

  on('session.start', async ($, e, next) => {
    cwd = e.cwd
    await $.command.register({ name: 'desk', description: 'Show questions waiting on you and promises made to you' })
    await $.tool.register({
      name: RESOLVE_TOOL,
      isDeferred: false,
      description: [
        'Clear an item operator-desk tracks when you can vouch for it: a promise you kept or dropped, a sentence it misread as a promise (not_a_promise), or a chat line it misread as a question to the operator (not_a_question).',
        'Give the id from the reminder and a one-line reason; the operator sees it in /desk and can undo it.',
        'Operator blockers filed in the journal are not yours to clear: only the operator\'s answer closes them. Do not use this to silence a real open promise; set its timer instead.',
      ].join(' '),
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'The item id from the reminder (q-… or p-…).' },
          outcome: { type: 'string', enum: [...OUTCOMES], description: 'kept, dropped, not_a_promise, or not_a_question.' },
          reason: { type: 'string', description: 'One line on why, shown to the operator.' },
        },
        required: ['id', 'outcome', 'reason'],
      },
    }).catch(() => undefined) // fail open: the desk works without the tool
    const role = await resolveRole($)
    await update($, deskAtom, d => ({ ...d, role }))
    await refresh($)
    $.clock.every(settings.pollSeconds * 1000, () => void refresh($))

    return next(e)
  })

  on('tool.run', { tool: RESOLVE_TOOL_ID }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const id = typeof input.id === 'string' ? input.id.trim() : ''
    const outcome = input.outcome as ResolveOutcome
    const reason = typeof input.reason === 'string' ? input.reason.trim().slice(0, 300) : ''
    if (!id || !OUTCOMES.includes(outcome) || !reason) return { deny: 'id, outcome and reason are required; nothing was cleared.' }
    const out = await resolveItem($, id, outcome, reason)

    // The host takes a string result, never an object (CORE-2930).
    return 'deny' in out ? out : { result: out.text, text: out.text }
  }).catch(() => ({ deny: 'operator-desk failed to clear the item; nothing changed.' }))

  on('command.run', { command: 'desk' }, async $ => {
    await $.ui.open({ id: PANE, title: 'Operator desk' })

    return { text: 'Operator desk opened.' }
  })

  on('prompt.submit', async ($, e, next) => {
    const kind = e.origin.kind
    const isOperator =
      !e.isMeta && (kind === 'composer' || kind === 'bridge' || kind === 'sdk') && !isInjectedText(e.text)
    operatorTurn = isOperator
    if (isOperator) {
      const now = await $.clock.now()
      await update($, deskAtom, d => ({ ...d, silentTurns: 0, lastOperatorAt: now }))
      // The operator is talking: questions asked in chat are theirs to answer now.
      await update($, questionsAtom, qs => qs.filter(q => q.source !== 'chat'))
      await update($, questionsAtom, qs => qs.map(q => ({ ...q, remindedTurn: null })))
    }
    const note = await reminderText($)

    return next(note ? { ...e, context: [...(e.context ?? []), note] } : e)
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    const ran = await next(e)
    if (e.agentId) return ran
    const now = await $.clock.now()
    const counts = !operatorTurn
    operatorTurn = false
    await update($, deskAtom, d => ({
      ...d,
      silentTurns: d.silentTurns + (counts ? 1 : 0),
      totalTurns: d.totalTurns + 1,
      stops: [...d.stops, now].slice(-50),
    }))
    const desk = await read($, deskAtom)
    const asked = await detectQuestions(e.answer, settings.operatorNames)
    if (asked.length) {
      await update($, questionsAtom, qs => {
        const known = new Set(qs.map(q => q.qid))
        const fresh: Question[] = asked
          .filter(a => !known.has(a.qid))
          .map(a => ({
            qid: a.qid,
            q: a.q,
            rec: '',
            ref: '',
            source: 'chat',
            askedAt: now,
            askedTurn: desk.silentTurns,
            boardAt: null,
            remindedTurn: null,
          }))

        return [...qs, ...fresh].slice(-30)
      })
    }
    if (askedAbout.length) {
      const verdict = promiseVerdict(e.answer)
      if (verdict === 'kept') await markKept($, askedAbout)
      if (verdict === 'dropped') {
        const gone = askedAbout
        await update($, deskAtom, d => ({ ...d, dismissed: [...d.dismissed, ...gone].slice(-100) }))
      }
      askedAbout = []
    }
    const made = await extractPromises(e.answer)
    if (made.length) {
      await update($, promisesAtom, ps => {
        const known = new Set(ps.map(p => p.qid))
        const fresh: Promise_[] = made
          .filter(m => !known.has(m.qid))
          .map(m => ({ ...m, at: now, turn: desk.totalTurns, timerAt: null, journalAt: null, keptAt: null, remindedTurn: null }))

        return [...ps, ...fresh].slice(-40)
      })
    }

    return ran
  }).catch(($, e, next) => next(e))

  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    if (ran.deny !== undefined || ran.isError === true) return ran
    const now = await $.clock.now()
    if (e.tool === 'CronCreate') {
      // A later timer keeps every earlier promise, as promise-check.py counts it.
      await update($, promisesAtom, ps => ps.map(p => (p.timerAt === null && p.at <= now ? { ...p, timerAt: now } : p)))
    } else if (e.tool === 'Bash') {
      const m = e.command.match(/pm_question\.py\s+(add|refresh|close)\b[\s\S]*?--id\s+(q-[0-9a-f]{8})/)
      if (m?.[2]) {
        const qid = m[2]
        if (m[1] === 'close') {
          await update($, questionsAtom, qs => qs.filter(q => q.qid !== qid))
        } else {
          await update($, questionsAtom, qs => qs.map(q => (q.qid === qid ? { ...q, boardAt: now } : q)))
        }
      }
      if (/pm_question\.py|\bsb\s+journal\b/.test(e.command)) void refresh($)
    }

    return ran
  }).catch(($, e, next) => next(e))

  // ---------------------------------------------------------------- drawing

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const [qs, ps, desk, now] = await Promise.all([
      read($, questionsAtom),
      read($, promisesAtom),
      read($, deskAtom),
      $.clock.now(),
    ])
    const cleared = await clearedIds($)
    const questions = openQuestions(qs, desk, cleared)
    const promises = openPromises(ps, desk, cleared)
    if (questions.length === 0 && promises.length === 0) return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    const oldest = questions.reduce((m, q) => Math.min(m, q.askedAt), Infinity)
    const firstDue = promises
      .map(p => ({ p, due: dueAt(p.key, p.at) }))
      .sort((a, b) => (a.due ?? Infinity) - (b.due ?? Infinity))[0]
    const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
    const lead = questions.length ? plural(questions.length, 'question') : plural(promises.length, 'promise')
    const detail = [
      questions.length ? `waiting on you · oldest ${span(now - oldest)}` : 'without a timer',
      questions.length && promises.length ? `${plural(promises.length, 'promise')} without a timer` : '',
    ]
      .filter(Boolean)
      .join(' · ')
    const due = firstDue?.due != null ? firstDue : null
    const open = () => $.ui.open({ id: PANE, title: 'Operator desk' })

    // One line on every surface: the detail is the part that gives way.
    return (
      <Box flexDirection="row" alignItems="center" gap={1} width="100%" overflow="hidden">
        <Button key="open" plain label={lead} onPress={open}>
          <Text bold>{lead}</Text>
        </Button>
        <Box flexGrow={1} flexShrink={1} minWidth={0} overflow="hidden">
          <Text dimColor wrap="truncate-end" maxLines={1}>
            {detail}
          </Text>
        </Box>
        {due && due.due !== null && (
          <Box flexShrink={0}>
            <Text color={due.due < now ? 'error' : 'warning'} maxLines={1}>
              {due.p.key} {due.due < now ? 'overdue' : `in ${span(due.due - now)}`}
            </Text>
          </Box>
        )}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input } = $.ui.resolve(e)
    const [qs, ps, desk, resolved, now] = await Promise.all([
      read($, questionsAtom),
      read($, promisesAtom),
      read($, deskAtom),
      read($, resolvedAtom),
      $.clock.now(),
    ])
    const cleared = resolved.map(r => r.qid)
    const questions = openQuestions(qs, desk, cleared)
    const promises = ps.filter(p => !desk.dismissed.includes(p.qid) && !cleared.includes(p.qid))
    const reminds = remindsHere(desk.role)

    if (e.props.placement === 'widget') {
      return (
        <Box flexDirection="column">
          <Text bold>{questions.length} waiting on you</Text>
          <Text dimColor>{openPromises(ps, desk, cleared).length} promises without a timer</Text>
        </Box>
      )
    }

    return (
      <Box flexDirection="column" gap={1}>
        <Text dimColor>
          {desk.role}
          {boundRef ? ` · ${boundRef}` : ''} · {desk.silentTurns} turns since your last reply
          {reminds ? '' : ' · reminders off for this role'}
        </Text>

        <Box flexDirection="column" gap={1}>
          <Text weight="semibold">Waiting on you</Text>
          {questions.length === 0 && <Text dimColor>No open questions.</Text>}
          {questions.map(q => (
            <Box flexDirection="column">
              <Text>{q.q}</Text>
              <Text dimColor>
                {[
                  q.ref || 'asked in chat',
                  ago(now - q.askedAt),
                  q.source === 'journal' ? (q.boardAt ? 'on the board' : 'not on the board') : 'not filed',
                ].join(' · ')}
              </Text>
              {q.rec && <Text dimColor>Recommendation: {q.rec}</Text>}
              <Box flexDirection="row" gap={1} marginTop={1}>
                <Box flexGrow={1}>
                  <Input
                    key={`answer-${q.qid}`}
                    placeholder="Answer…"
                    submitLabel="Send"
                    onSubmit={value => answer($, q, value)}
                  />
                </Box>
                <Button key={`dismiss-${q.qid}`} plain label="Dismiss" onPress={() => dismiss($, q.qid)} />
              </Box>
            </Box>
          ))}
        </Box>

        <Box flexDirection="column" gap={1}>
          <Text weight="semibold">Promises</Text>
          {promises.length === 0 && <Text dimColor>No promises tracked.</Text>}
          {promises.map(p => {
            const due = dueAt(p.key, p.at)
            const kept = p.timerAt !== null || p.journalAt !== null || p.keptAt !== null

            return (
              <Box flexDirection="column">
                <Text dimColor={kept}>{p.text}</Text>
                <Text dimColor>
                  {[
                    due === null ? `on: ${p.key}` : due < now ? `${p.key}, overdue` : `${p.key}, in ${span(due - now)}`,
                    ...(p.keptAt !== null
                      ? [`kept ${ago(now - p.keptAt)}`]
                      : [
                          p.timerAt !== null ? 'timer set' : 'no timer',
                          p.journalAt !== null ? 'in the journal' : 'not in the journal',
                        ]),
                  ].join(' · ')}
                </Text>
                {!kept && (
                  <Box flexDirection="row" gap={2}>
                    <Button key={`kept-${p.qid}`} plain label="Kept" onPress={() => markKept($, [p.qid])} />
                    <Button key={`remind-${p.qid}`} plain label="Remind agent" onPress={() => remindPromise($, p)} />
                    <Button key={`dismiss-${p.qid}`} plain label="Dismiss" onPress={() => dismiss($, p.qid)} />
                  </Box>
                )}
              </Box>
            )
          })}
        </Box>

        {resolved.length > 0 && (
          <Box flexDirection="column" gap={1}>
            <Text weight="semibold">Cleared by the agent</Text>
            {resolved
              .slice()
              .reverse()
              .map(r => (
                <Box flexDirection="column">
                  <Text dimColor>{r.text}</Text>
                  <Text dimColor>
                    {r.outcome.replaceAll('_', ' ')} · {ago(now - r.at)} · {r.reason}
                  </Text>
                  <Button key={`undo-${r.qid}`} plain label="Undo" onPress={() => undoResolve($, r)} />
                </Box>
              ))}
          </Box>
        )}

        <Box flexDirection="row" gap={2}>
          <Button key="refresh" plain label="Refresh" onPress={() => refresh($)} />
        </Box>
        {lastError && <Text color="error">{lastError}</Text>}
      </Box>
    )
  })
}
