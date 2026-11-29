/**
 * Child process for the interrupt test in worktree-release.test.ts (CORE-2842).
 *
 * Run with tsx, not by vitest: the point is a plain Node process that installs the helper's
 * SIGINT/SIGTERM handlers itself, so the signal is not mediated by a test runner that installs
 * its own. The removal seam writes this pid and then blocks long enough for the parent to send
 * the signal; the signal is dispatched once the synchronous removal returns and this script
 * yields. The helper must put the tree and its xt state back, drop the release lock, and the
 * re-raised signal must end this process — the `.alive` marker is written only if it does not.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { removePreparedTree } from '../../core/worktree-release-pane.js';

const repoRoot = process.env.XT_SIGNAL_REPO as string;
const worktree = process.env.XT_SIGNAL_TREE as string;
const marker = process.env.XT_SIGNAL_MARKER as string;
const resultPath = process.env.XT_SIGNAL_RESULT as string;

if (!repoRoot || !worktree || !marker || !resultPath) {
    throw new Error('release-signal-child: XT_SIGNAL_REPO, XT_SIGNAL_TREE, XT_SIGNAL_MARKER and XT_SIGNAL_RESULT are required');
}
if (!fs.existsSync(worktree)) throw new Error(`release-signal-child: no tree at ${worktree}`);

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
        fs.writeFileSync(marker, String(process.pid));
        // Hold the seam open: the parent's signal arrives during this call.
        spawnSync('sleep', ['3'], { stdio: 'ignore' });
        return { status: 1, stderr: 'interrupted' };
    },
});

fs.writeFileSync(resultPath, `removed=${result.removed}`);
if (result.removed) throw new Error('release-signal-child: an interrupted removal must not report success');
if (!fs.existsSync(path.join(worktree, '.xtrm', 'session-meta.json'))) {
    throw new Error('release-signal-child: the xt state did not come back');
}

// A signal that arrived while the synchronous removal blocked is dispatched at the next
// event-loop turn: yield so the handler runs, restores, and re-raises.
await new Promise(resolve => setTimeout(resolve, 2000));
fs.writeFileSync(`${resultPath}.alive`, 'the interrupt did not end this process');
