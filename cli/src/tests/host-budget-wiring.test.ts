import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const worktree = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => undefined));
const codex = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => undefined));
vi.mock('../utils/worktree-session.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../utils/worktree-session.js')>()),
    launchWorktreeSession: worktree,
}));
vi.mock('../utils/codex-worktree-session.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../utils/codex-worktree-session.js')>()),
    launchCodexWorktreeSession: codex,
}));

import { createClaudeCommand } from '../commands/claude.js';
import { createCodexCommand } from '../commands/codex.js';
import { createPiCommand } from '../commands/pi.js';

/** CORE-2920 review: `--override-host-budget <reason>` must reach the launcher from each command. */
describe('--override-host-budget wiring', () => {
    beforeEach(() => {
        worktree.mockClear();
        codex.mockClear();
    });
    afterEach(() => vi.restoreAllMocks());

    it.each([
        ['pi', createPiCommand, worktree, 'pi'],
        ['claude', createClaudeCommand, worktree, 'claude'],
    ] as const)('xt %s passes the reason to launchWorktreeSession', async (_name, make, launcher, runtime) => {
        await make().parseAsync(['demo', '--override-host-budget', 'operator: urgent'], { from: 'user' });
        expect(launcher).toHaveBeenCalledTimes(1);
        expect(launcher.mock.calls[0]?.[0]).toMatchObject({ runtime, name: 'demo', overrideHostBudget: 'operator: urgent' });
    });

    it('xt codex passes the reason to launchCodexWorktreeSession', async () => {
        await createCodexCommand().parseAsync(['demo', '--override-host-budget', 'operator: urgent'], { from: 'user' });
        expect(codex.mock.calls[0]?.[0]).toMatchObject({ name: 'demo', overrideHostBudget: 'operator: urgent' });
    });

    it('no flag means no override', async () => {
        await createPiCommand().parseAsync(['demo'], { from: 'user' });
        expect((worktree.mock.calls[0]?.[0] as { overrideHostBudget?: string }).overrideHostBudget).toBeUndefined();
    });
});
