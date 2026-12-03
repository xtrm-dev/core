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
