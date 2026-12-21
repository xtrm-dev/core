import { expect, mock, test } from 'claude-code/testing'

const MIN = 60_000

const ok = (data: unknown) => ({
  value: { exitCode: 0, stdout: JSON.stringify({ ok: true, data }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
})

type Ran = { argv: string[]; cwd?: string; env?: Record<string, string> }

// A session bound to an MMD issue, in a folder no mapped checkout holds, with
// the remote sb config mapping a core and a market-data checkout.
const setup = (on: Parameters<Parameters<typeof test>[1]>[1], env: Record<string, string>, ran: Ran[]) => {
  mock.clock(on, { now: 10_000 * MIN })
  mock.env(on, { HOME: '/home/t', ...env })
  on('process.run', (_, e) => {
    const init = (e as unknown as { init?: { cwd?: string; env?: Record<string, string> } }).init
    ran.push({ argv: e.argv, cwd: init?.cwd, env: init?.env })
    const verb = e.argv.slice(1, 3).join(' ')
    if (verb === 'issue show') {
      return ok({ id: 'iss_1', humanRef: 'MMD-6711', title: 'Backfill', lifecycleState: 'open', claim: null, operationalContext: { recent: [] }, pullRequests: [] })
    }
    if (verb === 'project list') return ok([{ id: 'prj_core', prefix: 'CORE' }, { id: 'prj_mmd', prefix: 'MMD' }])
    if (verb === 'project show') return ok({ id: ran.at(-1)?.cwd === '/srv/mmd' ? 'prj_mmd' : 'prj_core' })

    return ok({ sequence: 9 })
  })
  on('fs.read', () => ({
    value: JSON.stringify({ checkouts: { core: { root: '/srv/core', projectId: 'prj_core' }, mmd: { root: '/srv/mmd', projectId: 'prj_mmd' } } }),
  }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 200_000, percent: 40 }, rateLimits: [] } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__breakpoint__${e.name}` } }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
}

test('CORE-2930: the checkpoint and hold tools answer with a string result', async ($, on) => {
  const ran: Ran[] = []
  setup(on, { SUBSTRATE_ISSUE_REF: 'MMD-6711', SUBSTRATE_PROJECT: 'prj_mmd' }, ran)
  await $.session.start({ cwd: '/srv/mmd', surface: 'desktop', isInteractive: true })

  const queued = await $.tool.run({ tool: 'mcp__breakpoint__checkpoint_and_compact', tool_use_id: 'c', summary: 'done', next: 'go on' } as never)
  expect(queued.deny).toBeUndefined()
  // The host refuses an object here: only a string or content blocks pass.
  expect(typeof (queued as { result?: unknown }).result).toBe('string')
  expect((queued as { result: string }).result).toContain('Handoff recorded on MMD-6711 (entry 9)')

  const held = await $.tool.run({ tool: 'mcp__breakpoint__breakpoint_hold', tool_use_id: 'h', until: '30', reason: 'deploy' } as never)
  expect(typeof (held as { result?: unknown }).result).toBe('string')
  const cleared = await $.tool.run({ tool: 'mcp__breakpoint__breakpoint_hold', tool_use_id: 'h2', clear: true } as never)
  expect(typeof (cleared as { result?: unknown }).result).toBe('string')
})

test('CORE-2903: an MMD-bound session outside any checkout writes its handoff in the MMD checkout', async ($, on) => {
  const ran: Ran[] = []
  setup(on, { SUBSTRATE_ISSUE_REF: 'MMD-6711', SUBSTRATE_PROJECT: 'prj_mmd' }, ran)
  await $.session.start({ cwd: '/elsewhere/worktree', surface: 'desktop', isInteractive: true })

  const queued = await $.tool.run({ tool: 'mcp__breakpoint__checkpoint_and_compact', tool_use_id: 'c', summary: 'done', next: 'go on' } as never)
  expect(queued.deny).toBeUndefined()
  const append = ran.find(r => r.argv.slice(1, 3).join(' ') === 'journal append')
  expect(append?.argv).toContain('MMD-6711')
  expect(append?.cwd).toBe('/srv/mmd')
  expect(append?.env?.SUBSTRATE_PROJECT).toBe('prj_mmd')
  // No sb call runs in the core checkout while SUBSTRATE_PROJECT names MMD.
  expect(ran.filter(r => r.cwd === '/srv/core')).toEqual([])
})

// CORE-3006: $.process.run env replaces the whole environment. sbJson must
// carry the session PATH (and HOME, SUBSTRATE_HOLDER) under any override, or
// bare `sb` fails to spawn: ENOENT posix_spawn sb.
test('CORE-3006: an env override still spawns sb with the session PATH', async ($, on) => {
  const ran: Ran[] = []
  setup(on, { SUBSTRATE_ISSUE_REF: 'MMD-6711', PATH: '/home/t/.local/bin:/usr/bin', SUBSTRATE_HOLDER: 'manager1' }, ran)
  await $.session.start({ cwd: '/srv/mmd', surface: 'desktop', isInteractive: true })

  const queued = await $.tool.run({ tool: 'mcp__breakpoint__checkpoint_and_compact', tool_use_id: 'c', summary: 'done', next: 'go on' } as never)
  expect(queued.deny).toBeUndefined()
  const append = ran.find(r => r.argv.slice(1, 3).join(' ') === 'journal append')
  expect(append?.argv[0]).toBe('sb')
  expect(append?.env?.PATH).toBe('/home/t/.local/bin:/usr/bin')
  expect(append?.env?.HOME).toBe('/home/t')
  expect(append?.env?.SUBSTRATE_HOLDER).toBe('manager1')
  // The override itself survives, on top of the carried session env.
  expect(append?.env?.SUBSTRATE_PROJECT).toBe('prj_mmd')
  // A call with no override passes no env at all and inherits the session's.
  const show = ran.find(r => r.argv.slice(1, 3).join(' ') === 'issue show')
  expect(show?.env).toBeUndefined()
})

test('CORE-2903: with no SUBSTRATE_PROJECT the fallback folder stays the core checkout', async ($, on) => {
  const ran: Ran[] = []
  setup(on, { SUBSTRATE_ISSUE_REF: 'MMD-6711' }, ran)
  await $.session.start({ cwd: '/elsewhere/worktree', surface: 'desktop', isInteractive: true })

  await $.tool.run({ tool: 'mcp__breakpoint__checkpoint_and_compact', tool_use_id: 'c', summary: 'done', next: 'go on' } as never)
  const show = ran.find(r => r.argv.slice(1, 3).join(' ') === 'issue show')
  expect(show?.cwd).toBe('/srv/core')
  // The write still goes to the issue's own checkout.
  const append = ran.find(r => r.argv.slice(1, 3).join(' ') === 'journal append')
  expect(append?.cwd).toBe('/srv/mmd')
})
