import { describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

describe('codex launch cleanup liveness (CORE-2820)', () => {
    async function waitUntil(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            if (predicate()) return;
            await new Promise(resolve => setTimeout(resolve, 25));
        }
        throw new Error('condition not reached before timeout');
    }

    async function waitForChildExit(child: ChildProcess): Promise<void> {
        if (child.exitCode !== null || child.signalCode !== null) return;
        await new Promise<void>(resolve => {
            child.once('exit', () => resolve());
            child.kill('SIGKILL');
        });
    }

    function procCwd(pid: number): string | null {
        try {
            return realpathSync(`/proc/${pid}/cwd`);
        } catch {
            return null;
        }
    }

    it('refuses a live worktree, names the holder, and keeps the branch', async () => {
        mocked.spawnSync.mockReset();
        mocked.spawnSync.mockReturnValue({ status: 0, stdout: '', stderr: '' });
        const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'xtrm-codex-cleanup-live-')));
        const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: sandbox, stdio: 'ignore' });
        const stderr: string[] = [];
        const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
            stderr.push(String(chunk));
            return true;
        });
        try {
            await waitUntil(() => procCwd(holder.pid as number) === sandbox);
            const { cleanupCreatedLaunch } = await import('../utils/codex-worktree-session.js');

            cleanupCreatedLaunch('/repo', sandbox, 'xt/x', 'codex-x', [], undefined, undefined, true);

            expect(mocked.spawnSync).not.toHaveBeenCalledWith('git', ['worktree', 'remove', '--force', sandbox], expect.anything());
            expect(mocked.spawnSync).not.toHaveBeenCalledWith('git', ['branch', '-D', 'xt/x'], expect.anything());
            expect(stderr.join('')).toContain('is in use');
            expect(stderr.join('')).toContain(`pid ${holder.pid}`);
        } finally {
            spy.mockRestore();
            await waitForChildExit(holder);
            rmSync(sandbox, { recursive: true, force: true });
        }
    });

    it('removes an idle worktree', async () => {
        mocked.spawnSync.mockReset();
        mocked.spawnSync.mockReturnValue({ status: 0, stdout: '', stderr: '' });
        const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'xtrm-codex-cleanup-idle-')));
        const { cleanupCreatedLaunch } = await import('../utils/codex-worktree-session.js');
        try {
            cleanupCreatedLaunch('/repo', sandbox, 'xt/x', 'codex-x', [], undefined, undefined, true);

            expect(mocked.spawnSync).toHaveBeenCalledWith('git', ['worktree', 'remove', '--force', sandbox], expect.anything());
            expect(mocked.spawnSync).toHaveBeenCalledWith('git', ['branch', '-D', 'xt/x'], expect.anything());
        } finally {
            rmSync(sandbox, { recursive: true, force: true });
        }
    });
});
