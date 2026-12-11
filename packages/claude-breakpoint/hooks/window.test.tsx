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

// A fake Substrate server plus the settings files Claude Code would read, and
// the prompt notes the mod adds.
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
  on('fs.read', (_, e) => ({ value: files[e.path] ?? '{}' }))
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
  expect(contexts.at(-1)?.[0]).toContain('75% of the 400k auto-compact window')

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const line = await pane.find({ type: 'Text', text: /auto-compact window/ })
  await pane.unmount()
  expect(line?.text).toContain('75% of the 400k auto-compact window')

  const out = await $.command.run({ command: 'breakpoint', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 100 } })
  expect(out.text).toBe('Checkpoint requested. Context 75% of the 400k auto-compact window.')
})

test('CORE-2899: a size in the settings file is read like the environment', async ($, on) => {
  const now = 10_000 * MIN
  mock.clock(on, { now })
  mock.env(on, { HOME: '/home/t', SUBSTRATE_HOLDER: 'bpclaim', SUBSTRATE_ISSUE_REF: 'CORE-1' })
  const { contexts } = server(on, now, { window: 1_000_000, percent: 30 }, {
    '/proj/.claude/settings.json': JSON.stringify({ autoCompactWindow: '400k' }),
  })

  await $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })

  expect(contexts.at(-1)?.[0]).toContain('75% of the 400k auto-compact window')
})

test('CORE-2899: auto-compact off keeps the model window, and the status says so', async ($, on) => {
  const now = 10_000 * MIN
  mock.clock(on, { now })
  mock.env(on, { HOME: '/home/t', SUBSTRATE_HOLDER: 'bpclaim', SUBSTRATE_ISSUE_REF: 'CORE-1', DISABLE_AUTO_COMPACT: '1' })
  const { contexts } = server(on, now, { window: 1_000_000, percent: 30 })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })

  // Today's behaviour: 30% is under the 40% floor, so no ceiling reminder.
  expect(contexts.at(-1)).toEqual([])

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const line = await pane.find({ type: 'Text', text: /model window/ })
  await pane.unmount()
  expect(line?.text).toContain('30% of the 1M model window, auto-compact off')
})

test('CORE-2899: an unknown limit falls back to the model window and says so', async ($, on) => {
  const now = 10_000 * MIN
  mock.clock(on, { now })
  mock.env(on, { HOME: '/home/t', SUBSTRATE_HOLDER: 'bpclaim', SUBSTRATE_ISSUE_REF: 'CORE-1' })
  server(on, now, { window: 1_000_000, percent: 30 })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const line = await pane.find({ type: 'Text', text: /model window/ })
  await pane.unmount()

  expect(line?.text).toContain('30% of the 1M model window')
  expect(line?.text).not.toContain('auto-compact')
})
