import type { EngineInterface } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { MIN_AUTO_COMPACT, measure, parseSize, resolveLimit, settingsPaths } from './autocompact'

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

test('CORE-2899: the settings files are read nearest first, user last', () => {
  expect(settingsPaths('/a/b', '/h')).toEqual([
    '/a/b/.claude/settings.local.json',
    '/a/.claude/settings.local.json',
    '/a/b/.claude/settings.json',
    '/a/.claude/settings.json',
    '/h/.claude/settings.json',
  ])
  expect(settingsPaths(undefined, '/h')).toEqual(['/h/.claude/settings.json'])
})

test('CORE-2899: the environment states the window first, then the setting', async () => {
  const both = engine(
    { HOME: '/h', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400k' },
    { '/a/.claude/settings.json': JSON.stringify({ autoCompactWindow: '200k' }) },
  )
  expect(await resolveLimit(both, '/a')).toEqual({ limit: 400_000, source: 'env' })

  // An unusable environment value is ignored, as Claude Code ignores it.
  const ignored = engine(
    { HOME: '/h', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '80k' },
    { '/a/.claude/settings.json': JSON.stringify({ autoCompactWindow: '200k' }) },
  )
  expect(await resolveLimit(ignored, '/a')).toEqual({ limit: 200_000, source: 'settings' })

  // The nearest file that states the key wins.
  const nearest = engine(
    { HOME: '/h' },
    {
      '/h/.claude/settings.json': JSON.stringify({ autoCompactWindow: '300k' }),
      '/a/b/.claude/settings.local.json': JSON.stringify({ autoCompactWindow: 500_000 }),
    },
  )
  expect(await resolveLimit(nearest, '/a/b')).toEqual({ limit: 500_000, source: 'settings' })

  // A file that is not JSON, or not an object, is skipped, not fatal.
  const junk = engine({ HOME: '/h' }, { '/a/b/.claude/settings.local.json': 'not json' })
  expect(await resolveLimit(junk, '/a/b')).toEqual({ limit: null, source: 'unset' })
})

test('CORE-2899: auto-compact off, and an auto size, keep the model window and say why', async () => {
  expect(await resolveLimit(engine({ HOME: '/h', DISABLE_AUTO_COMPACT: '1' }), '/a')).toEqual({
    limit: null,
    source: 'off',
  })
  const off = engine({ HOME: '/h' }, { '/a/.claude/settings.json': JSON.stringify({ autoCompactEnabled: false }) })
  expect(await resolveLimit(off, '/a')).toEqual({ limit: null, source: 'off' })

  const auto = engine({ HOME: '/h' }, { '/a/.claude/settings.json': JSON.stringify({ autoCompactWindow: 'auto' }) })
  expect(await resolveLimit(auto, '/a')).toEqual({ limit: null, source: 'auto' })

  expect(await resolveLimit(engine({ HOME: '/h' }), '/a')).toEqual({ limit: null, source: 'unset' })
})

test('CORE-2899: 30% of a 1M model is 75% of a 400k auto-compact window', () => {
  const m = measure(1_000_000, 30, { limit: 400_000, source: 'env' })
  expect(m).toEqual({ modelWindow: 1_000_000, limit: 400_000, window: 400_000, percent: 75, source: 'env' })

  // With no stated limit the share is already the model share.
  expect(measure(1_000_000, 30, { limit: null, source: 'off' }).percent).toBe(30)
  expect(measure(1_000_000, 30, { limit: null, source: 'unset' }).window).toBe(1_000_000)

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
