import { expect, mock, test } from 'claude-code/testing'

const MIN = 60_000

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

// The command CORE-2898 was observed with: a worker dispatch prompt that names
// a claim for another program to read.
const DISPATCH =
  "xt claude --role w6542 --prompt 'Work as w6542 on MMD-6542: run sb issue claim MMD-6542 --holder w6542, then read the contract.'"

const ok = (data: unknown) => ({
  value: { exitCode: 0, stdout: JSON.stringify({ ok: true, data }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
})

// A live claim by a holder, an absent claim (null), a claim carrying explicit
// timestamps, or 'error' for an sb answer sbJson cannot use.
type ClaimSpec = string | null | { holder: string; expiresAt?: number; releasedAt?: number } | 'error'

const issue = (ref: string, spec: ClaimSpec, now: number) => {
  const claim =
    spec === null || spec === 'error'
      ? null
      : typeof spec === 'string'
        ? { holder: spec, expiresAt: now + 30 * MIN, releasedAt: null }
        : { holder: spec.holder, expiresAt: spec.expiresAt ?? now + 30 * MIN, releasedAt: spec.releasedAt ?? null }

  return { id: `iss_${ref}`, humanRef: ref, title: `Work on ${ref}`, lifecycleState: 'open', claim, operationalContext: { recent: [] }, pullRequests: [] }
}

// A fake Substrate server: answers each sb call by its verb, and records which
// issues the mod read.
const server = (on: Parameters<typeof mock.env>[0], now: number, claims: Record<string, ClaimSpec>) => {
  const shown: string[] = []
  on('process.run', (_, e) => {
    const verb = e.argv.slice(1, 3).join(' ')
    if (verb === 'project show') return ok({ id: 'prj_core' })
    if (verb === 'project list') return ok([{ id: 'prj_core', prefix: 'CORE' }, { id: 'prj_mmd', prefix: 'MMD' }])
    if (verb === 'issue show') {
      const ref = e.argv[3] ?? ''
      shown.push(ref)
      const spec = claims[ref]
      if (spec === undefined) {
        return { value: { exitCode: 1, stdout: '', stderr: `${ref} not found`, isStdoutTruncated: false, isStderrTruncated: false } }
      }
      if (spec === 'error') {
        // sb answers, sbJson cannot use the answer.
        return { value: { exitCode: 0, stdout: JSON.stringify({ ok: false, error: 'store unavailable' }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
      }

      return ok(issue(ref, spec, now))
    }

    return ok([])
  })
  on('fs.read', () => ({ value: JSON.stringify({ checkouts: {} }) }))
  on('session.usage', () => ({ value: { startedAt: now - 120 * MIN, context: { window: 200_000, percent: 30 }, rateLimits: [] } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__breakpoint__${e.name}` } }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('tool.call', () => ({ result: {} }))

  return { shown }
}

test('CORE-2898: a claim quoted in a worker prompt does not rebind the session', async ($, on) => {
  const now = 10_000 * MIN
  mock.clock(on, { now })
  mock.env(on, { SUBSTRATE_ISSUE_REF: 'CORE-1', SUBSTRATE_HOLDER: 'bpclaim', HOME: '/home/t' })
  // The quoted issue carries a live claim of this session's holder: only the
  // quoted-text guard keeps the binding where it is.
  const { shown } = server(on, now, { 'CORE-1': 'bpclaim', 'MMD-6542': 'bpclaim' })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const bound = async () => {
    const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
    const row = await band.find({ key: 'open' })
    await band.unmount()

    return row?.text
  }
  expect(await bound()).toBe('CORE-1')

  await $.tool.call({ tool: 'Bash', command: DISPATCH } as never)

  expect(await bound()).toBe('CORE-1')
  // The claim text was never even read as a ref.
  expect(shown).not.toContain('MMD-6542')
})

test('CORE-2898: a real claim switches only when sb confirms this holder holds it', async ($, on) => {
  const now = 10_000 * MIN
  mock.clock(on, { now })
  mock.env(on, { SUBSTRATE_ISSUE_REF: 'CORE-1', SUBSTRATE_HOLDER: 'bpclaim', HOME: '/home/t' })
  server(on, now, {
    'CORE-1': 'bpclaim',
    'CORE-9': 'bpclaim',
    'CORE-10': 'bpclaim',
    'CORE-11': 'bpclaim',
    'CORE-12': 'other',
    'CORE-13': null,
    'CORE-14': { holder: 'bpclaim', releasedAt: now - MIN },
    'CORE-15': { holder: 'bpclaim', expiresAt: now - MIN },
    'CORE-16': 'error',
  })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const bound = async () => {
    const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
    const row = await band.find({ key: 'open' })
    await band.unmount()

    return row?.text
  }
  expect(await bound()).toBe('CORE-1')

  // An assignment in front, a folder change and a following command all run.
  await $.tool.call({ tool: 'Bash', command: '_ZO_DOCTOR=0 sb issue claim CORE-9 --holder bpclaim' } as never)
  expect(await bound()).toBe('CORE-9')
  await $.tool.call({ tool: 'Bash', command: 'cd /tmp && sb issue claim CORE-10' } as never)
  expect(await bound()).toBe('CORE-10')
  await $.tool.call({ tool: 'Bash', command: 'sb issue claim CORE-11; echo done' } as never)
  expect(await bound()).toBe('CORE-11')

  // sb does not confirm: a claim someone else holds, an unclaimed issue, and a
  // read that fails all leave the binding alone.
  await $.tool.call({ tool: 'Bash', command: 'sb issue claim CORE-12 --holder bpclaim' } as never)
  expect(await bound()).toBe('CORE-11')
  await $.tool.call({ tool: 'Bash', command: 'sb issue claim CORE-13 --holder bpclaim' } as never)
  expect(await bound()).toBe('CORE-11')
  await $.tool.call({ tool: 'Bash', command: 'sb issue claim CORE-404 --holder bpclaim' } as never)
  expect(await bound()).toBe('CORE-11')

  // A claim this holder released, one that lapsed, and an sb answer the mod
  // cannot read: all leave the binding alone.
  await $.tool.call({ tool: 'Bash', command: 'sb issue claim CORE-14 --holder bpclaim' } as never)
  expect(await bound()).toBe('CORE-11')
  await $.tool.call({ tool: 'Bash', command: 'sb issue claim CORE-15 --holder bpclaim' } as never)
  expect(await bound()).toBe('CORE-11')
  await $.tool.call({ tool: 'Bash', command: 'sb issue claim CORE-16 --holder bpclaim' } as never)
  expect(await bound()).toBe('CORE-11')
})

test('CORE-2898: without a holder there is nothing to confirm, but --holder names one', async ($, on) => {
  const now = 10_000 * MIN
  mock.clock(on, { now })
  mock.env(on, { SUBSTRATE_ISSUE_REF: 'CORE-1', HOME: '/home/t' })
  server(on, now, { 'CORE-1': 'bpclaim', 'CORE-9': 'bpclaim' })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const bound = async () => {
    const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
    const row = await band.find({ key: 'open' })
    await band.unmount()

    return row?.text
  }
  expect(await bound()).toBe('CORE-1')

  // No SUBSTRATE_HOLDER and no --holder: no holder to confirm, no switch.
  await $.tool.call({ tool: 'Bash', command: 'sb issue claim CORE-9' } as never)
  expect(await bound()).toBe('CORE-1')

  // The --holder in the command stands in for the unset env var.
  await $.tool.call({ tool: 'Bash', command: 'sb issue claim CORE-9 --holder bpclaim' } as never)
  expect(await bound()).toBe('CORE-9')
})

test('CORE-2898: a gh pr merge quoted in a prompt is not a break', async ($, on) => {
  const now = 10_000 * MIN
  mock.clock(on, { now })
  mock.env(on, { SUBSTRATE_ISSUE_REF: 'CORE-1', SUBSTRATE_HOLDER: 'bpclaim', HOME: '/home/t' })
  server(on, now, { 'CORE-1': 'bpclaim' })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const breaks = async () => {
    const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
    const row = await pane.find({ type: 'Text', text: /Breaks:/ })
    await pane.unmount()

    return row?.text
  }

  expect(await breaks()).toBeUndefined()
  await $.tool.call({ tool: 'Bash', command: "xt claude --prompt 'then run gh pr merge 4321 --squash'" } as never)
  expect(await breaks()).toBeUndefined()

  // The shapes that fooled the old regex, at the hook: a quoted prompt spanning
  // lines whose next line starts with gh pr merge, a heredoc body line, and a
  // separator inside a quoted word.
  const multiline = "xt claude --role w1 --prompt 'Do the two things.\ngh pr merge 4321 --squash\n'"
  await $.tool.call({ tool: 'Bash', command: multiline } as never)
  expect(await breaks()).toBeUndefined()
  await $.tool.call({ tool: 'Bash', command: ["cat > /tmp/note <<'EOF'", 'gh pr merge 77', 'EOF'].join('\n') } as never)
  expect(await breaks()).toBeUndefined()
  await $.tool.call({ tool: 'Bash', command: "echo 'a; gh pr merge 5'" } as never)
  expect(await breaks()).toBeUndefined()

  await $.tool.call({ tool: 'Bash', command: 'gh pr merge 4321 --squash' } as never)
  expect(await breaks()).toContain('PR #4321 merged')
})

test('CORE-2898: a merge target that is a flag reports no PR number', async ($, on) => {
  const now = 10_000 * MIN
  mock.clock(on, { now })
  mock.env(on, { SUBSTRATE_ISSUE_REF: 'CORE-1', SUBSTRATE_HOLDER: 'bpclaim', HOME: '/home/t' })
  server(on, now, { 'CORE-1': 'bpclaim' })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'gh pr merge --repo=acme/app2 --squash' } as never)

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const row = await pane.find({ type: 'Text', text: /Breaks:/ })
  await pane.unmount()

  // The flag names no PR: a bare merge, never PR #2 from the repo name.
  expect(row?.text).toContain('PR merged')
  expect(row?.text).not.toContain('PR #2')
})
