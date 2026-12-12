import { expect, test } from 'claude-code/testing'
import { sbPlace } from './sb'

const CHECKOUTS = JSON.stringify({ checkouts: { core: { root: '/srv/core', projectId: 'prj_core' }, mmd: { root: '/srv/mmd', projectId: 'prj_mmd' } } })

// Only the two engine calls sbPlace makes.
const engine = (env: Record<string, string>) =>
  ({ env: { get: async (k: string) => env[k] }, fs: { read: async () => CHECKOUTS } }) as never

test('CORE-2903: outside every checkout, sb runs in the checkout of SUBSTRATE_PROJECT', async () => {
  const $ = engine({ HOME: '/home/t', SUBSTRATE_PROJECT: 'prj_mmd' })
  expect(await sbPlace($, '/elsewhere/worktree', '')).toBe('/srv/mmd')
  // A session inside a mapped checkout keeps its own folder.
  expect(await sbPlace($, '/srv/core/sub', '')).toBe('/srv/core/sub')
})

test('CORE-2903: with no SUBSTRATE_PROJECT the fallback stays the core checkout', async () => {
  expect(await sbPlace(engine({ HOME: '/home/t' }), '/elsewhere/worktree', '')).toBe('/srv/core')
})
