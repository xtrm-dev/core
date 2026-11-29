import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { createWorktreeCommand } from '../commands/worktree.js';
import { releaseLogPath } from '../core/worktree-release.js';
import { releaseWorktree } from '../core/worktree-release-pane.js';

const created: string[] = [];
const originalPath = process.env.PATH;
const originalStateHome = process.env.XDG_STATE_HOME;
const originalCwd = process.cwd();

function git(args: string[], cwd: string): string {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
    return (result.stdout ?? '').trim();
}

function write(file: string, contents: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents, 'utf8');
}

function makeRepoWithReleasedBranch(): { repoRoot: string; worktree: string; branch: string; head: string } {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xt-branch-gc-release-'));
    created.push(repoRoot);

    git(['init', '--quiet', '--initial-branch=main'], repoRoot);
    git(['config', 'user.email', 'test@example.invalid'], repoRoot);
    git(['config', 'user.name', 'test'], repoRoot);
    write(path.join(repoRoot, 'README.md'), '# t\n');
    git(['add', '-A'], repoRoot);
    git(['commit', '--quiet', '-m', 'initial'], repoRoot);

    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'xt-branch-gc-release-origin-'));
    created.push(bare);
    git(['init', '--quiet', '--bare', '--initial-branch=main'], bare);
    git(['remote', 'add', 'origin', bare], repoRoot);
    git(['push', '--quiet', '-u', 'origin', 'main'], repoRoot);

    const worktree = path.join(repoRoot, '.xtrm', 'worktrees', 'xt-released');
    fs.mkdirSync(path.dirname(worktree), { recursive: true });
    git(['worktree', 'add', '--quiet', '-b', 'xt/released', worktree, 'HEAD'], repoRoot);
    write(path.join(worktree, 'released.ts'), 'export const released = true;\n');
    git(['add', '-A'], worktree);
    git(['commit', '--quiet', '-m', 'unmerged release work'], worktree);
    git(['push', '--quiet', '-u', 'origin', 'xt/released'], worktree);

    return { repoRoot, worktree, branch: 'xt/released', head: git(['rev-parse', 'HEAD'], worktree) };
}

function installFakeGh(): string {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xt-branch-gc-gh-'));
    created.push(binDir);
    const gh = path.join(binDir, 'gh');
    write(gh, `#!/bin/sh
head=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--head" ]; then head="$2"; shift; fi
  shift
done
case "$head" in
  xt/released) printf '%s' '[{"state":"CLOSED","url":"https://example.test/pr/1","number":1,"mergeStateStatus":"UNKNOWN"}]' ;;
  xt/released-merged) printf '%s' '[{"state":"MERGED","url":"https://example.test/pr/3","number":3,"mergeStateStatus":"CLEAN"}]' ;;
  xt/merged) printf '%s' '[{"state":"MERGED","url":"https://example.test/pr/2","number":2,"mergeStateStatus":"CLEAN"}]' ;;
  *) printf '%s' '[]' ;;
esac
`);
    fs.chmodSync(gh, 0o755);
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ''}`;
    return binDir;
}

async function runBranchGc(args: string[]): Promise<string> {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => {
        lines.push(values.map(String).join(' '));
    });
    try {
        const command = createWorktreeCommand();
        await command.parseAsync(['node', 'xt-worktree-test', 'branch-gc', ...args]);
    } finally {
        spy.mockRestore();
    }
    return lines.join('\n');
}

describe('xt worktree branch-gc and released branches (CORE-2821)', () => {
    afterEach(() => {
        process.chdir(originalCwd);
        if (originalPath === undefined) delete process.env.PATH;
        else process.env.PATH = originalPath;
        if (originalStateHome === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = originalStateHome;
    });

    afterAll(() => {
        for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
    });

    it('keeps a released branch whose CLOSED PR left unmerged commits, and still deletes a merged branch', async () => {
        const state = fs.mkdtempSync(path.join(os.tmpdir(), 'xt-branch-gc-state-'));
        created.push(state);
        process.env.XDG_STATE_HOME = state;
        installFakeGh();

        const { repoRoot, worktree, branch, head } = makeRepoWithReleasedBranch();
        const released = await releaseWorktree({ worktree, confirmedBy: 'app:threads', panePointers: false });
        expect(released.action).toBe('released');
        expect(fs.existsSync(worktree)).toBe(false);
        expect(fs.readFileSync(releaseLogPath(), 'utf8')).toContain(`\t${branch}\t${head.slice(0, 12)}\t`);

        const mergedBranch = 'xt/released-merged';
        const mergedWorktree = path.join(repoRoot, '.xtrm', 'worktrees', 'xt-released-merged');
        git(['worktree', 'add', '--quiet', '-b', mergedBranch, mergedWorktree, 'HEAD'], repoRoot);
        write(path.join(mergedWorktree, 'merged.ts'), 'export const merged = true;\n');
        git(['add', '-A'], mergedWorktree);
        git(['commit', '--quiet', '-m', 'merged release work'], mergedWorktree);
        git(['push', '--quiet', '-u', 'origin', mergedBranch], mergedWorktree);
        const mergedRelease = await releaseWorktree({ worktree: mergedWorktree, confirmedBy: 'app:threads', panePointers: false });
        expect(mergedRelease.action).toBe('released');

        process.chdir(repoRoot);

        const output = await runBranchGc(['--apply', '--yes', '--json']);
        const report = JSON.parse(output);

        expect(report.findings.find((finding: { branch: string }) => finding.branch === branch)).toMatchObject({
            action: 'skip',
            outcome: 'skipped',
            pr_state: 'CLOSED',
            release_log_head: head.slice(0, 12),
            recovery_command: `git -C ${repoRoot} branch ${branch} ${head.slice(0, 12)}`,
        });
        expect(report.findings.find((finding: { branch: string }) => finding.branch === branch).reason)
            .toContain('worktree-release.log');
        expect(report.findings.find((finding: { branch: string }) => finding.branch === mergedBranch)).toMatchObject({
            action: 'delete',
            outcome: 'deleted',
        });
        expect(git(['branch', '--list', branch], repoRoot)).toBe(branch);
        expect(git(['branch', '--list', mergedBranch], repoRoot)).toBe('');
    });
});
