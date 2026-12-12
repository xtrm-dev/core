import { expect, mock, test } from 'claude-code/testing'

const MIN = 60_000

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

const ok = (data: unknown) => ({
  value: { exitCode: 0, stdout: JSON.stringify({ ok: true, data }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
})

const issue = (ref: string, now: number) => ({
  id: `iss_${ref}`,
  humanRef: ref,
  title: `Work on ${ref}`,
  lifecycleState: 'open',
  claim: { holder: 'bpclaim', expiresAt: now + 30 * MIN, releasedAt: null },
  operationalContext: { recent: [] },
  pullRequests: [],
})

// A fake Substrate server, the files Claude Code would read, and the prompt
// notes the mod adds. Paths absent from `files` answer as an empty .claude and
// as a checkout whose .git is present, so the settings walk stops at the cwd.
const server = (
  on: Parameters<typeof mock.env>[0],
  now: number,
  context: { window: number; percent: number },
  files: Record<string, string> = {},
) => {
  const contexts: string[][] = []
  on('process.run', (_, e) => {
    const verb = e.argv.slice(1, 3).join(' ')
    if (verb === 'project show') return ok({ id: 'prj_core' })
    if (verb === 'issue show') return ok(issue(e.argv[3] ?? 'XTRM-7', now))

    return ok([])
  })
  on('fs.read', (_, e) => {
    const found = files[e.path]
    if (found !== undefined) return { value: found }

    return { value: e.path.endsWith('/.git/HEAD') || e.path.endsWith('/.git') ? 'ref: refs/heads/main' : '{}' }
  })
  on('fs.ancestors', () => ({ value: [] }))
  on('session.usage', () => ({ value: { startedAt: now - 120 * MIN, context, rateLimits: [] } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__breakpoint__${e.name}` } }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('tool.call', () => ({ result: {} }))
  on('prompt.submit', (_, e) => {
    contexts.push([...(e.context ?? [])])

    return { text: e.text }
  })

  return { contexts }
}

// The pane's status line: the text the person reads.
const paneLine = async ($: { ui: { mount: (o: unknown) => Promise<{ find: (q: unknown) => Promise<{ text: string } | undefined>; unmount: () => Promise<void> }> } }) => {
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const line = await pane.find({ type: 'Text', text: /window/ })
  await pane.unmount()

  return line?.text
}

test('CORE-2899: a 400k auto-compact window in a 1M model puts 300k tokens past the ceiling', async ($, on) => {
  const now = 10_000 * MIN
  mock.clock(on, { now })
  mock.env(on, {
    HOME: '/home/t',
    SUBSTRATE_HOLDER: 'bpclaim',
    SUBSTRATE_ISSUE_REF: 'CORE-1',
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400k',
  })
  const { contexts } = server(on, now, { window: 1_000_000, percent: 30 })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })

  // 30% of the 1M model is 300k tokens, which is 75% of a 400k window: the ceiling.
  expect(contexts.at(-1)?.[0]).toContain('past the 75% ceiling')
  expect(contexts.at(-1)?.[0]).toContain('75% of the 400k auto-compact window, from the environment')
  expect(await paneLine($)).toContain('75% of the 400k auto-compact window')

  const out = await $.command.run({ command: 'breakpoint', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 100 } })
  expect(out.text).toBe('Checkpoint requested. Context 75% of the 400k auto-compact window, from the environment.')
})

test('CORE-2899: a size in the modelSettings row is read, and named as the settings', async ($, on) => {
  const now = 10_000 * MIN
  mock.clock(on, { now })
  mock.env(on, { HOME: '/home/t', SUBSTRATE_HOLDER: 'bpclaim', SUBSTRATE_ISSUE_REF: 'CORE-1', ANTHROPIC_MODEL: 'claude-opus-4-5' })
  const { contexts } = server(on, now, { window: 1_000_000, percent: 30 }, {
    '/proj/.claude/settings.json': JSON.stringify({ modelSettings: { 'claude-opus-4-5': { autoCompactWindow: '400k' } } }),
  })

  await $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })

  expect(contexts.at(-1)?.[0]).toContain('75% of the 400k auto-compact window, from the settings')
})

test('CORE-2899: with no stated size the breakpoint default 360k catches the pocket', async ($, on) => {
  const now = 10_000 * MIN
  mock.clock(on, { now })
  mock.env(on, { HOME: '/home/t', SUBSTRATE_HOLDER: 'bpclaim', SUBSTRATE_ISSUE_REF: 'CORE-1' })
  const { contexts } = server(on, now, { window: 1_000_000, percent: 30 })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })

  // No source states a size: 300k tokens is 83% of the 360k default, past the ceiling.
  expect(contexts.at(-1)?.[0]).toContain('past the 75% ceiling')
  expect(contexts.at(-1)?.[0]).toContain('83% of the 360k auto-compact window, the breakpoint default')
  expect(await paneLine($)).toContain('83% of the 360k auto-compact window, the breakpoint default')
})

test('CORE-2899: a .claude above the checkout is not read', async ($, on) => {
  const now = 10_000 * MIN
  mock.clock(on, { now })
  mock.env(on, { HOME: '/home/t', SUBSTRATE_HOLDER: 'bpclaim', SUBSTRATE_ISSUE_REF: 'CORE-1' })
  const { contexts } = server(on, now, { window: 1_000_000, percent: 30 }, {
    '/tmp/x/.git/HEAD': 'ref: refs/heads/main',
    // Planted above the checkout: 300k would be 100% of it and a different status.
    '/tmp/.claude/settings.json': JSON.stringify({ autoCompactWindow: '200k' }),
  })

  await $.session.start({ cwd: '/tmp/x', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })

  // The planted size is ignored: the default is used.
  expect(contexts.at(-1)?.[0]).toContain('the breakpoint default')
  expect(contexts.at(-1)?.[0]).not.toContain('from the settings')
})

// The compaction result the host hands the mod: the event, the token counts and
// sometimes the threshold it compacted at.
const compaction = (extra: Record<string, unknown>) => (_: unknown, e: Record<string, unknown>) => ({
  ...e,
  messages: [{ role: 'user', text: 'summary', toolUses: [] }],
  tokensBefore: 377_000,
  tokensAfter: 12_000,
  ...extra,
})

const compact = ($: { session: { compact: (o: unknown) => Promise<unknown> } }, trigger: string | undefined) =>
  $.session.compact({ trigger, messages: [{ role: 'user', text: 'go', toolUses: [] }] })

test('CORE-2899: only an automatic compaction teaches the window', async ($, on) => {
  const now = 10_000 * MIN
  mock.clock(on, { now })
  mock.env(on, { HOME: '/home/t', SUBSTRATE_HOLDER: 'bpclaim', SUBSTRATE_ISSUE_REF: 'CORE-1' })
  const { contexts } = server(on, now, { window: 1_000_000, percent: 30 })
  on('session.compact', compaction({}))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  // A manual compaction (a person's /compact) says nothing about the threshold.
  await compact($, 'manual')
  await $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })
  expect(contexts.at(-1)?.[0] ?? '').toContain('the breakpoint default')

  // An automatic one is Claude Code's own decision: 300k of its 377k is 80%.
  await compact($, 'auto')
  await $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })
  expect(contexts.at(-1)?.[0]).toContain('learned from the automatic compaction')
  expect(contexts.at(-1)?.[0]).toContain('80% of the 377k auto-compact window')
})

test('CORE-2899: a rejected mod compaction does not blind the next automatic one', async ($, on) => {
  const now = 10_000 * MIN
  const clock = mock.clock(on, { now })
  mock.env(on, { HOME: '/t', SUBSTRATE_HOLDER: 'bpclaim', SUBSTRATE_ISSUE_REF: 'CORE-1' })
  const { contexts } = server(on, now, { window: 1_000_000, percent: 30 })
  on('turn.complete', (_, e) => ({ text: (e as { answer: string }).answer }) as never)
  let calls = 0
  on('session.compact', (_: unknown, e: Record<string, unknown>) => {
    calls += 1
    if (calls === 1) throw new Error('busy')

    return { ...e, messages: [{ role: 'user', text: 'summary', toolUses: [] }], tokensBefore: 377_000, tokensAfter: 12_000 } as never
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.run({ tool: 'mcp__breakpoint__checkpoint_and_compact', tool_use_id: 'c', summary: 'done', next: 'go on' } as never)
  await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(1600)
  expect(calls).toBe(1)
  await compact($, 'auto')
  await $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })
  expect(contexts.at(-1)?.[0]).toContain('learned from the automatic compaction')
})

test('CORE-2899: a threshold the compaction reported is the window it measures against', async ($, on) => {
  const now = 10_000 * MIN
  mock.clock(on, { now })
  mock.env(on, { HOME: '/home/t', SUBSTRATE_HOLDER: 'bpclaim', SUBSTRATE_ISSUE_REF: 'CORE-1' })
  const { contexts } = server(on, now, { window: 1_000_000, percent: 30 })
  on('session.compact', compaction({ thresholdTokens: 400_000 }))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await compact($, 'auto')
  await $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })

  expect(contexts.at(-1)?.[0]).toContain('75% of the 400k auto-compact window, reported by Claude Code')
})

test('CORE-2899: auto-compact off keeps the model window, and the status says so', async ($, on) => {
  const now = 10_000 * MIN
  mock.clock(on, { now })
  mock.env(on, { HOME: '/home/t', SUBSTRATE_HOLDER: 'bpclaim', SUBSTRATE_ISSUE_REF: 'CORE-1', DISABLE_AUTO_COMPACT: '1' })
  const { contexts } = server(on, now, { window: 1_000_000, percent: 30 })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })

  // Today's behaviour: 30% of the model window is under the 40% floor, so no ceiling.
  expect(contexts.at(-1)).toEqual([])
  expect(await paneLine($)).toContain('30% of the 1M model window, auto-compact off')
})


test('CORE-2902: an alias with no rule leaves the row unread until a turn states the model', async ($, on) => {
  // model=opus and a single claude-opus-4 row: the row must not apply to a model
  // nobody has named yet. Before the first turn the window is the 360k default
  // and the status says the model is not known yet; 300k is 83% of 360k.
  const now = 10_000 * MIN
  mock.clock(on, { now })
  mock.env(on, { HOME: '/home/t', SUBSTRATE_HOLDER: 'bpclaim', SUBSTRATE_ISSUE_REF: 'CORE-1' })
  const { contexts } = server(on, now, { window: 1_000_000, percent: 30 }, {
    '/proj/.claude/settings.json': JSON.stringify({
      model: 'opus',
      modelSettings: { 'claude-opus-4': { autoCompactWindow: '200k' } },
    }),
  })
  on('turn.complete', (_, e) => ({ text: e.answer }))

  await $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })
  // The window is named before any context share is known, and the note is there.
  expect(await paneLine($)).toContain('the 360k auto-compact window, the breakpoint default (model not known yet)')

  // 30% of the 1M model against 360k is 83%, past the ceiling; the note stays.
  await $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })
  expect(await paneLine($)).toContain('83% of the 360k auto-compact window, the breakpoint default (model not known yet)')
  const out = await $.command.run({ command: 'breakpoint', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 100 } })
  expect(out.text).toBe(
    'Checkpoint requested. Context 83% of the 360k auto-compact window, the breakpoint default (model not known yet).',
  )

  // The turn states claude-opus-5-5: the claude-opus-4 row still does not apply,
  // and the model is known, so the note is gone.
  await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer', usage: { model: 'claude-opus-5-5' } })
  await $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })
  expect(await paneLine($)).toContain('83% of the 360k auto-compact window, the breakpoint default')
  expect(await paneLine($)).not.toContain('model not known yet')
  // 83% is past the 75% ceiling, so the prompt carries the reminder.
  expect(contexts.at(-1)?.[0]).toContain('past the 75% ceiling')
})

test('CORE-2902: the model the host states makes the row exact, and a /model switch is followed', async ($, on) => {
  const now = 10_000 * MIN
  mock.clock(on, { now })
  mock.env(on, { HOME: '/home/t', SUBSTRATE_HOLDER: 'bpclaim', SUBSTRATE_ISSUE_REF: 'CORE-1' })
  server(on, now, { window: 1_000_000, percent: 30 }, {
    '/proj/.claude/settings.json': JSON.stringify({
      model: 'opus',
      modelSettings: {
        'claude-opus-5-5': { autoCompactWindow: '1m' },
        'claude-sonnet-5-5': { autoCompactWindow: '500k' },
      },
    }),
  })
  on('turn.complete', (_, e) => ({ text: e.answer }))

  await $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })
  // No turn yet: unresolved, so the 1M row is not read.
  expect(await paneLine($)).toContain('the 360k auto-compact window, the breakpoint default (model not known yet)')

  // The host states the running model on the turn (usage.model, live 2.1.346).
  await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer', usage: { model: 'claude-opus-5-5' } })
  await $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })
  expect(await paneLine($)).toContain('30% of the 1M auto-compact window, from the settings')
  expect(await paneLine($)).not.toContain('model not known yet')

  // A /model switch: the next turn states another full id, and the minute-long
  // cache does not hold the old row.
  await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer', usage: { model: 'claude-sonnet-5-5' } })
  await $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })
  expect(await paneLine($)).toContain('60% of the 500k auto-compact window, from the settings')
})

test('CORE-2902: an explicit environment window says nothing about the model', async ($, on) => {
  // CLAUDE_CODE_AUTO_COMPACT_WINDOW states the size whatever the model is, so an
  // unresolved alias is not worth a note there.
  const now = 10_000 * MIN
  mock.clock(on, { now })
  mock.env(on, { HOME: '/home/t', SUBSTRATE_HOLDER: 'bpclaim', SUBSTRATE_ISSUE_REF: 'CORE-1', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400k' })
  server(on, now, { window: 1_000_000, percent: 30 }, {
    '/proj/.claude/settings.json': JSON.stringify({
      model: 'opus',
      modelSettings: { 'claude-opus-4': { autoCompactWindow: '200k' } },
    }),
  })

  await $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })
  expect(await paneLine($)).toContain('75% of the 400k auto-compact window, from the environment')
  expect(await paneLine($)).not.toContain('model not known yet')
})
