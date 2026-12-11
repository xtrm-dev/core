import type { EngineInterface } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import {
  DEFAULT_COMPACT_WINDOW,
  MIN_AUTO_COMPACT,
  learnedFrom,
  learnedFromTranscript,
  measure,
  modelId,
  parseSize,
  perModelSize,
  projectRoot,
  resolveLimit,
  settingsPaths,
} from './autocompact'

const engine = (env: Record<string, string>, files: Record<string, string> = {}): EngineInterface =>
  ({
    env: { get: async (name: string) => env[name] },
    fs: {
      read: async (path: string) => {
        const found = files[path]
        if (found === undefined) throw new Error(`ENOENT: no such file or directory, open '${path}'`)

        return found
      },
    },
  }) as unknown as EngineInterface

const query = { learned: null as number | null, fallback: DEFAULT_COMPACT_WINDOW }

test('CORE-2899: a stated auto-compact size is read, an unusable one is not', () => {
  expect(parseSize(400_000)).toBe(400_000)
  expect(parseSize('400000')).toBe(400_000)
  expect(parseSize('400k')).toBe(400_000)
  expect(parseSize('1M')).toBe(1_000_000)
  expect(parseSize('1.5m')).toBe(1_500_000)
  expect(parseSize(` ${MIN_AUTO_COMPACT} `)).toBe(MIN_AUTO_COMPACT)
  // Claude Code ignores a size under 100k, "auto", and anything else.
  expect(parseSize(99_999)).toBeNull()
  expect(parseSize('80k')).toBeNull()
  expect(parseSize('auto')).toBeNull()
  expect(parseSize('')).toBeNull()
  expect(parseSize(Number.NaN)).toBeNull()
  expect(parseSize(true)).toBeNull()
})

test('CORE-2899: the settings walk reads the project root and the user file only', () => {
  expect(settingsPaths('/a/b', '/h', '/a')).toEqual([
    '/a/.claude/settings.local.json',
    '/a/.claude/settings.json',
    '/h/.claude/settings.json',
  ])
  // No checkout found: the session folder is the root, and no parent is read.
  expect(settingsPaths('/tmp/x/y', '/h', null)).toEqual([
    '/tmp/x/y/.claude/settings.local.json',
    '/tmp/x/y/.claude/settings.json',
    '/h/.claude/settings.json',
  ])
  expect(settingsPaths(undefined, '/h', null)).toEqual(['/h/.claude/settings.json'])
})

test('CORE-2899: the project root is the git checkout, and the walk stops there', async () => {
  const repo = engine({ HOME: '/h' }, { '/a/.git/HEAD': 'ref: refs/heads/main\n' })
  expect(await projectRoot(repo, '/a/b/c')).toBe('/a')

  // A worktree keeps .git as a file.
  const worktree = engine({ HOME: '/h' }, { '/w/.git': 'gitdir: /a/.git/worktrees/w\n' })
  expect(await projectRoot(worktree, '/w/src')).toBe('/w')

  // Nothing found: the session folder itself.
  expect(await projectRoot(engine({ HOME: '/h' }), '/tmp/x')).toBe('/tmp/x')
})

test('CORE-2899: the environment states the window first, then the model setting', async () => {
  const both = engine(
    { HOME: '/h', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400k' },
    {
      '/a/.claude/settings.json': JSON.stringify({
        autoCompactWindow: '200k',
        modelSettings: { opus: { autoCompactWindow: '300k' } },
      }),
      '/a/.git/HEAD': 'ref: refs/heads/main\n',
    },
  )
  expect(await resolveLimit(both, '/a', { ...query, model: 'claude-opus-4-5' })).toEqual({ limit: 400_000, source: 'env' })

  // The per-model row beats the top-level key, and "opus" fits "claude-opus-4-5".
  const perModel = engine(
    { HOME: '/h' },
    {
      '/a/.claude/settings.json': JSON.stringify({
        autoCompactWindow: '200k',
        modelSettings: { opus: { autoCompactWindow: '300k' } },
      }),
      '/a/.git/HEAD': 'ref: refs/heads/main\n',
    },
  )
  expect(await resolveLimit(perModel, '/a', { ...query, model: 'claude-opus-4-5' })).toEqual({ limit: 300_000, source: 'settings' })

  // An "auto" per-model row states no size: the top-level key is the fallback.
  const autoRow = engine(
    { HOME: '/h' },
    {
      '/a/.claude/settings.json': JSON.stringify({
        autoCompactWindow: '200k',
        modelSettings: { 'claude-opus-4-5': { autoCompactWindow: 'auto' } },
      }),
      '/a/.git/HEAD': 'ref: refs/heads/main\n',
    },
  )
  expect(await resolveLimit(autoRow, '/a', { ...query, model: 'claude-opus-4-5' })).toEqual({ limit: 200_000, source: 'settings' })

  // An unusable environment value is ignored, as Claude Code ignores it.
  const ignored = engine(
    { HOME: '/h', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '80k' },
    { '/a/.claude/settings.json': JSON.stringify({ autoCompactWindow: '200k' }), '/a/.git/HEAD': 'x' },
  )
  expect(await resolveLimit(ignored, '/a', query)).toEqual({ limit: 200_000, source: 'settings' })
})

test('CORE-2899: the model id and its per-model row', () => {
  expect(modelId(undefined, undefined, 'claude-opus-4-5')).toBe('claude-opus-4-5')
  expect(modelId('claude-sonnet-4-5', 'from-settings', 'claude-opus-4-5')).toBe('claude-sonnet-4-5')
  expect(modelId('  ', 'from-settings', undefined)).toBe('from-settings')
  expect(modelId(undefined, undefined, undefined)).toBeUndefined()

  const map = { opus: { autoCompactWindow: '300k' }, 'claude-opus-4-5': { autoCompactWindow: '400k' } }
  expect(perModelSize(map, 'claude-opus-4-5')).toBe('400k')
  expect(perModelSize({ opus: { autoCompactWindow: '300k' } }, 'claude-opus-4-1')).toBe('300k')
  expect(perModelSize(map, 'claude-haiku-4-5')).toBeUndefined()
  expect(perModelSize(map, undefined)).toBeUndefined()
})

test('CORE-2899: auto-compact off uses the model window; otherwise learned, then the default', async () => {
  expect(await resolveLimit(engine({ HOME: '/h', DISABLE_AUTO_COMPACT: '1' }), '/a', query)).toEqual({
    limit: null,
    source: 'off',
  })
  const off = engine({ HOME: '/h' }, { '/a/.claude/settings.json': JSON.stringify({ autoCompactEnabled: false }), '/a/.git/HEAD': 'x' })
  expect(await resolveLimit(off, '/a', query)).toEqual({ limit: null, source: 'off' })

  // The session's own last boundary beats the default.
  expect(await resolveLimit(engine({ HOME: '/h' }), '/a', { learned: 377_000, fallback: DEFAULT_COMPACT_WINDOW })).toEqual({
    limit: 377_000,
    source: 'learned',
  })

  // Nothing stated, nothing learned: the breakpoint default, not the model window.
  expect(await resolveLimit(engine({ HOME: '/h' }), '/a', query)).toEqual({
    limit: DEFAULT_COMPACT_WINDOW,
    source: 'default',
  })

  // A file that is not JSON, or not an object, is skipped, not fatal.
  expect(await resolveLimit(engine({ HOME: '/h' }, { '/a/.claude/settings.json': 'not json', '/a/.git/HEAD': 'x' }), '/a', query)).toEqual({
    limit: DEFAULT_COMPACT_WINDOW,
    source: 'default',
  })
})

test('CORE-2899: a compact_boundary line yields its preTokens', () => {
  const line = JSON.stringify({
    type: 'system',
    subtype: 'compact_boundary',
    compactMetadata: { trigger: 'auto', preTokens: 367_412 },
  })
  expect(learnedFrom(line)).toBe(367_412)
  expect(learnedFrom(JSON.stringify({ type: 'system', subtype: 'compact_boundary', compactMetadata: { pre_tokens: 301_000 } }))).toBe(301_000)
  expect(learnedFrom(JSON.stringify({ type: 'user', message: {} }))).toBeNull()
  expect(learnedFrom('not json')).toBeNull()

  const transcript = [
    JSON.stringify({ type: 'user' }),
    line,
    JSON.stringify({ type: 'assistant' }),
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', compactMetadata: { preTokens: 377_000 } }),
  ].join('\n')
  expect(learnedFromTranscript(transcript)).toBe(377_000)
  expect(learnedFromTranscript('')).toBeNull()
})

test('CORE-2899: context.percent is a share of the model window, and is rescaled', () => {
  // 30% of the 1M model is 300k tokens, which is 83% of the 360k default…
  const dflt = measure(1_000_000, 30, { limit: DEFAULT_COMPACT_WINDOW, source: 'default' })
  expect(Math.round(dflt.percent ?? 0)).toBe(83)
  // …75% of a stated 400k window…
  expect(measure(1_000_000, 30, { limit: 400_000, source: 'env' }).percent).toBe(75)
  // …and stays the model share when auto-compact is off.
  expect(measure(1_000_000, 30, { limit: null, source: 'off' })).toMatchObject({ window: 1_000_000, percent: 30 })

  // A limit larger than the model window cannot move the ceiling past it.
  expect(measure(1_000_000, 30, { limit: 2_000_000, source: 'settings' })).toMatchObject({
    limit: 1_000_000,
    window: 1_000_000,
    percent: 30,
  })

  // Without a model window there is nothing to rescale against.
  expect(measure(null, 30, { limit: 400_000, source: 'env' })).toMatchObject({ window: 400_000, percent: 30 })
  expect(measure(1_000_000, null, { limit: 400_000, source: 'env' }).percent).toBeNull()
})
