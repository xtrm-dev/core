import { expect, mock, test } from 'claude-code/testing'

import type { BreakEvent, Policy } from '../types'
import { DEFAULTS, evaluate, parseHold } from './policy'
import { isSafeRef } from './substrate'

const MIN = 60_000

const POLICY: Policy = {
  lastCompactAt: null,
  turnsSince: 20,
  lastTokensBefore: null,
  lastTokensAfter: null,
  queued: null,
  nudgedScore: 0,
  ceilingNudges: 0,
  percent: 55,
  window: 200_000,
  lastActivityAt: null,
  holdUntil: null,
  holdBy: null,
  holdReason: null,
}

const result = (at: number): BreakEvent => ({
  id: `j:x:${at}`,
  kind: 'result',
  label: 'result recorded',
  detail: '',
  at,
  weight: 2,
})

const milestone = (at: number): BreakEvent => ({ ...result(at), id: `m:${at}`, kind: 'milestone', weight: 1 })

test('the policy: floor, cooldown, ceiling, cold cache', async () => {
  const now = 10_000 * MIN
  const started = now - 120 * MIN

  expect(evaluate(POLICY, [], DEFAULTS, now, started).state).toBe('no-break')
  expect(evaluate(POLICY, [milestone(now - MIN)], DEFAULTS, now, started).state).toBe('no-break')
  expect(evaluate(POLICY, [milestone(now - 2 * MIN), milestone(now - MIN)], DEFAULTS, now, started).state).toBe('ready')
  expect(evaluate(POLICY, [result(now - MIN)], DEFAULTS, now, started).state).toBe('ready')

  const low = { ...POLICY, percent: 30 }
  expect(evaluate(low, [result(now - MIN)], DEFAULTS, now, started).state).toBe('below-floor')
  // Idle past the cache lifetime: the cache is cold, so the floor drops.
  const cold = { ...low, lastActivityAt: now - 90 * MIN }
  expect(evaluate(cold, [result(now - MIN)], DEFAULTS, now, started).state).toBe('ready')

  const recent = { ...POLICY, lastCompactAt: now - 20 * MIN, turnsSince: 3 }
  const v = evaluate(recent, [result(now - MIN)], DEFAULTS, now, started)
  expect(v.state).toBe('cooldown')
  expect(v.turnsLeft).toBe(12)
  // A break from before the last compaction does not count.
  expect(evaluate({ ...POLICY, lastCompactAt: now - 61 * MIN }, [result(now - 70 * MIN)], DEFAULTS, now, started).state).toBe('no-break')

  expect(evaluate({ ...POLICY, percent: 80 }, [], DEFAULTS, now, started).state).toBe('ceiling')
})

const BAND = {
  plugin: 'breakpoint',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 3,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 3 },
    view: {},
  },
} as const

const PANE = {
  plugin: 'breakpoint',
  component: 'Pane',
  requestId: 'breakpoint',
  props: {
    title: 'Issue',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

test('a result written after the session starts shows as the break, on every surface', async ($, on) => {
  const now = 10_000 * MIN
  mock.clock(on, { now })
  mock.env(on, { SUBSTRATE_ISSUE_REF: 'XTRM-7', HOME: '/home/t' })
  const journal = [
    { sequence: 3, kind: 'decision', created_at: now - 30 * MIN, summary: 'Use the native compact call' },
    { sequence: 2, kind: 'note', created_at: now - 50 * MIN, summary: 'Started' },
  ]

  // A fake Substrate server: answers each sb call by its verb.
  const ok = (data: unknown) => ({
    value: { exitCode: 0, stdout: JSON.stringify({ ok: true, data }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
  })
  on('process.run', (_, e) => {
    const verb = e.argv.slice(1, 3).join(' ')
    if (verb === 'issue show') {
      return ok({
        id: 'iss_1',
        humanRef: 'XTRM-7',
        title: 'Wire the issue pane',
        lifecycleState: 'open',
        priority: 2,
        contract: { success: 'The pane shows the claimed issue' },
        claim: { holder: 'w2w9', expiresAt: now + 42 * MIN, releasedAt: null },
        operationalContext: {
          recent: journal.map(j => ({ sequence: j.sequence, kind: j.kind, createdAt: j.created_at, summary: j.summary })),
        },
        pullRequests: [],
      })
    }
    if (verb === 'project list') return ok([{ id: 'prj_xtrm', prefix: 'XTRM' }])

    return ok({})
  })
  on('fs.read', () => ({ value: JSON.stringify({ checkouts: {} }) }))
  on('session.usage', () => ({ value: { startedAt: now - 120 * MIN, context: { window: 200_000, percent: 55 }, rateLimits: [] } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__breakpoint__${e.name}` } }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  // History is not a break: the band shows the latest entry, dimmed.
  const first = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await first.find({ type: 'Text', text: /last decision/ }))?.text).toContain('last decision')
  await first.unmount()

  // The agent records a result; the pane's Refresh reads it.
  journal.unshift({ sequence: 4, kind: 'result', created_at: now, summary: 'Pane landed' })
  const panel = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await panel.press({ key: 'refresh' })
  await panel.unmount()

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const band = await $.ui.mount({ ...BAND, surface })
    expect(await band.find({ key: 'open' })).toBeDefined()
    expect((await band.find({ type: 'Text', text: /Wire the issue pane/ }))?.text).toBe('Wire the issue pane')
    expect((await band.find({ type: 'Text', text: /claim/ }))?.text).toContain('left')
    expect((await band.find({ type: 'Text', text: /result recorded/ }))?.text).toContain('result recorded')
    await band.unmount()

    const pane = await $.ui.mount({ ...PANE, surface })
    expect((await pane.find({ type: 'Text', text: /Pane landed/ }))?.text).toBe('Pane landed')
    // No turn has reported the context yet, so the break waits under the floor.
    expect((await pane.find({ type: 'Text', text: /Break noted/ }))?.text).toContain('floor')
    await pane.unmount()
  }
})

test('an unbound session offers open issues, and picking one follows it', async ($, on) => {
  const now = 10_000 * MIN
  mock.clock(on, { now })
  mock.env(on, { HOME: '/home/t' })
  const ok = (data: unknown) => ({
    value: { exitCode: 0, stdout: JSON.stringify({ ok: true, data }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
  })
  on('process.run', (_, e) => {
    const verb = e.argv.slice(1, 3).join(' ')
    if (verb === 'issue query') {
      return ok({
        rows: [
          { humanRef: 'XTRM-8', title: 'Flake in the guard', lifecycleState: 'open', claimState: 'none', lastActivityAt: now - MIN },
          { humanRef: 'CORE-9', title: 'Claimed elsewhere', lifecycleState: 'open', claimState: 'claimed', lastActivityAt: now - 60 * MIN },
        ],
      })
    }
    if (verb === 'issue show') {
      return ok({ id: 'iss_8', humanRef: 'XTRM-8', title: 'Flake in the guard', lifecycleState: 'open', priority: 1, claim: null, pullRequests: [] })
    }
    if (verb === 'project show') return ok({ id: 'prj_xtrm' })
    if (verb === 'project list') return ok([{ id: 'prj_xtrm', prefix: 'XTRM' }])

    return ok({})
  })
  on('fs.read', () => ({ value: JSON.stringify({ checkouts: {} }) }))
  on('fs.ancestors', () => ({ value: [] }))
  on('session.usage', () => ({ value: { startedAt: now, context: { window: 200_000, percent: 10 }, rateLimits: [] } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__breakpoint__${e.name}` } }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await band.find({ key: 'open' })).toBeUndefined()
  await band.unmount()

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await pane.find({ type: 'Text', text: /Not following/ }))?.text).toContain('Pick one')
  expect((await pane.find({ key: 'follow-CORE-9' }))?.text).toBe('CORE-9')
  await pane.press({ key: 'follow-XTRM-8' })
  await pane.unmount()

  const after = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await after.find({ key: 'open' }))?.text).toBe('XTRM-8')
  await after.unmount()

  // Back to the list from the issue view.
  const view = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await view.press({ key: 'unfollow' })
  await view.unmount()
  const list = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await list.find({ key: 'follow-XTRM-8' })).toBeDefined()
  await list.unmount()
})

test('/breakpoint answers at once and asks for the checkpoint after the command', async ($, on) => {
  const clock = mock.clock(on, { now: 10_000 * MIN })
  mock.env(on, { HOME: '/home/t', SUBSTRATE_ISSUE_REF: 'XTRM-7' })
  on('process.run', () => ({ value: { exitCode: 0, stdout: '[]', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 200_000, percent: 10 }, rateLimits: [] } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__breakpoint__${e.name}` } }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const prompts: string[] = []
  on('prompt.submit', (_, e) => {
    prompts.push(e.text)

    return { text: e.text }
  })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const out = await $.command.run({ command: 'breakpoint', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 100 } })
  // The window it measures against is named, even before a turn reports the share.
  expect(out.text).toBe('Checkpoint requested. Context ? of the 200k auto-compact window, the breakpoint default.')
  expect(prompts.length).toBe(0)

  await clock.advance(10)
  expect(prompts.length).toBe(1)
  expect(prompts[0]).toContain('Checkpoint now on XTRM-7')
})

test('a hold outranks ready and the ceiling, and lapses on its own', async () => {
  const now = 10_000 * MIN
  const started = now - 120 * MIN
  const held = { ...POLICY, holdUntil: now + 30 * MIN }

  expect(evaluate(POLICY, [result(now - MIN)], DEFAULTS, now, started).state).toBe('ready')
  expect(evaluate(held, [result(now - MIN)], DEFAULTS, now, started).state).toBe('held')
  expect(evaluate({ ...held, percent: 90 }, [], DEFAULTS, now, started).state).toBe('held')
  expect(evaluate({ ...held, percent: 90 }, [], DEFAULTS, now, started).holdLeftMs).toBe(30 * MIN)
  // Past the hold, the ceiling is back.
  expect(evaluate({ ...held, percent: 90 }, [], DEFAULTS, now + 31 * MIN, started).state).toBe('ceiling')

  const t = Date.UTC(2026, 11, 3, 17, 0)
  expect(parseHold('18:20Z', t)).toBe(Date.UTC(2026, 11, 3, 18, 20))
  expect(parseHold('16:00Z', t)).toBe(Date.UTC(2026, 11, 4, 16, 0))
  expect(parseHold('45', t)).toBe(t + 45 * MIN)
  expect(parseHold('soon', t)).toBe(null)
})

test('/breakpoint hold sends no ceiling reminder and queues no fallback compaction', async ($, on) => {
  const t = Date.UTC(2026, 11, 3, 17, 0)
  const clock = mock.clock(on, { now: t })
  mock.env(on, { HOME: '/home/t', SUBSTRATE_ISSUE_REF: 'XTRM-7' })
  on('process.run', () => ({ value: { exitCode: 0, stdout: '[]', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 200_000, percent: 90 }, rateLimits: [] } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__breakpoint__${e.name}` } }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const contexts: string[][] = []
  on('prompt.submit', (_, e) => {
    contexts.push([...(e.context ?? [])])

    return { text: e.text }
  })
  let compactions = 0
  on('session.compact', () => {
    compactions += 1

    return { messages: [], tokensBefore: 1, tokensAfter: 1 }
  })
  on('turn.complete', (_, e) => ({ text: e.answer }))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const cmd = { command: 'breakpoint', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 100 } } as const
  const out = await $.command.run({ ...cmd, args: 'hold 18:20Z' })
  expect(out.text).toContain('held until 18:20Z')

  for (let i = 0; i < 3; i++) {
    await $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })
    await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: `t${i}`, reason: 'answer' })
  }
  await clock.advance(5000)
  expect(contexts.every(c => c.length === 0)).toBe(true)
  expect(compactions).toBe(0)

  await $.command.run({ ...cmd, args: 'resume' })
  await $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })
  expect(contexts.at(-1)?.[0]).toContain('ceiling')
})

test('the agent holds breakpoint with its tool; a person hold outranks it', async ($, on) => {
  const t = Date.UTC(2026, 11, 3, 17, 0)
  mock.clock(on, { now: t })
  mock.env(on, { HOME: '/home/t', SUBSTRATE_ISSUE_REF: 'XTRM-7' })
  on('process.run', () => ({ value: { exitCode: 0, stdout: '[]', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 200_000, percent: 90 }, rateLimits: [] } }))
  const tools: string[] = []
  on('tool.register', (_, e) => {
    tools.push(e.name)

    return { value: { tool: `mcp__breakpoint__${e.name}` } }
  })
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const contexts: string[][] = []
  on('prompt.submit', (_, e) => {
    contexts.push([...(e.context ?? [])])

    return { text: e.text }
  })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  expect(tools).toContain('breakpoint_hold')

  const hold = (args: Record<string, unknown>) =>
    $.tool.run({ tool: 'mcp__breakpoint__breakpoint_hold', tool_use_id: 'h', ...args } as never)

  expect((await hold({ until: '18:20Z' })).deny).toContain('reason')
  expect((await hold({ until: '600', reason: 'too long' })).deny).toContain('6 hours')
  const set = await hold({ until: '18:20Z', reason: 'deploy window at 18:00Z' })
  expect(set.text).toContain('held until 18:20Z')

  // Past the ceiling, but held: no reminder.
  await $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })
  expect(contexts.at(-1)).toEqual([])

  expect((await hold({ clear: true })).text).toContain('cleared')
  await $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })
  expect(contexts.at(-1)?.[0]).toContain('ceiling')

  // A person's hold: the agent can neither clear nor shorten it.
  const cmd = { command: 'breakpoint', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 100 } } as const
  await $.command.run({ ...cmd, args: 'hold 19:00Z' })
  expect((await hold({ clear: true })).deny).toContain('person')
  expect((await hold({ until: '18:00Z', reason: 'shorter' })).text).toContain('that hold stands')
})

test('a ref that could read as an option or a shell word is refused', () => {
  for (const ok of ['CORE-2877', 'xtrm-12', 'iss:abc.1']) expect(isSafeRef(ok)).toBe(true)
  for (const bad of ['--help', '-x', 'a b', 'a;rm', '$(x)', '', 'x'.repeat(81)]) expect(isSafeRef(bad)).toBe(false)
})

test('a compaction another plugin answered still resets breakpoint, through PostCompact', async ($, on) => {
  const now = 10_000 * MIN
  mock.clock(on, { now })
  mock.env(on, { SUBSTRATE_ISSUE_REF: 'XTRM-7', HOME: '/home/t' })
  const ok = (data: unknown) => ({
    value: { exitCode: 0, stdout: JSON.stringify({ ok: true, data }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
  })
  on('process.run', (_, e) => {
    const verb = e.argv.slice(1, 3).join(' ')
    if (verb === 'issue show') {
      return ok({ id: 'iss_1', humanRef: 'XTRM-7', title: 'Wire the issue pane', lifecycleState: 'open', claim: null, operationalContext: { recent: [] }, pullRequests: [] })
    }
    if (verb === 'project list') return ok([{ id: 'prj_xtrm', prefix: 'XTRM' }])

    return ok({ sequence: 5 })
  })
  on('fs.read', () => ({ value: JSON.stringify({ checkouts: {} }) }))
  on('session.usage', () => ({ value: { startedAt: now - 120 * MIN, context: { window: 200_000, percent: 60 }, rateLimits: [] } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__breakpoint__${e.name}` } }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  // A plugin above answers the compaction itself: breakpoint's session.compact never runs.
  on('session.compact', () => ({ skip: 'answered above' }) as never)
  on('classic.PostCompact', () => ({}) as never)

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const queued = await $.tool.run({ tool: 'mcp__breakpoint__checkpoint_and_compact', tool_use_id: 'c', summary: 'done', next: 'go on' } as never)
  expect(queued.deny).toBeUndefined()
  const before = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await before.find({ type: 'Text', text: /compacting after this turn/ }))?.text).toContain('compacting')
  await before.unmount()

  // The compaction reaches breakpoint already answered: it leaves the state alone.
  await $.session.compact({ trigger: 'manual', messages: [] })
  const skipped = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await skipped.find({ type: 'Text', text: /compacting after this turn/ }))?.text).toContain('compacting')
  await skipped.unmount()

  // A subagent's compaction does not reset the main conversation.
  await $.classic.PostCompact({ trigger: 'auto', compact_summary: 'sub', agent_id: 'sub-1' })
  const sub = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await sub.find({ type: 'Text', text: /compacting after this turn/ }))?.text).toContain('compacting')
  await sub.unmount()

  await $.classic.PostCompact({ trigger: 'manual', compact_summary: 'summary' })

  const after = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await after.find({ type: 'Text', text: /compacting after this turn/ })).toBeUndefined()
  await after.unmount()
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await pane.find({ type: 'Text', text: /Waiting for a break/ }))?.text).toContain('Waiting')
  await pane.unmount()
})

test('a session binds to the open claim its SUBSTRATE_HOLDER already holds', async ($, on) => {
  const now = 10_000 * MIN
  mock.clock(on, { now })
  mock.env(on, { SUBSTRATE_HOLDER: 'w2w9', HOME: '/home/t' })
  const ok = (data: unknown) => ({
    value: { exitCode: 0, stdout: JSON.stringify({ ok: true, data }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
  })
  const issue = (ref: string, holder: string | null) => ({
    id: `iss_${ref}`, humanRef: ref, title: `Work on ${ref}`, lifecycleState: 'open',
    claim: holder ? { holder, expiresAt: now + 30 * MIN, releasedAt: null } : null,
    operationalContext: { recent: [] }, pullRequests: [],
  })
  on('process.run', (_, e) => {
    const verb = e.argv.slice(1, 3).join(' ')
    if (verb === 'project show') return ok({ id: 'prj_xtrm' })
    if (verb === 'project list') return ok([{ id: 'prj_xtrm', prefix: 'XTRM' }])
    if (verb === 'issue query') {
      return ok({
        rows: [
          { humanRef: 'XTRM-8', title: 'Someone else', claimState: 'claimed', lastActivityAt: now - MIN },
          { humanRef: 'XTRM-9', title: 'Mine', claimState: 'claimed', lastActivityAt: now - 2 * MIN },
          { humanRef: 'XTRM-10', title: 'Free', claimState: 'none', lastActivityAt: now },
        ],
        hasMore: false,
      })
    }
    if (verb === 'issue show') {
      const ref = e.argv[3] ?? ''
      return ok(issue(ref, ref === 'XTRM-9' ? 'w2w9' : ref === 'XTRM-8' ? 'other' : null))
    }

    return ok({})
  })
  on('fs.read', () => ({ value: JSON.stringify({ checkouts: {} }) }))
  on('session.usage', () => ({ value: { startedAt: now - 120 * MIN, context: { window: 200_000, percent: 30 }, rateLimits: [] } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__breakpoint__${e.name}` } }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await band.find({ key: 'open' }))?.text).toBe('XTRM-9')
  await band.unmount()
})

test('a holder with no claim is looked up once, not on every poll', async ($, on) => {
  const now = 10_000 * MIN
  const clock = mock.clock(on, { now })
  mock.env(on, { SUBSTRATE_HOLDER: 'nobody', HOME: '/home/t' })
  let holderScans = 0
  on('process.run', (_, e) => {
    const verb = e.argv.slice(1, 3).join(' ')
    if (verb === 'issue query' && e.argv.includes('200')) holderScans += 1
    const data =
      verb === 'project show' ? { id: 'prj_xtrm' }
      : verb === 'issue query' ? { rows: [{ humanRef: 'XTRM-8', title: 'Other', claimState: 'claimed', lastActivityAt: now }], hasMore: false }
      : verb === 'issue show' ? { id: 'iss_8', humanRef: 'XTRM-8', title: 'Other', lifecycleState: 'open', claim: { holder: 'other', expiresAt: now + MIN, releasedAt: null }, operationalContext: { recent: [] }, pullRequests: [] }
      : []

    return { value: { exitCode: 0, stdout: JSON.stringify({ ok: true, data }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('fs.read', () => ({ value: JSON.stringify({ checkouts: {} }) }))
  on('session.usage', () => ({ value: { startedAt: now - 120 * MIN, context: { window: 200_000, percent: 30 }, rateLimits: [] } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__breakpoint__${e.name}` } }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(5 * MIN)
  expect(holderScans).toBe(1)
  await clock.advance(6 * MIN)
  expect(holderScans).toBe(2)
})
