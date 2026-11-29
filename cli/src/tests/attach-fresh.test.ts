import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildFreshLaunchOptions, createAttachCommand, freshOnlyOptions, readFreshPrompt } from '../commands/attach.js';
import { withRestoredDispatcher } from '../core/dispatcher-identity.js';
import type { WorktreeInfo } from '../commands/worktree.js';

const mocks = vi.hoisted(() => ({
  launchWorktreeSession: vi.fn(async () => {}),
  launchCodexWorktreeSession: vi.fn(async () => {}),
  listXtWorktrees: vi.fn((): unknown[] => []),
}));

vi.mock('../commands/worktree.js', () => ({ getRepoRoot: () => '/repo', listXtWorktrees: mocks.listXtWorktrees }));
vi.mock('../utils/worktree-pane-issue.js', () => ({ resolveWorktreePaneIssue: () => null }));
vi.mock('../utils/codex-worktree-session.js', () => ({ launchCodexWorktreeSession: mocks.launchCodexWorktreeSession }));
vi.mock('../utils/worktree-session.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/worktree-session.js')>()),
  launchWorktreeSession: mocks.launchWorktreeSession,
}));

beforeEach(() => {
  mocks.launchWorktreeSession.mockClear();
  mocks.launchCodexWorktreeSession.mockClear();
  mocks.listXtWorktrees.mockReset();
  mocks.listXtWorktrees.mockReturnValue([]);
});

// CORE-2775: the pure part of `xt attach --fresh`.
const wt = (over: Partial<WorktreeInfo> = {}): WorktreeInfo => ({
  path: '/r/.xtrm/worktrees/core-xt-claude-lead-a', branch: 'refs/heads/xt/lead-a', runtime: 'claude', ...over,
}) as WorktreeInfo;

describe('buildFreshLaunchOptions', () => {
  it('takes slug, branch, issue and the restored dispatcher from the worktree, flags from the caller', () => {
    const o = buildFreshLaunchOptions(wt(), { role: 'lead', model: 'opus', prompt: 'go', attach: false, newSession: true, parent: '$2', json: true }, {
      issue: { ref: 'CORE-1', source: 'meta', bindingId: 'b1' },
      dispatcher: { XTRM_DISPATCHER_PARTICIPANT: 'g04z' },
    });
    expect(o).toMatchObject({ runtime: 'claude', role: 'lead', model: 'opus', prompt: 'go', issue: 'CORE-1', attach: false, newSession: true, parent: '$2', json: true });
    expect(o.existingWorktree).toEqual({
      path: '/r/.xtrm/worktrees/core-xt-claude-lead-a', branch: 'xt/lead-a', slug: 'lead-a',
      dispatcher: { XTRM_DISPATCHER_PARTICIPANT: 'g04z' },
    });
  });
  it('an explicit --issue wins; no issue and no issue leaves it absent', () => {
    expect(buildFreshLaunchOptions(wt(), { issue: 'X-2' }, { issue: { ref: 'CORE-1', source: 'meta', bindingId: null }, dispatcher: {} }).issue).toBe('X-2');
    expect(buildFreshLaunchOptions(wt(), {}, { issue: null, dispatcher: {} }).issue).toBeUndefined();
  });
  it('forwards --json to the launcher', () => {
    expect(buildFreshLaunchOptions(wt(), { json: true }, { issue: null, dispatcher: {} }).json).toBe(true);
  });
  it('rejects a worktree whose name carries no holder', () => {
    expect(() => buildFreshLaunchOptions(wt({ path: '/r/odd-dir' }), {}, { issue: null, dispatcher: {} })).toThrow(/cannot derive its holder/);
  });
  it('forwards --no-follow as follow: false and leaves follow undefined otherwise', () => {
    const deps = { issue: null, dispatcher: {} };
    expect(buildFreshLaunchOptions(wt(), { follow: false }, deps).follow).toBe(false);
    expect(buildFreshLaunchOptions(wt(), {}, deps).follow).toBeUndefined();
  });
});

describe('readFreshPrompt', () => {
  it('reads @file, passes text through', () => {
    expect(readFreshPrompt('plain')).toBe('plain');
    expect(readFreshPrompt('@/x/y', (f) => `body of ${f}`)).toBe('body of /x/y');
    expect(readFreshPrompt(undefined)).toBeUndefined();
  });
});

describe('withRestoredDispatcher', () => {
  it('drops the caller-resolved dispatcher keys and keeps only the restored ones; other keys stay', () => {
    const env = { SUBSTRATE_HOLDER: 'h', XTRM_DISPATCHER_NAME: 'caller', XTRM_DISPATCHER_ADDRESS: 'uds:/c', XTRM_DISPATCHER_PARTICIPANT: 'caller', XTRM_PARENT_PANE_ID: '%1' };
    expect(withRestoredDispatcher(env, { XTRM_DISPATCHER_PARTICIPANT: 'lead', EVIL: 'x' })).toEqual({
      SUBSTRATE_HOLDER: 'h', XTRM_PARENT_PANE_ID: '%1', XTRM_DISPATCHER_PARTICIPANT: 'lead',
    });
    expect(withRestoredDispatcher(env, {})).toEqual({ SUBSTRATE_HOLDER: 'h', XTRM_PARENT_PANE_ID: '%1' });
  });
});

describe('freshOnlyOptions', () => {
  it('names every fresh-only option that was given, and nothing for a plain attach', () => {
    expect(freshOnlyOptions({ attach: true })).toEqual([]);
    expect(freshOnlyOptions({ attach: true, json: true })).toEqual(['--json']);
    // CORE-2792 review item 1: --role is NOT fresh-only any more. A resume drops a
    // role no launch ledger names, and `xt attach <name> --role <name>` is how the
    // operator restores it, so the flag must be accepted without --fresh.
    expect(freshOnlyOptions({ role: 'r', model: 'm', prompt: 'p', issue: 'b', window: true, newSession: true, pane: 's:w', workers: true, windowName: 'workers', session: 's', layout: 'tiled', parent: '$1', json: true, attach: false, yolo: false }))
      .toEqual(['--model', '--prompt', '--issue', '--window', '--new-session', '--pane', '--workers', '--window-name', '--session', '--layout', '--parent', '--json', '--no-attach', '--no-yolo']);
  });
  it('names --no-follow only when the operator gave it', () => {
    expect(freshOnlyOptions({ follow: false, attach: true })).toEqual(['--no-follow']);
    expect(freshOnlyOptions({ follow: true, attach: true })).toEqual([]);
  });
});

describe('xt attach --fresh forwards the placement surface', () => {
  const codex = { path: '/r/.xtrm/worktrees/core-xt-codex-demo', branch: 'refs/heads/xt/demo', runtime: 'codex' };

  it('forwards pane, workers, session, layout, window-name and --no-follow to the Codex launcher', async () => {
    mocks.listXtWorktrees.mockReturnValue([codex]);
    await createAttachCommand().parseAsync(['node', 'xt', 'demo', '--fresh', '--pane', 'op:1.0', '--workers', '--session', 'op', '--layout', 'tiled', '--window-name', 'workers', '--no-follow', '--no-attach']);
    expect(mocks.launchCodexWorktreeSession).toHaveBeenCalledWith(expect.objectContaining({
      pane: 'op:1.0', workers: true, session: 'op', layout: 'tiled', windowName: 'workers', follow: false,
    }));
  });

  it('leaves follow undefined for the Codex launcher when --no-follow is absent', async () => {
    mocks.listXtWorktrees.mockReturnValue([codex]);
    await createAttachCommand().parseAsync(['node', 'xt', 'demo', '--fresh', '--pane', 'op:1.5', '--no-attach']);
    expect(mocks.launchCodexWorktreeSession).toHaveBeenCalledWith(expect.objectContaining({ pane: 'op:1.5', follow: undefined }));
  });

  it('forwards --no-follow to the pi/claude launcher too', async () => {
    mocks.listXtWorktrees.mockReturnValue([{ path: '/r/.xtrm/worktrees/core-xt-pi-demo', branch: 'refs/heads/xt/demo', runtime: 'pi' }]);
    await createAttachCommand().parseAsync(['node', 'xt', 'demo', '--fresh', '--no-follow', '--no-attach']);
    expect(mocks.launchWorktreeSession).toHaveBeenCalledWith(expect.objectContaining({ follow: false }));
  });
});

describe('xt attach refusals under --json', () => {
  type Run = { stdout: string; stderr: string };

  const runAttach = async (argv: string[]): Promise<Run> => {
    const out: string[] = [];
    const err: string[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      out.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    const error = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      err.push(args.map(String).join(' '));
    });
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number): never => {
      throw new Error(`exit:${code}`);
    }) as typeof process.exit);
    try {
      await createAttachCommand().parseAsync(['node', 'xt', ...argv]);
      throw new Error('expected the command to refuse');
    } catch (thrown) {
      if (!(thrown instanceof Error) || !thrown.message.startsWith('exit:')) throw thrown;
    } finally {
      write.mockRestore();
      error.mockRestore();
      exit.mockRestore();
    }
    return { stdout: out.join(''), stderr: err.join('\n') };
  };

  const onlyOutcome = (stdout: string): Record<string, unknown> => {
    const lines = stdout.split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    return JSON.parse(lines[0]) as Record<string, unknown>;
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('emits one fresh_flags_require_fresh outcome for fresh flags without --fresh', async () => {
    const outcome = onlyOutcome((await runAttach(['--json'])).stdout);
    expect(outcome).toMatchObject({ schema_version: 'xtrm.command-outcome.v1', status: 'rejected', reason_code: 'fresh_flags_require_fresh' });
    expect(String(outcome.summary)).toContain('--json');
    expect(outcome).not.toHaveProperty('runtime');
  });

  it('emits one fresh_name_required outcome for --fresh without a worktree name', async () => {
    const outcome = onlyOutcome((await runAttach(['--fresh', '--json'])).stdout);
    expect(outcome).toMatchObject({ schema_version: 'xtrm.command-outcome.v1', status: 'rejected', reason_code: 'fresh_name_required' });
    expect(outcome).not.toHaveProperty('runtime');
  });

  it('emits one worktree_not_found outcome instead of the human hint', async () => {
    mocks.listXtWorktrees.mockReturnValue([{ path: '/r/.xtrm/worktrees/core-xt-codex-demo', branch: 'refs/heads/xt/demo', runtime: 'codex' }]);
    const run = await runAttach(['nope', '--fresh', '--json']);
    const parsed = onlyOutcome(run.stdout);
    expect(parsed).toMatchObject({ schema_version: 'xtrm.command-outcome.v1', status: 'rejected', reason_code: 'worktree_not_found' });
    expect(String(parsed.summary)).toContain('nope');
    expect(parsed).not.toHaveProperty('runtime');
  });

  it('emits one fresh_launch_options_invalid outcome carrying the known runtime', async () => {
    mocks.listXtWorktrees.mockReturnValue([{ path: '/r/odd-dir', branch: 'refs/heads/xt/demo', runtime: 'codex' }]);
    const parsed = onlyOutcome((await runAttach(['odd-dir', '--fresh', '--json'])).stdout);
    expect(parsed).toMatchObject({
      schema_version: 'xtrm.command-outcome.v1', status: 'rejected', reason_code: 'fresh_launch_options_invalid',
      runtime: { name: 'codex', version: null },
    });
    expect(String(parsed.summary)).toContain('cannot derive its holder');
  });

  it('keeps the human refusal on stderr and off stdout without --json', async () => {
    mocks.listXtWorktrees.mockReturnValue([{ path: '/r/.xtrm/worktrees/core-xt-codex-demo', branch: 'refs/heads/xt/demo', runtime: 'codex' }]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { stdout, stderr } = await runAttach(['nope', '--fresh']);
    expect(stderr).toContain('No xt worktree found matching "nope"');
    expect(log.mock.calls.flat().join(' ')).toContain('xt worktree list');
    expect(stdout).not.toContain('xtrm.command-outcome');
  });
});
