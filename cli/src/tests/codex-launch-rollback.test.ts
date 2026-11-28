import { describe, expect, it, vi } from 'vitest';

// CORE-2827 review: the codex cleanup deletes the branch only when this launch created it,
// the same rule the pi/claude cleanup applies. A branch that existed before the launch is
// not this launch's to delete.

const mocked = vi.hoisted(() => ({ spawnSync: vi.fn() }));

vi.mock('node:child_process', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:child_process')>();
    return { ...actual, spawnSync: mocked.spawnSync };
});

describe('codex launch cleanup branch ownership', () => {
    it('deletes the branch this launch created', async () => {
        mocked.spawnSync.mockReset();
        mocked.spawnSync.mockReturnValue({ status: 0, stdout: '', stderr: '' });
        const { cleanupCreatedLaunch } = await import('../utils/codex-worktree-session.js');

        cleanupCreatedLaunch('/repo', '/repo/.xtrm/worktrees/x', 'xt/x', 'codex-x', [], undefined, undefined, true);

        expect(mocked.spawnSync).toHaveBeenCalledWith('git', ['branch', '-D', 'xt/x'], expect.anything());
    });

    it('leaves a branch it did not create alone', async () => {
        mocked.spawnSync.mockReset();
        mocked.spawnSync.mockReturnValue({ status: 0, stdout: '', stderr: '' });
        const { cleanupCreatedLaunch } = await import('../utils/codex-worktree-session.js');

        cleanupCreatedLaunch('/repo', '/repo/.xtrm/worktrees/x', 'xt/x', 'codex-x', [], undefined, undefined, false);

        expect(mocked.spawnSync).not.toHaveBeenCalledWith('git', ['branch', '-D', 'xt/x'], expect.anything());
        // The tree and the session still go back: only the branch is spared.
        expect(mocked.spawnSync).toHaveBeenCalledWith('git', ['worktree', 'remove', '--force', '/repo/.xtrm/worktrees/x'], expect.anything());
    });
});
