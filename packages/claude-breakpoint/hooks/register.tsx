import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { BreakEvent, BreakKind, IssueView, Policy } from '../types'
import {
  WEIGHTS,
  ago,
  evaluate,
  hhmmZ,
  parseHold,
  kTokens,
  scoreOf,
  settingsFrom,
  span,
  windowLabel,
  type Settings,
  type Verdict,
} from './policy'
import { learnFrom, measure, resolveLimit, type CompactWindow } from './autocompact'
import { sbJson, sbPlace, sbPlaceOf } from './sb'
import { claimIn, mergeIn, splitCommands } from './shell'
import { appendHandoff, candidateIssues, claimedBy, isSafeRef, projectIdOf, readIssue } from './substrate'

const PLUGIN = 'breakpoint'
const PANE = 'breakpoint'
const TOOL = 'checkpoint_and_compact'
const TOOL_ID = `mcp__${PLUGIN}__${TOOL}`
const HOLD_TOOL = 'breakpoint_hold'
const HOLD_TOOL_ID = `mcp__${PLUGIN}__${HOLD_TOOL}`
// An agent's hold is capped so a forgotten one cannot switch the mod off for the day.
const AGENT_HOLD_MAX_MS = 6 * 60 * 60_000

const INITIAL_POLICY: Policy = {
  lastCompactAt: null,
  turnsSince: 0,
  lastTokensBefore: null,
  lastTokensAfter: null,
  queued: null,
  nudgedScore: 0,
  ceilingNudges: 0,
  percent: null,
  window: null,
  modelWindow: null,
  autoCompactWindow: null,
  windowSource: null,
  modelUnresolved: false,
  lastActivityAt: null,
  holdUntil: null,
  holdBy: null,
  holdReason: null,
}

const refAtom = atom({ plugin: 'breakpoint', key: 'ref' } as const, null)
// Change a tag when that value's fields change: it declines what an earlier
// version stored, which outlives a reload.
const issueAtom = atom({ plugin: 'breakpoint', key: 'issue' } as const, null, { shape: 'issue-1' })
const candidatesAtom = atom({ plugin: 'breakpoint', key: 'candidates' } as const, [], {
  shape: 'candidates-1',
})
const breaksAtom = atom({ plugin: 'breakpoint', key: 'breaks' } as const, [], { shape: 'breaks-1' })
const policyAtom = atom({ plugin: 'breakpoint', key: 'policy' } as const, INITIAL_POLICY, {
  shape: 'policy-5',
})

const CLOSED = new Set(['done', 'cancelled', 'archived'])

const KIND_LABEL: Partial<Record<string, string>> = {
  result: 'result recorded',
  milestone: 'milestone',
  handoff: 'handoff written',
}

const KIND_COLOR: Partial<Record<string, string>> = {
  result: 'success',
  milestone: 'suggestion',
  handoff: 'claude',
  decision: 'remember',
  blocker: 'error',
  checkpoint: 'inactive',
}

const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined

let settings: Settings = settingsFrom({})

// Module state: what the last read of Substrate saw, so the next read can
// tell new events from history. A reload seeds it again, silently.
let cwd: string | undefined
let startedAt = 0
let issueId: string | null = null
let baselineSeq = 0
let lastState: string | null = null
let hadClaim = false
let lastError: string | null = null
let refreshing: Promise<void> | null = null
// PRs already merged when an issue is first read; never counted as breaks.
let seededPrs = new Set<string>()

// The threshold Claude Code reported when it compacted (thresholdTokens), and
// the preTokens of an automatic compaction this session saw. The host sends
// only { cwd, surface, isInteractive } at session start (probed on 2.1.346), so
// there is no transcript path and no model id there: these two come from the
// compaction, which is the only place Claude Code states its real window.
let reported: number | null = null
let learned: number | null = null
// The full id of the model the running turn reports (turn.complete usage.model,
// probed on a live 2.1.346 session). Session start states no model id, so this
// is what finds the modelSettings row /autocompact wrote under the full id when
// the settings file names an alias ("model": "opus").
let runningModel: string | null = null
// A compaction this mod queued is not evidence of Claude Code's own threshold,
// and the host may label that request however it likes (including 'auto'), so
// the flag — not the trigger alone — decides. runCompaction clears it in a
// finally, and the handler clears it too.
let modCompacting = false

// The folder sb runs in (see sb.ts), and the project it resolves to there.
let place: string | undefined
let placeResolved = false
const placeOf = async ($: EngineInterface): Promise<string | undefined> => {
  if (!placeResolved) {
    place = await sbPlace($, cwd, settings.substrateCwd)
    placeResolved = true
  }

  return place
}

const placeProject = async ($: EngineInterface, at: string | undefined): Promise<string> => {
  const info = await sbJson<{ id?: string }>($, ['project', 'show'], at).catch(() => null)

  return info?.id ?? 'prj_core'
}

const addBreaks = async ($: EngineInterface, events: BreakEvent[]): Promise<void> => {
  if (events.length === 0) return
  const { lastCompactAt } = await read($, policyAtom)
  await update($, breaksAtom, list => {
    const ids = new Set(list.map(b => b.id))
    const fresh = events.filter(b => !ids.has(b.id) && (lastCompactAt === null || b.at > lastCompactAt))

    return [...list, ...fresh].slice(-20)
  })
}

const HOLDER_MISS_MS = 10 * 60_000
let holderMiss: { holder: string; at: number } | null = null

const resolveRef = async ($: EngineInterface): Promise<string | null> => {
  const fromEnv = str(await $.env.get('SUBSTRATE_ISSUE_REF'))
  if (fromEnv && isSafeRef(fromEnv)) return fromEnv
  if (cwd) {
    const found = await $.fs.ancestors({ names: ['.substrate-issue'], of: cwd }).catch(() => [])
    const fromFile = str(found[0]?.content.split('\n')[0])
    if (fromFile && isSafeRef(fromFile)) return fromFile
  }
  // A claim this session's holder already has, made before the mod loaded.
  // The holder is only compared, never passed to sb. A miss is remembered for
  // ten minutes, so an unbound session does not read the board on every poll.
  const holder = str(await $.env.get('SUBSTRATE_HOLDER'))
  const now = await $.clock.now()
  if (holder && holder.length <= 200 && !(holderMiss && holderMiss.holder === holder && now - holderMiss.at < HOLDER_MISS_MS)) {
    const place = await placeOf($)
    const project = await placeProject($, place)
    const fromClaim = await claimedBy($, place, project, holder, now).catch(() => null)
    if (fromClaim) return fromClaim
    holderMiss = { holder, at: now }
  }
  return null
}

const detect = (prev: string | null, view: IssueView): BreakEvent[] => {
  const out: BreakEvent[] = []
  if (prev !== view.id) return out
  for (const row of view.journal) {
    if (row.seq <= baselineSeq) continue
    const kind = row.kind as BreakKind
    const weight = WEIGHTS[kind]
    if (!weight || !KIND_LABEL[row.kind]) continue
    out.push({
      id: `j:${view.id}:${row.seq}`,
      kind,
      label: KIND_LABEL[row.kind] ?? row.kind,
      detail: row.summary,
      at: row.at || view.readAt,
      weight,
    })
  }
  for (const pr of view.prs) {
    if (pr.mergedAt === null || seededPrs.has(`pr:#${pr.number}`)) continue
    out.push({
      id: `pr:#${pr.number}`,
      kind: 'pr-merged',
      label: `PR #${pr.number} merged`,
      detail: pr.url,
      at: pr.mergedAt,
      weight: WEIGHTS['pr-merged'],
    })
  }
  if (lastState !== null && !CLOSED.has(lastState) && CLOSED.has(view.state)) {
    out.push({
      id: `closed:${view.id}:${view.readAt}`,
      kind: 'issue-closed',
      label: `issue ${view.state}`,
      detail: view.title,
      at: view.readAt,
      weight: WEIGHTS['issue-closed'],
    })
  }
  if (hadClaim && view.claim === null) {
    out.push({
      id: `released:${view.id}:${view.readAt}`,
      kind: 'claim-released',
      label: 'claim released',
      detail: view.title,
      at: view.readAt,
      weight: WEIGHTS['claim-released'],
    })
  }

  return out
}

const doRefresh = async ($: EngineInterface): Promise<void> => {
  let ref = await read($, refAtom)
  if (!ref) {
    ref = await resolveRef($)
    if (ref) await update($, refAtom, () => ref)
  }
  if (!ref) {
    await update($, issueAtom, () => null)
    const now = await $.clock.now()
    try {
      const place = await placeOf($)
      const list = await candidateIssues($, place, await placeProject($, place))
      lastError = null
      await update($, candidatesAtom, () => list)
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }

    return
  }
  const now = await $.clock.now()
  try {
    const view = await readIssue($, await placeOf($), ref, now)
    lastError = null
    if (!view) {
      lastError = `${ref} is not in the Substrate database`
      await update($, issueAtom, () => null)

      return
    }
    const isSame = issueId === view.id
    const events = detect(issueId, view)
    if (!isSame) {
      // A new issue (or the first read): its past is history, not a break.
      // PRs merged before now are history too.
      await update($, breaksAtom, list => list.filter(b => !b.id.startsWith('pr:')))
    }
    issueId = view.id
    baselineSeq = Math.max(baselineSeq * Number(isSame), ...view.journal.map(j => j.seq))
    lastState = view.state
    hadClaim = view.claim !== null
    await update($, issueAtom, () => view)
    if (isSame) {
      await addBreaks($, events)
    } else {
      const merged = view.prs.filter(p => p.mergedAt !== null).map(p => `pr:#${p.number}`)
      seededPrs = new Set(merged)
    }
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error)
  }
}

// Follow an issue for this session (null stops following). Writes nothing to
// Substrate: the binding lives in the session's state.
const follow = async ($: EngineInterface, ref: string | null): Promise<void> => {
  if (ref !== null && !isSafeRef(ref)) return
  await update($, refAtom, () => ref)
  await update($, issueAtom, () => null)
  issueId = null
  baselineSeq = 0
  await refresh($)
}

const refresh = ($: EngineInterface): Promise<void> =>
  (refreshing ??= doRefresh($).finally(() => {
    refreshing = null
  }))

// What Claude Code states about its auto-compact window, remembered for a
// minute: /autocompact can change it mid-session, and the read is three files.
const LIMIT_TTL_MS = 60_000
let limitCache: { at: number; value: CompactWindow } | null = null
const compactWindow = async ($: EngineInterface, now: number): Promise<CompactWindow> => {
  if (limitCache && now - limitCache.at < LIMIT_TTL_MS) return limitCache.value
  const value = await resolveLimit($, cwd, {
    reported,
    learned,
    fallback: settings.compactWindowTokens,
    running: runningModel,
  })
  limitCache = { at: now, value }

  return value
}

// The full id of the model the turn ran, as the host states it on turn.complete.
// The field is read defensively: a host that states no model leaves it null and
// the window falls through to the learned or default source.
const turnModel = (e: unknown): string | null => {
  if (!e || typeof e !== 'object') return null
  const usage = (e as { usage?: unknown }).usage
  if (!usage || typeof usage !== 'object') return null
  const model = (usage as { model?: unknown }).model

  return typeof model === 'string' && model.trim().length > 0 ? model.trim() : null
}

const usage = async ($: EngineInterface): Promise<void> => {
  const { context } = await $.session.usage()
  const modelWindow = context.window ?? null
  const now = await $.clock.now()
  const found = await compactWindow($, now)
  const m = measure(modelWindow, context.percent ?? null, found)
  await update($, policyAtom, p => ({
    ...p,
    percent: m.percent ?? p.percent,
    window: m.window ?? p.window,
    modelWindow: m.modelWindow ?? p.modelWindow,
    autoCompactWindow: m.limit,
    windowSource: m.source,
    modelUnresolved: found.modelUnresolved === true,
  }))
}

const verdict = async ($: EngineInterface): Promise<Verdict> => {
  const [p, breaks, now] = await Promise.all([read($, policyAtom), read($, breaksAtom), $.clock.now()])

  return evaluate(p, breaks.filter(b => !seededPrs.has(b.id)), settings, now, startedAt)
}

const instructionsFor = (issue: IssueView | null, extra: string | undefined, seq: number | null): string =>
  [
    issue
      ? `This session works on Substrate issue ${issue.ref} (${issue.title}).`
      : 'This session is not bound to a Substrate issue.',
    seq !== null && issue ? `The handoff is journal entry ${seq} on ${issue.ref}; it holds the goal and the next action.` : '',
    'Keep verbatim: the issue ref, the goal prompt, open promises with their UTC times and timer ids, commit SHAs, PR numbers, ids, file paths, and every operator decision or word not yet applied.',
    issue ? `After the compaction, resume with \`sb issue resume ${issue.ref}\` and renew the claim if it is close to expiring.` : '',
    extra ?? '',
  ]
    .filter(Boolean)
    .join('\n')

let attempts = 0
const runCompaction = async ($: EngineInterface): Promise<void> => {
  const { queued } = await read($, policyAtom)
  if (!queued) return
  try {
    modCompacting = true
    const res = await $.session.compact({ instructions: queued.instructions })
    attempts = 0
    if (res.skip !== undefined) {
      await update($, policyAtom, p => ({ ...p, queued: null }))
      $.ui.toast(`Compaction skipped: ${res.skip}`)
    }
  } catch {
    // Rejects while a turn runs: try again shortly.
    attempts += 1
    if (attempts <= 10) {
      $.clock.after(2000, () => void runCompaction($))
    } else {
      attempts = 0
      await update($, policyAtom, p => ({ ...p, queued: null }))
      $.ui.toast('Compaction did not start; the session stayed busy.')
    }
  } finally {
    // A rejected, retried or answered-elsewhere request must not leave the
    // next automatic compaction looking like this mod's own.
    modCompacting = false
  }
}

// Queues the prompt from a timer: a command or a press is still holding the
// turn the prompt would wait on.
const requestCheckpoint = async ($: EngineInterface): Promise<void> => {
  const ref = await read($, refAtom)
  const text = `Checkpoint now${ref ? ` on ${ref}` : ''}: write the handoff (summary, goal, next action, open promises) and call ${TOOL_ID}.`
  $.clock.after(0, () => void $.prompt.submit({ text }))
}

// A compaction happened: restart the cooldown, drop the queue and the breaks.
// Both session.compact and PostCompact land here for one compaction; the
// second, seconds later, keeps the token counts the first one recorded.
const markCompacted = async (
  $: EngineInterface,
  tokens: { before: number | null; after: number | null } | null,
): Promise<void> => {
  const now = await $.clock.now()
  await update($, policyAtom, p => {
    const isRepeat = p.lastCompactAt !== null && now - p.lastCompactAt < 5_000

    return {
      ...p,
      lastCompactAt: now,
      turnsSince: 0,
      lastTokensBefore: tokens ? tokens.before : isRepeat ? p.lastTokensBefore : null,
      lastTokensAfter: tokens ? tokens.after : isRepeat ? p.lastTokensAfter : null,
      queued: null,
      nudgedScore: 0,
      ceilingNudges: 0,
    }
  })
  await update($, breaksAtom, () => [])
}

// A tool's result is what the model reads: the host takes a string (or
// content blocks), never an object, and refuses the whole call otherwise
// (CORE-2930). The same words go to the hooks as text.
const answer = (text: string) => ({ result: text, text })

export const register: Register = (on, options) => {
  settings = settingsFrom(options)

  on('session.start', async ($, e, next) => {
    cwd = e.cwd
    reported = null
    learned = null
    runningModel = null
    modCompacting = false
    const first = await $.session.usage()
    startedAt = first.startedAt
    limitCache = null
    // The window is known before any turn reports the context: the status line
    // can name it without pretending to know the share.
    const found = await compactWindow($, await $.clock.now())
    const m = measure(first.context?.window ?? null, null, found)
    await update($, policyAtom, p => ({
      ...p,
      window: m.window ?? p.window,
      modelWindow: m.modelWindow ?? p.modelWindow,
      autoCompactWindow: m.limit,
      windowSource: m.source,
      modelUnresolved: found.modelUnresolved === true,
    }))
    await $.tool.register({
      name: TOOL,
      isDeferred: false,
      description: [
        'Record a checkpoint handoff on the Substrate issue this session works on, then compact the conversation when the current turn ends.',
        'Call it at a natural break (a result recorded, a PR merged, an issue closed), or when the breakpoint reminder asks.',
        'Give the handoff in full: what it holds is what survives the compaction. After the call, end the turn with a one-line status; the compaction starts on its own.',
        'Do not call it mid-flight, while a tool, worker or deploy you are waiting on is still running.',
      ].join(' '),
      inputSchema: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: 'What was done since the last handoff, and the state now.' },
          goal: { type: 'string', description: 'The goal prompt to carry over, verbatim.' },
          next: { type: 'string', description: 'The next action after the compaction.' },
          open_promises: {
            type: 'array',
            description: 'Promises made and not yet kept.',
            items: {
              type: 'object',
              properties: {
                promise: { type: 'string' },
                due_utc: { type: 'string' },
                timer_id: { type: 'string' },
              },
              required: ['promise'],
            },
          },
          completed: { type: 'array', items: { type: 'string' } },
          blocked: { type: 'array', items: { type: 'string' } },
          keep: { type: 'string', description: 'Anything else the summary must keep.' },
          ref: { type: 'string', description: 'The issue ref, when not the bound one.' },
        },
        required: ['summary', 'next'],
      },
    })
    await $.tool.register({
      name: HOLD_TOOL,
      isDeferred: false,
      description: [
        'Pause breakpoint around a production window or other critical stretch: no checkpoint reminders and no compaction, not even past the ceiling, until the given time.',
        'Set it before a window you must not compact within (the project rule is 20 minutes either side), with the reason. At most 6 hours.',
        'Clear it early with { clear: true }. A hold the person set stands; you cannot shorten or clear it.',
      ].join(' '),
      inputSchema: {
        type: 'object',
        properties: {
          until: { type: 'string', description: 'When the hold ends: HH:MMZ in UTC (the next such time), or a number of minutes from now.' },
          reason: { type: 'string', description: 'Why, shown to the person (for example "deploy window at 18:00Z").' },
          clear: { type: 'boolean', description: 'true clears your own hold instead of setting one.' },
        },
      },
    })
    await $.command.register({ name: 'breakpoint', description: 'Checkpoint now; `hold <HH:MMZ|minutes>` or `resume` pauses reminders around a window' })
    await $.command.register({ name: 'issue', description: 'Show the Substrate issue this session works on' })

    const resolved = await resolveRef($)
    if (resolved) await update($, refAtom, () => resolved)
    await refresh($)
    $.clock.every(settings.pollSeconds * 1000, () => void refresh($))

    return next(e)
  })

  on('command.run', { command: 'issue' }, async $ => {
    await $.ui.open({ id: PANE, title: 'Issue' })

    return { text: 'Issue pane opened.' }
  })

  on('command.run', { command: 'breakpoint' }, async ($, e) => {
    const [verb, ...rest] = e.args.trim().split(/\s+/)
    if (verb === 'hold') {
      const now = await $.clock.now()
      const until = parseHold(rest.join(' '), now)
      if (until === null) return { text: 'Usage: /breakpoint hold <HH:MMZ|minutes>' }
      await update($, policyAtom, p => ({ ...p, holdUntil: until, holdBy: 'person' as const, holdReason: null, queued: null, ceilingNudges: 0 }))

      return { text: `Breakpoint held until ${hhmmZ(until)}: no reminders or compactions until then.` }
    }
    if (verb === 'resume') {
      await update($, policyAtom, p => ({ ...p, holdUntil: null, holdBy: null, holdReason: null }))

      return { text: 'Breakpoint hold cleared.' }
    }
    const p = await read($, policyAtom)
    if (p.queued) return { text: 'A compaction is already queued for the end of this turn.' }
    // The command holds the turn; a prompt awaited here would wait on it forever.
    $.clock.after(0, () => void requestCheckpoint($))
    const pct = p.percent === null ? '?' : `${Math.round(p.percent)}%`

    return { text: `Checkpoint requested. Context ${pct} of ${windowLabel(p)}.` }
  })

  on('tool.run', { tool: HOLD_TOOL_ID }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    if (input.clear === true) {
      const { holdBy } = await read($, policyAtom)
      if (holdBy === 'person') return { deny: 'The hold was set by the person; only they can clear it (/breakpoint resume).' }
      await update($, policyAtom, p => ({ ...p, holdUntil: null, holdBy: null, holdReason: null }))

      return answer('Breakpoint hold cleared: reminders and compaction resume.')
    }
    const reason = str(input.reason)
    if (!reason) return { deny: 'reason is required (for example: "deploy window at 18:00Z").' }
    const now = await $.clock.now()
    const until = parseHold(str(input.until) ?? '', now)
    if (until === null) return { deny: 'until must be HH:MMZ (UTC) or a number of minutes.' }
    if (until - now > AGENT_HOLD_MAX_MS) return { deny: 'A hold can last at most 6 hours; ask the person for a longer one.' }
    const { holdBy, holdUntil } = await read($, policyAtom)
    if (holdBy === 'person' && holdUntil !== null && holdUntil > until) {
      return answer(`The person already holds breakpoint until ${hhmmZ(holdUntil)}; that hold stands.`)
    }
    await update($, policyAtom, p => ({ ...p, holdUntil: until, holdBy: 'agent' as const, holdReason: reason, queued: null, ceilingNudges: 0 }))

    return answer(`Breakpoint held until ${hhmmZ(until)}: no checkpoint reminders and no compaction until then. Clear it early with ${HOLD_TOOL_ID} { clear: true }.`)
  }).catch(() => ({ deny: 'breakpoint failed to set the hold; nothing changed.' }))

  on('tool.run', { tool: TOOL_ID }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const summary = str(input.summary)
    const nextAction = str(input.next)
    if (!summary || !nextAction) return { deny: 'summary and next are required; nothing was recorded or queued.' }
    const asked = str(input.ref)
    if (asked && isSafeRef(asked) && asked !== (await read($, refAtom))) {
      const found = await readIssue($, await placeOf($), asked, await $.clock.now()).catch(() => null)
      if (!found) return { deny: `issue ${asked} was not found; nothing was recorded or queued.` }
      await update($, refAtom, () => asked)
      await refresh($)
    }
    const ref = await read($, refAtom)
    const issue = await read($, issueAtom)
    const semantic: Record<string, unknown> = {
      summary,
      next: [nextAction],
      ...(str(input.goal) ? { goal: str(input.goal) } : {}),
      ...(Array.isArray(input.open_promises) ? { open_promises: input.open_promises } : {}),
      ...(Array.isArray(input.completed) ? { completed: input.completed } : {}),
      ...(Array.isArray(input.blocked) ? { blocked: input.blocked } : {}),
      source: 'breakpoint',
    }
    let seq: number | null = null
    if (ref) {
      // The session's declared project is the last resort: when no mapped
      // checkout exists locally, `project list` cannot resolve it, but the
      // append below names it with `--project` from the session folder.
      const projectId =
        issue?.projectId ||
        (await projectIdOf($, await placeOf($), ref)) ||
        str(await $.env.get('SUBSTRATE_PROJECT')) ||
        undefined
      // Write in the issue's own checkout when it exists locally (CORE-2903);
      // when it does not, sbPlaceOf is undefined and the fallback folder
      // carries the write through `--project` instead (CORE-3009).
      const at = settings.substrateCwd || !projectId ? await placeOf($) : ((await sbPlaceOf($, projectId)) ?? (await placeOf($)))
      const appended = await appendHandoff($, ref, semantic, at, projectId)
      if (!appended.ok) return { deny: `The handoff was not recorded on ${ref}, so nothing is queued: ${appended.error}` }
      seq = appended.seq
      await refresh($)
    }
    const now = await $.clock.now()
    const instructions = instructionsFor(issue, str(input.keep), seq)
    await update($, policyAtom, p => ({ ...p, queued: { instructions, at: now, reason: 'handoff' as const } }))
    const where = ref ? `on ${ref}${seq !== null ? ` (entry ${seq})` : ''}` : 'nowhere (no issue is bound; the summary goes into the compaction instead)'

    return answer(`Handoff recorded ${where}. The conversation compacts when this turn ends: end the turn now with a one-line status.`)
  }).catch(() => ({ deny: 'breakpoint failed before anything was recorded or queued.' }))

  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    const ok = ran.deny === undefined && ran.isError !== true
    if (e.tool === 'Bash') {
      const cmd = e.command
      const touchesSb = /(^|[\s;&|(])sb\s/.test(cmd)
      const words = splitCommands(cmd)
      const merge = mergeIn(words)
      if (ok && merge) {
        const n = merge.number ?? undefined
        const now = await $.clock.now()
        await addBreaks($, [
          {
            id: n ? `pr:#${n}` : `pr:cli:${now}`,
            kind: 'pr-merged',
            label: n ? `PR #${n} merged` : 'PR merged',
            detail: cmd.slice(0, 200),
            at: now,
            weight: WEIGHTS['pr-merged'],
          },
        ])
      }
      // Only a claim the line actually runs rebinds the session, and only once
      // sb confirms this session's holder holds it. A claim named inside a
      // quoted prompt or a heredoc is text, not a command.
      const claim = claimIn(words)
      let switched = false
      if (ok && claim && isSafeRef(claim.ref)) {
        const holder = str(await $.env.get('SUBSTRATE_HOLDER')) ?? claim.holder
        const now = await $.clock.now()
        const found = holder
          ? await readIssue($, await placeOf($), claim.ref, now).catch(() => null)
          : null
        if (found?.claim && found.claim.holder === holder) {
          await update($, refAtom, () => claim.ref)
          await refresh($)
          // A poll that started before the switch read the old ref.
          if ((await read($, issueAtom))?.id !== found.id) await refresh($)
          switched = true
        }
      }
      if ((touchesSb || merge) && !switched) void refresh($)
    } else if (e.tool.startsWith('mcp__')) {
      const args = e as unknown as Record<string, unknown>
      if (ok && /merge_pull_request$/.test(e.tool)) {
        const n = args.pullNumber ?? args.pull_number
        const now = await $.clock.now()
        await addBreaks($, [
          {
            id: typeof n === 'number' || typeof n === 'string' ? `pr:#${n}` : `pr:mcp:${now}`,
            kind: 'pr-merged',
            label: n ? `PR #${String(n)} merged` : 'PR merged',
            detail: e.tool,
            at: now,
            weight: WEIGHTS['pr-merged'],
          },
        ])
      }
      if (/substrate/i.test(e.tool)) {
        const claimed = str(args.ref) ?? str(args.issue)
        if (ok && /issue_claim$/.test(e.tool) && claimed && isSafeRef(claimed) && args.action !== 'release') {
          await update($, refAtom, () => claimed)
        }
        void refresh($)
      }
    }

    return ran
  }).catch(($, e, next) => next(e))

  on('prompt.submit', async ($, e, next) => {
    await usage($)
    const [p, v, issue, breaks, now] = await Promise.all([
      read($, policyAtom),
      verdict($),
      read($, issueAtom),
      read($, breaksAtom),
      $.clock.now(),
    ])
    let note: string | undefined
    const pct = `${Math.round(p.percent ?? 0)}%`
    const where = windowLabel(p)
    const on_ = issue ? ` on ${issue.ref}` : ''
    if (!p.queued && v.state === 'ceiling') {
      note = `breakpoint: context is at ${pct} of ${where}, past the ${settings.ceilingPercent}% ceiling. Once the current request is handled, checkpoint${on_}: call ${TOOL_ID} with the full handoff, then end the turn.${
        settings.ceilingFallback && p.ceilingNudges >= 1 ? ' If you do not, the session compacts without a handoff after this turn.' : ''
      }`
      await update($, policyAtom, q => ({ ...q, ceilingNudges: q.ceilingNudges + 1 }))
    } else if (!p.queued && v.state === 'ready' && v.score > p.nudgedScore) {
      const since = breaks.filter(b => p.lastCompactAt === null || b.at > p.lastCompactAt)
      const what = since.map(b => b.label).join(', ')
      note = `breakpoint: natural break${on_} (${what}). Context is at ${pct} of ${where}${
        v.isCold ? ' and the prompt cache has gone cold' : ''
      }, past the cooldown, so this is a good point to compact. Once the current request is handled, call ${TOOL_ID} with the handoff (summary, goal, next action, open promises); it records the handoff and compacts when your turn ends. If work is mid-flight and a compaction would lose live state, skip it and say why in one line.`
      await update($, policyAtom, q => ({ ...q, nudgedScore: v.score }))
    }
    await update($, policyAtom, q => ({ ...q, lastActivityAt: now }))

    return next(note ? { ...e, context: [...(e.context ?? []), note] } : e)
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    const ran = await next(e)
    if (e.agentId) return ran
    // A /model switch shows up here on the next turn; the re-read follows it at
    // once instead of waiting out the minute.
    const model = turnModel(e)
    if (model !== null && model !== runningModel) {
      runningModel = model
      limitCache = null
    }
    const now = await $.clock.now()
    await usage($)
    await update($, policyAtom, p => ({ ...p, turnsSince: p.turnsSince + 1, lastActivityAt: now }))
    const p = await read($, policyAtom)
    if (e.isAborted) {
      if (p.queued) {
        await update($, policyAtom, q => ({ ...q, queued: null }))
        $.ui.toast('Compaction cancelled: the turn was interrupted.')
      }

      return ran
    }
    if (!p.queued && settings.ceilingFallback && p.ceilingNudges >= 2) {
      const v = await verdict($)
      if (v.state === 'ceiling') {
        const issue = await read($, issueAtom)
        const instructions = instructionsFor(issue, 'No handoff was written before this compaction: keep the last stated goal and next action in full.', null)
        await update($, policyAtom, q => ({ ...q, queued: { instructions, at: now, reason: 'ceiling' as const } }))
      }
    }
    if ((await read($, policyAtom)).queued) $.clock.after(1500, () => void runCompaction($))

    return ran
  }).catch(($, e, next) => next(e))

  on('session.compact', async ($, e, next) => {
    const res = await next(e)
    const byMod = modCompacting
    modCompacting = false
    if (e.agentId || e.trigger === 'precompute' || res.skip !== undefined) return res
    const learnedFromCompact = learnFrom(res, e.trigger, byMod)
    let changed = false
    if (learnedFromCompact.reported !== undefined && learnedFromCompact.reported !== reported) {
      reported = learnedFromCompact.reported
      changed = true
    }
    if (learnedFromCompact.learned !== undefined && learnedFromCompact.learned !== learned) {
      learned = learnedFromCompact.learned
      changed = true
    }
    if (changed) limitCache = null
    const before = typeof res.tokensBefore === 'number' && res.tokensBefore > 0 ? Math.round(res.tokensBefore) : null
    await markCompacted($, { before, after: res.tokensAfter ?? null })

    return res
  }).catch(($, e, next) => next(e))

  // The engine raises PostCompact after every compaction of the main
  // conversation, past any plugin that answers session.compact above this one
  // (the built-in sec-default seats itself outermost on a machine with managed
  // settings), so the cooldown and the queue reset either way.
  on('classic.PostCompact', async ($, e, next) => {
    const res = await next(e)
    if (!e.agent_id) await markCompacted($, null)

    return res
  }).catch(($, e, next) => next(e))

  // ---------------------------------------------------------------- drawing

  const claimText = (issue: IssueView, now: number): string => {
    if (!issue.claim) return 'unclaimed'
    if (issue.claim.expiresAt === null) return 'claimed'

    return `claim ${span(issue.claim.expiresAt - now)} left`
  }

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const issue = await read($, issueAtom)
    if (!issue) return next(e)
    const [p, breaks, v, now] = await Promise.all([read($, policyAtom), read($, breaksAtom), verdict($), $.clock.now()])
    const { Box, Text, Button } = $.ui.resolve(e)
    const recent = breaks.filter(b => !seededPrs.has(b.id)).at(-1)
    const latest = issue.journal[0]
    const event = recent
      ? `${recent.label} ${ago(now - recent.at)}`
      : latest
        ? `last ${latest.kind} ${ago(now - latest.at)}`
        : null

    const meta = [claimText(issue, now), event].filter(Boolean).join(' · ')
    const status = p.queued
      ? { text: 'compacting after this turn', color: 'warning' }
      : v.state === 'held' && p.holdUntil !== null
        ? { text: `held until ${hhmmZ(p.holdUntil)}${p.holdBy === 'agent' ? ' by agent' : ''}`, color: undefined }
        : v.state === 'ready'
          ? { text: 'break ready', color: 'success' }
          : v.state === 'ceiling'
            ? { text: 'checkpoint due', color: 'warning' }
            : null
    const open = () => $.ui.open({ id: PANE, title: 'Issue' })

    // One line on every surface: the title is the part that gives way.
    return (
      <Box flexDirection="row" alignItems="center" gap={1} width="100%" overflow="hidden">
        <Button key="open" plain label={issue.ref} onPress={open}>
          <Text bold>{issue.ref}</Text>
        </Button>
        <Box flexGrow={1} flexShrink={1} minWidth={0} overflow="hidden">
          <Text wrap="truncate-end" maxLines={1}>
            {issue.title}
          </Text>
        </Box>
        <Box flexDirection="row" alignItems="center" gap={1} flexShrink={0}>
          {meta && (
            <Text dimColor wrap="truncate-end" maxLines={1}>
              {meta}
            </Text>
          )}
          {status && (
            <Text color={status.color} dimColor={!status.color} maxLines={1}>
              · {status.text}
            </Text>
          )}
          {p.queued && (
            <Button key="cancel" plain label="Cancel" onPress={() => update($, policyAtom, q => ({ ...q, queued: null }))} />
          )}
        </Box>
      </Box>
    )
  })

  const statusLine = (v: Verdict, p: Policy): string => {
    const pct = p.percent === null ? '?' : `${Math.round(p.percent)}%`
    const where = windowLabel(p)
    switch (v.state) {
      case 'held':
        return `Held until ${p.holdUntil !== null ? hhmmZ(p.holdUntil) : '?'} (${span(v.holdLeftMs)} left): no reminders, no compaction.`
      case 'ready':
        return `Ready: compacts after the next handoff (context ${pct} of ${where}).`
      case 'ceiling':
        return `Past the ${settings.ceilingPercent}% ceiling (context ${pct} of ${where}): checkpoint requested.`
      case 'cooldown': {
        const parts = [v.cooldownLeftMs > 0 ? span(v.cooldownLeftMs) : '', v.turnsLeft > 0 ? `${v.turnsLeft} turns` : '']
        return `Break noted; cooling down for ${parts.filter(Boolean).join(' and ')} (context ${pct} of ${where}).`
      }
      case 'below-floor':
        return `Break noted; context ${pct} of ${where} is under the ${v.floor}% floor${v.isCold ? ' (cold cache)' : ''}.`
      default:
        return `Waiting for a break: a result, a merged PR, a closed issue (context ${pct} of ${where}).`
    }
  }

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const issue = await read($, issueAtom)
    if (!issue) {
      const list = await read($, candidatesAtom)

      return (
        <Box flexDirection="column" gap={1}>
          <Text dimColor>Not following an issue. Pick one for this session:</Text>
          <Box flexDirection="column">
            {list.length === 0 && <Text dimColor>No open issues found.</Text>}
            {list.map(c => (
              <Box flexDirection="row" gap={1}>
                <Button key={`follow-${c.ref}`} plain label={c.ref} onPress={() => follow($, c.ref)} />
                <Box flexShrink={1}>
                  <Text wrap="truncate-end">{c.title}</Text>
                </Box>
                {c.claimedBy && <Text dimColor>· {c.claimedBy}</Text>}
              </Box>
            ))}
          </Box>
          <Text dimColor>
            Sessions bind on their own through SUBSTRATE_ISSUE_REF, a .substrate-issue file, an open claim held by SUBSTRATE_HOLDER, or an sb issue claim run in the session.
          </Text>
          {lastError && <Text color="error">{lastError}</Text>}
        </Box>
      )
    }
    const [p, breaks, v, now] = await Promise.all([read($, policyAtom), read($, breaksAtom), verdict($), $.clock.now()])
    const counted = breaks.filter(b => !seededPrs.has(b.id) && (p.lastCompactAt === null || b.at > p.lastCompactAt))

    if (e.props.placement === 'widget') {
      const recent = counted.at(-1)

      return (
        <Box flexDirection="column">
          <Text bold>{issue.ref}</Text>
          <Text dimColor>{claimText(issue, now)}</Text>
          <Text dimColor>{recent ? `${recent.label} ${ago(now - recent.at)}` : 'no break yet'}</Text>
        </Box>
      )
    }

    const rows = Math.max(3, Math.min(12, (e.viewport?.rows ?? 30) - 22))

    return (
      <Box flexDirection="column" gap={1}>
        <Button key="unfollow" plain label="‹ All issues" onPress={() => follow($, null)} />
        <Box flexDirection="column">
          <Box flexDirection="row" gap={1}>
            <Text bold>{issue.ref}</Text>
            <Text dimColor>
              {issue.state}
              {issue.priority !== null ? ` · P${issue.priority}` : ''}
            </Text>
          </Box>
          <Text weight="semibold">{issue.title}</Text>
          <Text dimColor>
            {issue.claim ? `${issue.claim.holder} · ${claimText(issue, now)}` : 'unclaimed'}
          </Text>
        </Box>

        {issue.success && (
          <Box flexDirection="column">
            <Text dimColor>Success</Text>
            <Text maxLines={3} wrap="truncate-end">
              {issue.success}
            </Text>
          </Box>
        )}

        <Box flexDirection="column">
          <Text dimColor>Journal</Text>
          {issue.journal.length === 0 && <Text dimColor>No entries yet.</Text>}
          {issue.journal.slice(0, rows).map(j => (
            <Box flexDirection="row" gap={1}>
              <Text dimColor tabular>
                {ago(now - j.at).replace(' ago', '').padStart(7)}
              </Text>
              <Text color={KIND_COLOR[j.kind]} dimColor={!KIND_COLOR[j.kind]}>
                {j.kind.padEnd(10)}
              </Text>
              <Box flexShrink={1}>
                <Text wrap="truncate-end">{j.summary || '—'}</Text>
              </Box>
            </Box>
          ))}
        </Box>

        {issue.prs.length > 0 && (
          <Box flexDirection="column">
            <Text dimColor>Pull requests</Text>
            {issue.prs.map(pr => (
              <Text>
                #{pr.number} <Text dimColor>{pr.mergedAt !== null ? 'merged' : (pr.state ?? 'open')}</Text>
              </Text>
            ))}
          </Box>
        )}

        <Box flexDirection="column">
          <Text dimColor>Compaction</Text>
          <Text dimColor={v.state === 'held'}>{statusLine(v, p)}</Text>
          {v.state === 'held' && (
            <Box flexDirection="row" gap={1}>
              <Text dimColor>Hold until {p.holdUntil !== null ? hhmmZ(p.holdUntil) : '?'}{p.holdBy === 'agent' ? ` by agent${p.holdReason ? `: ${p.holdReason}` : ''}` : ''}</Text>
              <Button key="clear-hold" plain label="Clear" onPress={() => update($, policyAtom, q => ({ ...q, holdUntil: null, holdBy: null, holdReason: null }))} />
            </Box>
          )}
          {counted.length > 0 && (
            <Text dimColor wrap="truncate-end">
              Breaks: {counted.map(b => `${b.label} ${ago(now - b.at)}`).join(', ')}
              {` (score ${scoreOf(counted, null)})`}
            </Text>
          )}
          <Text dimColor>
            {p.lastCompactAt === null
              ? 'No compaction yet this session.'
              : `Last compaction ${ago(now - p.lastCompactAt)}, ${kTokens(p.lastTokensBefore)} → ${kTokens(p.lastTokensAfter)} tokens.`}
          </Text>
          <Box flexDirection="row" gap={2} marginTop={1}>
            {p.queued ? (
              <Button key="cancel" label="Cancel compaction" onPress={() => update($, policyAtom, q => ({ ...q, queued: null }))} />
            ) : (
              <Button key="checkpoint" label="Checkpoint now" onPress={() => void $.clock.after(0, () => void requestCheckpoint($))} />
            )}
            <Button key="refresh" plain label="Refresh" onPress={() => refresh($)} />
          </Box>
          {lastError && <Text color="error">{lastError}</Text>}
        </Box>
      </Box>
    )
  })
}
