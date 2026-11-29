/**
 * Child fixture for the interrupt test in worktree-release.test.ts.
 *
 * The parent starts this file with XT_RELEASE_SIGNAL_CHILD=1 and the paths of a prepared
 * tree. The helper installs its SIGINT/SIGTERM handlers, stashes xt's state, then the removal
 * seam writes this process's pid to the marker file and blocks long enough for the parent to
 * send the signal. The removal then fails, as an interrupted removal does: the helper must put
 * the tree and its xt state back and drop the release lock, and the re-raised signal must end
 * this process instead of letting it report success.
 *
 * Skipped in the ordinary suite: without the env var there is nothing to signal.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { removePreparedTree } from '../core/worktree-release-pane.js';

const enabled = process.env.XT_RELEASE_SIGNAL_CHILD === '1';

describe.skipIf(!enabled)('a release interrupted by a signal', () => {
    it('restores the tree and re-raises', () => {
        const repoRoot = process.env.XT_SIGNAL_REPO as string;
        const worktree = process.env.XT_SIGNAL_TREE as string;
        const marker = process.env.XT_SIGNAL_MARKER as string;
        expect(fs.existsSync(worktree)).toBe(true);

        const result = removePreparedTree({
            worktree,
            repoRoot,
            paneId: '',
            branch: 'xt/test',
            head: '0123456789ab',
            xtState: ['.xtrm/session-meta.json'],
            retryHint: 'xt worktree release --worktree <path> --confirmed-by <actor>',
            handleSignals: true,
            runRemove: () => {
                // The parent needs this pid before the removal can finish.
                fs.writeFileSync(marker, String(process.pid));
                // Hold the seam open: the signal arrives during this call.
                spawnSync('sleep', ['3'], { stdio: 'ignore' });
                return { status: 1, stderr: 'interrupted' };
            },
        });

        // Reached only when the process survived the re-raise (a host handler kept it alive):
        // the helper must still have put the tree back on its failure path, and it must not
        // claim a removal. The parent reads this outcome when there is one.
        fs.writeFileSync(process.env.XT_SIGNAL_RESULT as string, `removed=${result.removed}`);
        expect(result.removed).toBe(false);
        expect(fs.existsSync(path.join(worktree, '.xtrm', 'session-meta.json'))).toBe(true);
    }, 60_000);
});
