import type { EngineInterface } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import {
  DEFAULT_COMPACT_WINDOW,
  MIN_AUTO_COMPACT,
  isFullModelId,
  learnFrom,
  measure,
  modelId,
  parseSize,
  perModelSize,
  projectRoot,
  resolveLimit,
  resolveModel,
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
  const file = {
    '/a/.claude/settings.json': JSON.stringify({
      autoCompactWindow: '200k',
      modelSettings: { 'claude-opus-4-5': { autoCompactWindow: '300k' } },
    }),
    '/a/.git/HEAD': 'ref: refs/heads/main\n',
  }
  // The environment limit wins outright.
  expect(await resolveLimit(engine({ HOME: '/h', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400k', ANTHROPIC_MODEL: 'claude-opus-4-5' }, file), '/a', query)).toEqual({
    limit: 400_000,
    source: 'env',
  })

  // ANTHROPIC_MODEL names the model, and its exact row beats the top-level key.
  expect(await resolveLimit(engine({ HOME: '/h', ANTHROPIC_MODEL: 'claude-opus-4-5' }, file), '/a', query)).toEqual({
    limit: 300_000,
    source: 'settings',
  })
  // The model setting names it too, and wins over ANTHROPIC_MODEL.
  const withModel = engine({ HOME: '/h', ANTHROPIC_MODEL: 'claude-sonnet-4-5' }, {
    ...file,
    '/a/.claude/settings.json': JSON.stringify({
      model: 'claude-opus-4-5',
      autoCompactWindow: '200k',
      modelSettings: { 'claude-opus-4-5': { autoCompactWindow: '300k' } },
    }),
  })
  expect(await resolveLimit(withModel, '/a', query)).toEqual({ limit: 300_000, source: 'settings' })
  // A row for a neighbouring id does not apply.
  expect(await resolveLimit(engine({ HOME: '/h', ANTHROPIC_MODEL: 'claude-opus-4' }, file), '/a', query)).toEqual({
    limit: 200_000,
    source: 'settings',
  })

  // An "auto" per-model row states no size: the top-level key is the fallback.
  const autoRow = engine(
    { HOME: '/h', ANTHROPIC_MODEL: 'claude-opus-4-5' },
    {
      '/a/.claude/settings.json': JSON.stringify({
        autoCompactWindow: '200k',
        modelSettings: { 'claude-opus-4-5': { autoCompactWindow: 'auto' } },
      }),
      '/a/.git/HEAD': 'ref: refs/heads/main\n',
    },
  )
  expect(await resolveLimit(autoRow, '/a', query)).toEqual({ limit: 200_000, source: 'settings' })

  // An unusable environment value is ignored, as Claude Code ignores it.
  const ignored = engine(
    { HOME: '/h', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '80k' },
    { '/a/.claude/settings.json': JSON.stringify({ autoCompactWindow: '200k' }), '/a/.git/HEAD': 'x' },
  )
  expect(await resolveLimit(ignored, '/a', query)).toEqual({ limit: 200_000, source: 'settings' })
})

test('CORE-2899: the model id and its per-model row', () => {
  // The host sends no model id: the setting wins over ANTHROPIC_MODEL.
  expect(modelId(undefined, 'claude-opus-4-5')).toBe('claude-opus-4-5')
  expect(modelId('from-settings', 'claude-opus-4-5')).toBe('from-settings')
  expect(modelId('  ', 'claude-opus-4-5')).toBe('claude-opus-4-5')
  expect(modelId(undefined, undefined)).toBeUndefined()

  const map = { opus: { autoCompactWindow: '300k' }, 'claude-opus-4-5': { autoCompactWindow: '400k' } }
  expect(perModelSize(map, 'claude-opus-4-5')).toBe('400k')
  // Exact only: a row for another model id never decides this one's window.
  expect(perModelSize({ 'claude-opus-4': '200k' }, 'claude-opus-4-5')).toBeUndefined()
  expect(perModelSize({ opus: { autoCompactWindow: '300k' } }, 'claude-opus-4-1')).toBeUndefined()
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

test('CORE-2899: only an automatic compaction the mod did not queue teaches the window', () => {
  // An automatic compaction is Claude Code's own decision.
  expect(learnFrom({ tokensBefore: 377_000 }, 'auto', false)).toEqual({ learned: 377_000 })
  // A person's /compact says nothing about the threshold.
  expect(learnFrom({ tokensBefore: 377_000 }, 'manual', false)).toEqual({})
  // Neither does the mod's own queued compaction, whatever trigger the host calls it.
  expect(learnFrom({ tokensBefore: 377_000 }, 'auto', true)).toEqual({})
  expect(learnFrom({ tokensBefore: 377_000 }, undefined, false)).toEqual({})
  // A reported threshold is the window, and it outranks the preTokens.
  expect(learnFrom({ tokensBefore: 377_000, thresholdTokens: 400_000 }, 'auto', false)).toEqual({ reported: 400_000 })
  // Unusable numbers teach nothing.
  expect(learnFrom({ tokensBefore: 80_000 }, 'auto', false)).toEqual({})
  expect(learnFrom({}, 'auto', false)).toEqual({})
})

test('CORE-2899: a reported threshold is used as stated, ahead of a learned one', async () => {
  // The compaction reported the threshold it used: that is the window.
  expect(await resolveLimit(engine({ HOME: '/h' }), '/a', { reported: 400_000, learned: 377_000, fallback: DEFAULT_COMPACT_WINDOW })).toEqual({
    limit: 400_000,
    source: 'reported',
  })
  // An automatic compaction's preTokens is the fallback evidence.
  expect(await resolveLimit(engine({ HOME: '/h' }), '/a', { reported: null, learned: 377_000, fallback: DEFAULT_COMPACT_WINDOW })).toEqual({
    limit: 377_000,
    source: 'learned',
  })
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

test('CORE-2902: an alias with no rule resolves nothing until a turn states the model', async () => {
  // The operator's file on 2026-12-11: "model": "opus", and /autocompact writes
  // its size under claude-opus-5-5. Before a turn states the running model there
  // is nothing to attribute the row to: it is not read.
  const file = {
    '/a/.claude/settings.json': JSON.stringify({
      model: 'opus',
      modelSettings: { 'claude-opus-5-5': { autoCompactWindow: '1m' } },
    }),
    '/a/.git/HEAD': 'ref: refs/heads/main\n',
  }
  expect(await resolveLimit(engine({ HOME: '/h' }, file), '/a', query)).toEqual({
    limit: DEFAULT_COMPACT_WINDOW,
    source: 'default',
    modelUnresolved: true,
  })
  // The turn states the running model: its own row is exact and is read.
  expect(await resolveLimit(engine({ HOME: '/h' }, file), '/a', { ...query, running: 'claude-opus-5-5' })).toEqual({
    limit: 1_000_000,
    source: 'settings',
  })
})

test('CORE-2902: a row for claude-opus-4 never decides claude-opus-5-5', async () => {
  const opus4 = {
    '/a/.claude/settings.json': JSON.stringify({
      model: 'opus',
      modelSettings: { 'claude-opus-4': { autoCompactWindow: '200k' } },
    }),
    '/a/.git/HEAD': 'x',
  }
  // One key in the alias's family is still not the running model's row: before
  // the first turn the id is unresolved and nothing is read.
  expect(await resolveLimit(engine({ HOME: '/h' }, opus4), '/a', query)).toEqual({
    limit: DEFAULT_COMPACT_WINDOW,
    source: 'default',
    modelUnresolved: true,
  })
  // The host states claude-opus-5-5: the claude-opus-4 row still does not apply.
  expect(await resolveLimit(engine({ HOME: '/h' }, opus4), '/a', { ...query, running: 'claude-opus-5-5' })).toEqual({
    limit: DEFAULT_COMPACT_WINDOW,
    source: 'default',
  })
})

test('CORE-2902: an unresolved model still reaches the reported, learned and default sources', async () => {
  const opus4 = {
    '/a/.claude/settings.json': JSON.stringify({ model: 'opus' }),
    '/a/.git/HEAD': 'x',
  }
  const engineOf = engine({ HOME: '/h' }, opus4)
  // The status says the model is not known yet on every one of them.
  expect(await resolveLimit(engineOf, '/a', { reported: 400_000, learned: null, fallback: DEFAULT_COMPACT_WINDOW })).toEqual({
    limit: 400_000,
    source: 'reported',
    modelUnresolved: true,
  })
  expect(await resolveLimit(engineOf, '/a', { reported: null, learned: 377_000, fallback: DEFAULT_COMPACT_WINDOW })).toEqual({
    limit: 377_000,
    source: 'learned',
    modelUnresolved: true,
  })
  expect(await resolveLimit(engineOf, '/a', query)).toEqual({
    limit: DEFAULT_COMPACT_WINDOW,
    source: 'default',
    modelUnresolved: true,
  })
  // Nothing names a model: no note, and the top-level key stays the fallback.
  const top = {
    '/a/.claude/settings.json': JSON.stringify({
      autoCompactWindow: '200k',
      modelSettings: { 'claude-opus-4': { autoCompactWindow: '300k' } },
    }),
    '/a/.git/HEAD': 'x',
  }
  expect(await resolveLimit(engine({ HOME: '/h' }, top), '/a', query)).toEqual({
    limit: 200_000,
    source: 'settings',
  })
})

test('CORE-2902: ANTHROPIC_DEFAULT_OPUS_MODEL is the rule Claude Code resolves an alias by', async () => {
  const file = {
    '/a/.claude/settings.json': JSON.stringify({
      model: 'opus',
      modelSettings: {
        'claude-opus-4-7': { autoCompactWindow: '250k' },
        'claude-opus-5-5': { autoCompactWindow: '1m' },
      },
    }),
    '/a/.git/HEAD': 'x',
  }
  // The rule names the id, so the row is exact. Probed live: --model opus with
  // this variable ran claude-opus-4-7.
  expect(
    await resolveLimit(engine({ HOME: '/h', ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-4-7' }, file), '/a', query),
  ).toEqual({ limit: 250_000, source: 'settings' })
  // The [1m] suffix the variable may carry is not part of the model id.
  expect(
    await resolveLimit(engine({ HOME: '/h', ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-4-7[1m]' }, file), '/a', query),
  ).toEqual({ limit: 250_000, source: 'settings' })
  // A row keyed under the [1m] spelling is the same model's row.
  const suffixed = {
    '/a/.claude/settings.json': JSON.stringify({
      model: 'opus',
      modelSettings: { 'claude-opus-4-7[1m]': { autoCompactWindow: '1m' } },
    }),
    '/a/.git/HEAD': 'x',
  }
  expect(
    await resolveLimit(
      engine({ HOME: '/h', ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-4-7[1m]' }, suffixed),
      '/a',
      query,
    ),
  ).toEqual({ limit: 1_000_000, source: 'settings' })
})

test('CORE-2902: a full id in the model setting is used as stated, and no key is matched by family', () => {
  expect(isFullModelId('claude-opus-5-5')).toBe(true)
  expect(isFullModelId('claude-opus-4-7[1m]')).toBe(true)
  expect(isFullModelId('us.anthropic.claude-opus-4-7')).toBe(true)
  expect(isFullModelId('opus')).toBe(false)
  expect(isFullModelId('sonnet[1m]')).toBe(false)

  // The host's own field wins over everything the person wrote.
  expect(resolveModel('claude-opus-5-5', 'claude-opus-4-7', {})).toEqual({ id: 'claude-opus-5-5' })
  // A full id in the setting needs no rule.
  expect(resolveModel(null, 'claude-opus-4-7', {})).toEqual({ id: 'claude-opus-4-7' })
  // A bare alias with no rule stays unresolved: nothing is matched by family.
  expect(resolveModel(null, 'opus', {})).toBeNull()
  expect(resolveModel(null, 'opusplan', {})).toBeNull()
  expect(resolveModel(null, undefined, {})).toBeNull()
  // The rule's own [1m] spelling is kept as the same model's alternate.
  expect(resolveModel(null, 'opus', { opus: 'claude-opus-4-7[1m]' })).toEqual({
    id: 'claude-opus-4-7',
    also: ['claude-opus-4-7[1m]'],
  })
  // A model the variable names in another family resolves to nothing here: the
  // alias is the session's, the id is the one it maps to.
  expect(resolveModel(null, 'haiku', { opus: 'claude-opus-4-7' })).toBeNull()
})

test('CORE-2902: the [1m] spelling of the running model is the same model row', async () => {
  // Probed live: --model 'claude-opus-4-7[1m]' reports usage.model = claude-opus-4-7.
  const suffixed = {
    '/a/.claude/settings.json': JSON.stringify({
      model: 'claude-opus-4-7[1m]',
      modelSettings: { 'claude-opus-4-7[1m]': { autoCompactWindow: '1m' } },
    }),
    '/a/.git/HEAD': 'x',
  }
  expect(
    await resolveLimit(engine({ HOME: '/h' }, suffixed), '/a', { ...query, running: 'claude-opus-4-7' }),
  ).toEqual({ limit: 1_000_000, source: 'settings' })
  // A different model's [1m] row is not the running model's.
  expect(
    await resolveLimit(engine({ HOME: '/h' }, suffixed), '/a', { ...query, running: 'claude-opus-5-5' }),
  ).toEqual({ limit: DEFAULT_COMPACT_WINDOW, source: 'default' })
})

test('CORE-2902: an alias rule with a [1m] spelling is read after a turn states the model', async () => {
  const file = {
    '/a/.claude/settings.json': JSON.stringify({
      model: 'opus',
      modelSettings: { 'claude-opus-4-7[1m]': { autoCompactWindow: '1m' } },
    }),
    '/a/.git/HEAD': 'x',
  }
  const env = { HOME: '/h', ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-4-7[1m]' }
  // Before a turn the rule names the model and the [1m] spelling is its other key.
  expect(await resolveLimit(engine(env, file), '/a', query)).toEqual({ limit: 1_000_000, source: 'settings' })
  // The host states claude-opus-4-7 and strips the suffix; the rule's spelling
  // still carries the row, so a /autocompact size is not lost after the first turn.
  expect(await resolveLimit(engine(env, file), '/a', { ...query, running: 'claude-opus-4-7' })).toEqual({
    limit: 1_000_000,
    source: 'settings',
  })
})
