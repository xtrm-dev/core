import { expect, mock, test } from 'claude-code/testing'

import { detectQuestions, extractPromises, isInjectedText, promiseVerdict } from './detect'
import { GOLDEN } from './golden'

test('question detection matches operator-questions.py on its fixtures', async () => {
  for (const c of GOLDEN.questions) {
    const got = await detectQuestions(c.text)
    expect({ text: c.text, got }).toEqual({ text: c.text, got: c.want.map(w => ({ qid: w.qid, q: w.q })) })
  }
})

test('promise extraction matches promise-check.py on its fixtures', async () => {
  for (const c of GOLDEN.promises) {
    const got = await extractPromises(c.text)
    expect({ text: c.text, got }).toEqual({
      text: c.text,
      got: c.want.map(w => ({ qid: w.qid, text: w.text, key: w.key })),
    })
  }
})

const MIN = 60_000

const BAND = {
  plugin: 'operator-desk',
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
  plugin: 'operator-desk',
  component: 'Pane',
  requestId: 'operator-desk',
  props: {
    title: 'Operator desk',
    isFocused: false,
    bodyColumns: 70,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

test('a question and a promise from the agent show above the prompt and in the pane', async ($, on) => {
  const now = 10_000 * MIN
  const clock = mock.clock(on, { now })
  mock.env(on, { HOME: '/home/t', SUBSTRATE_ISSUE_REF: 'CORE-1' })
  const ran: string[][] = []
  on('process.run', (_, e) => {
    ran.push([...e.argv])
    const stdout = String(e.argv[1]).endsWith('pm_role.py') ? 'manager (role file)\n' : '[]'

    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('tool.call', () => ({ result: {} }))

  await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })
  await $.turn.complete({
    answer: 'The gate is green. I will merge after the 18:00Z acceptance.\n\nDo you want me to merge PR 12 before the window?',
    durationMs: 1000,
    isAborted: false,
    turnId: 't1',
    reason: 'answer',
  })
  await clock.advance(30 * MIN)

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const band = await $.ui.mount({ ...BAND, surface })
    expect((await band.find({ key: 'open' }))?.text).toBe('1 question')
    expect((await band.find({ type: 'Text', text: /waiting on you/ }))?.text).toContain('oldest')
    expect((await band.find({ type: 'Text', text: /18:00Z/ }))?.text).toContain('18:00Z')
    await band.unmount()

    const pane = await $.ui.mount({ ...PANE, surface })
    expect((await pane.find({ type: 'Text', text: /merge PR 12/ }))?.text).toBe('Do you want me to merge PR 12 before the window?')
    expect((await pane.find({ type: 'Text', text: /no timer/ }))?.text).toContain('not in the journal')
    expect((await pane.find({ type: 'Text', text: /^manager/ }))?.text).toContain('CORE-1')
    await pane.unmount()
  }

  // A timer set later keeps the promise: it leaves the band.
  await $.tool.call({ tool: 'CronCreate', cron: '0 18 * * *', prompt: 'ask about the merge' } as never)
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await band.find({ type: 'Text', text: /18:00Z/ })).toBeUndefined()
  await band.unmount()
})

test('an answer to a promise reminder says kept or dropped', async () => {
  expect(promiseVerdict('That promise is kept: my last message reported CI as green.')).toBe('kept')
  expect(promiseVerdict('It was already delivered in the last turn.')).toBe('kept')
  expect(promiseVerdict('Dropped: the window moved, so it no longer applies.')).toBe('dropped')
  expect(promiseVerdict('Setting a timer for 18:00Z now.')).toBe(null)
  expect(isInjectedText('[operator-desk] You promised: "x"')).toBe(true)
})

test('Kept in the pane closes a promise', async ($, on) => {
  const now = 10_000 * MIN
  mock.clock(on, { now })
  mock.env(on, { HOME: '/home/t' })
  on('process.run', () => ({ value: { exitCode: 0, stdout: '[]', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('fs.ancestors', () => ({ value: [] }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.complete', (_, e) => ({ text: e.answer }))

  await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })
  await $.turn.complete({ answer: "I'll tell you when CI comes back.", durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' })

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const kept = await pane.find({ type: 'Button', text: 'Kept' })
  expect(kept).toBeDefined()
  await pane.press({ key: String(kept?.key) })
  await pane.unmount()

  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await band.find({ key: 'open' })).toBeUndefined()
  await band.unmount()
  const after = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await after.find({ type: 'Text', text: /kept/ }))?.text).toContain('kept')
  await after.unmount()
})

test('an operator blocker read live through sb is waiting until a decision answers it', async ($, on) => {
  const now = 10_000 * MIN
  mock.clock(on, { now })
  mock.env(on, { HOME: '/home/t', SUBSTRATE_ISSUE_REF: 'CORE-1' })
  let answered = false
  const ok = (data: unknown) => ({
    value: { exitCode: 0, stdout: JSON.stringify({ ok: true, data }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
  })
  on('process.run', (_, e) => {
    if (e.argv[0] !== 'sb') return ok('')
    const kind = e.argv[e.argv.indexOf('--kind') + 1]
    if (kind === 'blocker') {
      return ok([
        { id: 'jrn_b1', sequence: 4, kind: 'blocker', createdAt: now - 90 * MIN, semantic: { summary: 'q', for: 'operator', qid: 'q-1234abcd', q: 'Merge the window fix tonight?', rec: 'Yes, after CI.' } },
        { id: 'jrn_b2', sequence: 5, kind: 'blocker', createdAt: now - 60 * MIN, semantic: { summary: 'internal', for: 'lead' } },
      ])
    }
    if (kind === 'decision') {
      return ok(answered ? [{ id: 'jrn_d1', sequence: 6, kind: 'decision', createdAt: now, semantic: { summary: 'a', answers: 'q-1234abcd' } }] : [])
    }

    return ok([])
  })
  on('fs.read', () => ({ value: JSON.stringify({ checkouts: {} }) }))
  on('fs.ancestors', () => ({ value: [] }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await pane.find({ type: 'Text', text: /Merge the window fix/ }))?.text).toBe('Merge the window fix tonight?')
  expect((await pane.find({ type: 'Text', text: /Recommendation/ }))?.text).toContain('Yes, after CI.')
  expect(await pane.find({ type: 'Text', text: /internal/ })).toBeUndefined()
  answered = true
  await pane.press({ key: 'refresh' })
  await pane.unmount()

  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await band.find({ key: 'open' })).toBeUndefined()
  await band.unmount()
})

test('the agent clears a misread promise with the resolve tool, and the operator can undo it', async ($, on) => {
  const now = 10_000 * MIN
  const clock = mock.clock(on, { now })
  mock.env(on, { HOME: '/home/t', SUBSTRATE_ISSUE_REF: 'CORE-1' })
  on('process.run', (_, e) => {
    const stdout = String(e.argv[1]).endsWith('pm_role.py') ? 'manager (role file)\n' : '[]'

    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  const tools: string[] = []
  on('tool.register', (_, e) => {
    tools.push(e.name)

    return { value: { tool: `mcp__operator-desk__${e.name}` } }
  })
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.complete', (_, e) => ({ text: e.answer }))

  await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })
  expect(tools).toContain('resolve')
  await $.turn.complete({
    answer: 'The plan: I will merge after the 18:00Z acceptance.',
    durationMs: 1000,
    isAborted: false,
    turnId: 't1',
    reason: 'answer',
  })
  await clock.advance(MIN)

  const resolve = (args: Record<string, unknown>) =>
    $.tool.run({ tool: 'mcp__operator-desk__resolve', tool_use_id: 'r', ...args } as never)
  const before = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await before.find({ type: 'Text', text: /18:00Z/ }))?.text).toContain('18:00Z')
  await before.unmount()

  expect((await resolve({ id: 'p-nope', outcome: 'dropped', reason: 'x' })).deny).toContain('No open item')
  expect((await resolve({ id: 'p-nope', outcome: 'dropped' })).deny).toContain('required')

  // Read the promise's id from the pane's Kept button key.
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const keptKey = String((await pane.find({ type: 'Button', text: 'Kept' }))?.key ?? '')
  await pane.unmount()
  const id = keptKey.replace(/^kept-/, '')
  expect(id).toMatch(/^p-/)
  expect((await resolve({ id, outcome: 'not_a_question', reason: 'x' })).deny).toContain('is a promise')
  const ok = await resolve({ id, outcome: 'not_a_promise', reason: 'a plan, not a commitment' })
  expect(ok.text).toContain('Resolved')
  // The host takes a string result, never an object (CORE-2930).
  expect(typeof (ok as { result?: unknown }).result).toBe('string')

  const after = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await after.find({ type: 'Text', text: /18:00Z/ })).toBeUndefined()
  await after.unmount()

  const shown = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await shown.find({ type: 'Text', text: /a plan, not a commitment/ }))?.text).toContain('not a promise')
  await shown.press({ key: `undo-${id}` })
  await shown.unmount()

  const back = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await back.find({ type: 'Text', text: /18:00Z/ }))?.text).toContain('18:00Z')
  await back.unmount()
})

test('a journal blocker cannot be cleared by the agent, even under a chat id it cleared first', async ($, on) => {
  const now = 10_000 * MIN
  const clock = mock.clock(on, { now })
  mock.env(on, { HOME: '/home/t', SUBSTRATE_ISSUE_REF: 'CORE-1' })
  let filed = false
  const ok = (data: unknown) => ({
    value: { exitCode: 0, stdout: JSON.stringify({ ok: true, data }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
  })
  let chatQid = ''
  on('process.run', (_, e) => {
    if (e.argv[0] !== 'sb') return ok('')
    const kind = e.argv[e.argv.indexOf('--kind') + 1]
    if (kind === 'blocker' && filed) {
      return ok([{ id: 'jrn_b1', sequence: 4, kind: 'blocker', createdAt: now, semantic: { summary: 'q', for: 'operator', qid: chatQid, q: 'Do you want me to merge PR 12 before the window?' } }])
    }

    return ok([])
  })
  on('fs.read', () => ({ value: JSON.stringify({ checkouts: {} }) }))
  on('fs.ancestors', () => ({ value: [] }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__operator-desk__${e.name}` } }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  const resolve = (args: Record<string, unknown>) =>
    $.tool.run({ tool: 'mcp__operator-desk__resolve', tool_use_id: 'r', ...args } as never)

  await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })
  await $.turn.complete({ answer: 'Do you want me to merge PR 12 before the window?', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(MIN)
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  chatQid = String((await pane.find({ type: 'Button', text: 'Dismiss' }))?.key ?? '').replace(/^dismiss-/, '')
  await pane.unmount()
  expect(chatQid).toMatch(/^q-/)

  // The agent clears the chat question, then files it as a blocker with the same id.
  expect((await resolve({ id: chatQid, outcome: 'not_a_question', reason: 'x' })).text).toContain('Resolved')
  filed = true
  await clock.advance(5 * MIN)
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await band.find({ key: 'open' }))?.text).toBe('1 question')
  await band.unmount()

  // Now a blocker: every outcome is refused.
  for (const outcome of ['not_a_question', 'kept', 'dropped', 'not_a_promise']) {
    expect((await resolve({ id: chatQid, outcome, reason: 'x' })).deny).toContain('operator blocker')
  }
})

test('Undo of an agent clear leaves the operator\'s own Kept mark alone', async ($, on) => {
  const now = 10_000 * MIN
  const clock = mock.clock(on, { now })
  mock.env(on, { HOME: '/home/t', SUBSTRATE_ISSUE_REF: 'CORE-1' })
  on('process.run', () => ({ value: { exitCode: 0, stdout: '[]', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__operator-desk__${e.name}` } }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  const resolve = (args: Record<string, unknown>) =>
    $.tool.run({ tool: 'mcp__operator-desk__resolve', tool_use_id: 'r', ...args } as never)

  await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })
  await $.turn.complete({ answer: 'I will merge after the 18:00Z acceptance.', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(MIN)
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const id = String((await pane.find({ type: 'Button', text: 'Kept' }))?.key ?? '').replace(/^kept-/, '')
  await pane.press({ key: `kept-${id}` })
  await pane.unmount()

  // Already kept by the operator: no longer open, so the agent cannot clear it.
  expect((await resolve({ id, outcome: 'kept', reason: 'x' })).deny).toContain('No open item')
  const after = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await after.find({ type: 'Text', text: /kept/ }))?.text).toContain("kept just now")
  await after.unmount()
})
