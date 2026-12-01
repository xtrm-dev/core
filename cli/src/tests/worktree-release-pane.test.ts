/**
 * The destructive sequence, against a real tmux server on a private socket.
 *
 * This test exists because the review of PR #995 found the removal path untested: the
 * predicate was covered, the part that respawns a pane and deletes a directory was not.
 * It runs only where tmux is installed; on a host without tmux it reports a skip, never
 * a pass.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { releaseLogPath } from '../core/worktree-release.js';
import { escapePromptText, readPaneInfo, releasePane } from '../core/worktree-release-pane.js';

function hasTmux(): boolean {
    return spawnSync('tmux', ['-V'], { encoding: 'utf8', stdio: 'pipe' }).status === 0;
}

const created: string[] = [];

function tmuxBin(socket: string, args: string[]): string {
    const r = spawnSync('tmux', ['-L', socket, ...args], { encoding: 'utf8', stdio: 'pipe' });
    if (r.status !== 0) throw new Error(`tmux ${args.join(' ')} failed: ${r.stderr}`);
    return (r.stdout ?? '').trim();
}

function git(args: string[], cwd: string): string {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return (r.stdout ?? '').trim();
}

function ledgerLines(): string[] {
    const file = releaseLogPath();
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : [];
}

function makeRepoWithWorktree(): { repoRoot: string; worktree: string } {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xt-release-pane-'));
    created.push(repoRoot);
    git(['init', '--quiet', '--initial-branch=main'], repoRoot);
    git(['config', 'user.email', 'test@example.invalid'], repoRoot);
    git(['config', 'user.name', 'test'], repoRoot);
    fs.writeFileSync(path.join(repoRoot, 'README.md'), '# t\n', 'utf8');
    git(['add', '-A'], repoRoot);
    git(['commit', '--quiet', '-m', 'initial'], repoRoot);

    const worktree = path.join(repoRoot, '.xtrm', 'worktrees', 'xt-pane');
    fs.mkdirSync(path.dirname(worktree), { recursive: true });
    git(['worktree', 'add', '--quiet', '-b', 'xt/pane', worktree, 'HEAD'], repoRoot);

    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'xt-release-pane-origin-'));
    created.push(bare);
    git(['init', '--quiet', '--bare', '--initial-branch=main'], bare);
    git(['remote', 'add', 'origin', bare], repoRoot);
    git(['push', '--quiet', '-u', 'origin', 'main'], repoRoot);
    git(['push', '--quiet', '-u', 'origin', 'xt/pane'], worktree);
    return { repoRoot, worktree };
}

const originalTmux = process.env.TMUX;
const originalHome = process.env.HOME;

// The release log and the launcher links live under HOME (and XDG_STATE_HOME when set).
// Point both at a throwaway directory so the suite never writes into the operator's
// state, and the temp-dir leak guard sees nothing outside its own scope.
const originalStateHome = process.env.XDG_STATE_HOME;
beforeAll(() => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'xt-release-pane-home-'));
    created.push(home);
    process.env.HOME = home;
    process.env.XDG_STATE_HOME = path.join(home, '.local', 'state');
});

afterAll(() => {
    if (originalTmux === undefined) delete process.env.TMUX;
    else process.env.TMUX = originalTmux;
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalStateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = originalStateHome;
    for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * A pane whose foreground command is `node` — the guard accepts it — that echoes what it
 * receives and does nothing else. A shebang script would report `sh`, not `node`.
 */
function fakeAgentArgv(): string[] {
    return [
        process.execPath,
        '-e',
        'process.stdin.on("data", d => process.stdout.write("read:" + String(d))); setInterval(() => {}, 1000);',
    ];
}

/**
 * The real-prompt case drives the BUILT CLI, so it needs dist, tmux and `script` (for the
 * pty). skipIf keeps it visible as a skip instead of a pass when one is missing.
 */
const canDriveRealCli = hasTmux()
    && spawnSync('script', ['--version'], { stdio: 'pipe' }).status === 0
    && fs.existsSync(path.resolve(process.cwd(), 'dist/index.cjs'));

describe.skipIf(!hasTmux())('releasePane — confirmed removal', () => {
    it('removes a clean tree, moves the pane to the main checkout and keeps the branch', async () => {
        const { repoRoot, worktree } = makeRepoWithWorktree();
        const socket = `xt-release-test-${process.pid}`;

        tmuxBin(socket, ['new-session', '-d', '-s', 't', '-c', worktree, `env XTMUX_AGENT_WORKTREE='${worktree}' sleep 300`]);
        const paneId = tmuxBin(socket, ['list-panes', '-F', '#{pane_id}']);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_worktree', worktree]);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_branch', 'xt/pane']);
        process.env.TMUX = tmuxBin(socket, ['display-message', '-p', '#{socket_path},#{pid},0']);

        try {
            const head = git(['rev-parse', 'HEAD'], worktree);
            const prompts: string[] = [];
            const outcome = await releasePane({
                paneId,
                client: '/dev/pts/0',
                dryRun: false,
                confirm: input => { prompts.push(input.prompt); return 'confirmed'; },
            });
            expect(prompts).toHaveLength(1);
            expect(prompts[0]).toContain('release xt/pane');
            expect(outcome.action).toBe('released');

            expect(fs.existsSync(worktree)).toBe(false);
            expect(git(['worktree', 'list', '--porcelain'], repoRoot)).not.toContain(worktree);
            expect(tmuxBin(socket, ['display-message', '-p', '-t', paneId, '#{pane_current_path}']))
                .toBe(fs.realpathSync(repoRoot));
            // The option must be gone, not merely empty: -q keeps a missing option from throwing.
            const option = spawnSync('tmux', ['-L', socket, 'show-options', '-p', '-q', '-t', paneId, '-v', '@agent_worktree'], { encoding: 'utf8' });
            expect((option.stdout ?? '').trim()).toBe('');
            expect(git(['rev-parse', '--verify', 'xt/pane'], repoRoot)).toBe(head);
        } finally {
            spawnSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'pipe' });
        }
    }, 120_000);

    it('reads a branch, a worktree and a path that hold the field separator (CORE-2811)', () => {
        // '|' is legal in a branch name and a path, and the release decides on both. The
        // shipped format quotes every field, so the values survive instead of shifting the
        // record: this is the reader, on a real server, with a separator inside the data.
        const socket = `xt-release-sep-${process.pid}`;
        const repoRoot = path.join(os.tmpdir(), `xt|sep-${process.pid}`);
        const worktree = path.join(repoRoot, '.xtrm', 'worktrees', 'w|1');
        fs.mkdirSync(worktree, { recursive: true });
        created.push(repoRoot);
        tmuxBin(socket, ['new-session', '-d', '-s', "s|1", '-c', worktree, 'sleep 300']);
        const paneId = tmuxBin(socket, ['list-panes', '-t', "=s|1", '-F', '#{pane_id}']);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_worktree', worktree]);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_branch', 'xt/a|b']);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_bead', 'CORE-1']);
        // readPaneInfo resolves the server from $TMUX, which names this private socket.
        const previousTmux = process.env.TMUX;
        process.env.TMUX = tmuxBin(socket, ['display-message', '-p', '#{socket_path},#{pid},0']);
        try {
            const info = readPaneInfo(paneId);
            expect(info.error).toBeUndefined();
            expect(info.pane).toMatchObject({
                branch: 'xt/a|b',
                worktree,
                bead: 'CORE-1',
                currentPath: fs.realpathSync(worktree),
            });
        } finally {
            if (previousTmux === undefined) delete process.env.TMUX;
            else process.env.TMUX = previousTmux;
            spawnSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'pipe' });
        }
    }, 60_000);

    it.skipIf(!canDriveRealCli)('releases through the real CLI and a real prompt', async () => {
        // The in-process path cannot be tested here: confirmRelease uses spawnSync and
        // blocks the event loop, so nothing in this process could type the answer. Driving
        // the built CLI from a child process exercises the whole chain — argv, prompt,
        // answer, removal — which is the chain round 3 broke.
        const cliEntry = path.resolve(process.cwd(), 'dist/index.cjs');

        const { repoRoot, worktree } = makeRepoWithWorktree();
        const socket = `xt-release-test-cli-${process.pid}`;

        tmuxBin(socket, ['new-session', '-d', '-s', 't', '-c', worktree, `env XTMUX_AGENT_WORKTREE='${worktree}' sleep 300`]);
        const paneId = tmuxBin(socket, ['list-panes', '-F', '#{pane_id}']);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_worktree', worktree]);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_branch', 'xt/pane']);
        process.env.TMUX = tmuxBin(socket, ['display-message', '-p', '#{socket_path},#{pid},0']);

        // `script` allocates the pty the prompt needs; TERM is required because the CI
        // runner has none and tmux attach then fails with "terminal does not support clear".
        const client = spawn('script', ['-qfc', `tmux -L ${socket} attach -t t`, '/dev/null'], {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, TERM: process.env.TERM ?? 'xterm-256color' },
        });
        try {
            let clientName = '';
            for (let attempt = 0; attempt < 40 && !clientName; attempt += 1) {
                await new Promise(resolve => setTimeout(resolve, 100));
                const listed = spawnSync('tmux', ['-L', socket, 'list-clients', '-F', '#{client_name}'], { encoding: 'utf8' });
                clientName = (listed.stdout ?? '').trim().split('\n')[0] ?? '';
            }
            expect(clientName).not.toBe('');

            const child = spawn(process.execPath, [cliEntry, 'worktree', 'release', '--pane', paneId, '--client', clientName], {
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            let settled = false;
            child.on('exit', () => { settled = true; });
            const deadline = Date.now() + 25_000;
            while (!settled && Date.now() < deadline) {
                client.stdin?.write('y\n');
                await new Promise(resolve => setTimeout(resolve, 400));
            }
            expect(settled).toBe(true);
            expect(child.exitCode).toBe(0);
            expect(fs.existsSync(worktree)).toBe(false);
        } finally {
            client.kill();
            spawnSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'pipe' });
        }
    }, 120_000);

    it('does not remove the tree when the operator declines', async () => {
        const { repoRoot, worktree } = makeRepoWithWorktree();
        const socket = `xt-release-test-decline-${process.pid}`;

        tmuxBin(socket, ['new-session', '-d', '-s', 't', '-c', worktree, `env XTMUX_AGENT_WORKTREE='${worktree}' sleep 300`]);
        const paneId = tmuxBin(socket, ['list-panes', '-F', '#{pane_id}']);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_worktree', worktree]);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_branch', 'xt/pane']);
        process.env.TMUX = tmuxBin(socket, ['display-message', '-p', '#{socket_path},#{pid},0']);

        try {
            const outcome = await releasePane({
                paneId, client: '/dev/pts/0', dryRun: false, confirm: () => 'declined',
            });
            expect(outcome.action).toBe('refused');
            expect(outcome.detail).toContain('not confirmed');
            expect(fs.existsSync(worktree)).toBe(true);
            expect(git(['worktree', 'list', '--porcelain'], repoRoot)).toContain(worktree);
            expect(tmuxBin(socket, ['display-message', '-p', '-t', paneId, '#{@agent_worktree}'])).toBe(worktree);
        } finally {
            spawnSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'pipe' });
        }
    }, 120_000);

    it('re-checks the tree after the prompt and refuses when it changed', async () => {
        const { repoRoot, worktree } = makeRepoWithWorktree();
        const socket = `xt-release-test-toctou-${process.pid}`;

        tmuxBin(socket, ['new-session', '-d', '-s', 't', '-c', worktree, `env XTMUX_AGENT_WORKTREE='${worktree}' sleep 300`]);
        const paneId = tmuxBin(socket, ['list-panes', '-F', '#{pane_id}']);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_worktree', worktree]);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_branch', 'xt/pane']);
        process.env.TMUX = tmuxBin(socket, ['display-message', '-p', '#{socket_path},#{pid},0']);

        try {
            // An ignored, non-regenerable file appearing while the prompt is up is work
            // the removal must not destroy: the second check has to catch it.
            const outcome = await releasePane({
                paneId,
                client: '/dev/pts/0',
                dryRun: false,
                confirm: () => {
                    fs.writeFileSync(path.join(worktree, '.env'), 'SECRET=1\n', 'utf8');
                    return 'confirmed';
                },
            });
            expect(outcome.action).toBe('refused');
            expect(outcome.detail).toContain('state changed');
            expect(fs.existsSync(path.join(worktree, '.env'))).toBe(true);
            expect(git(['worktree', 'list', '--porcelain'], repoRoot)).toContain(worktree);
        } finally {
            spawnSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'pipe' });
        }
    }, 120_000);

    it('refuses when the pane label disagrees with the agent identity', async () => {
        const { repoRoot, worktree } = makeRepoWithWorktree();
        const other = makeRepoWithWorktree();
        const socket = `xt-release-test-mismatch-${process.pid}`;

        // The agent runs in `other` while the pane label claims `worktree`: two different
        // trees, the shape a stale label produces. Neither may be removed on a guess.
        tmuxBin(socket, ['new-session', '-d', '-s', 't', '-c', other.worktree, `env XTMUX_AGENT_WORKTREE='${other.worktree}' sleep 300`]);
        const paneId = tmuxBin(socket, ['list-panes', '-F', '#{pane_id}']);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_worktree', worktree]);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_branch', 'xt/pane']);
        process.env.TMUX = tmuxBin(socket, ['display-message', '-p', '#{socket_path},#{pid},0']);

        try {
            const outcome = await releasePane({ paneId, client: '/dev/pts/0', dryRun: false });
            expect(outcome.action).toBe('refused');
            expect(outcome.detail).toContain('identity-mismatch');
            expect(fs.existsSync(worktree)).toBe(true);
            expect(fs.existsSync(other.worktree)).toBe(true);
            expect(git(['worktree', 'list', '--porcelain'], repoRoot)).toContain(worktree);
        } finally {
            spawnSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'pipe' });
        }
    }, 60_000);

    it('releases a pane that carries only the option label', async () => {
        // The environment seeds an EMPTY option and nothing more: a pane started before
        // this code exported identity still releases from its label alone.
        const { repoRoot, worktree } = makeRepoWithWorktree();
        const socket = `xt-release-test-optiononly-${process.pid}`;

        tmuxBin(socket, ['new-session', '-d', '-s', 't', '-c', worktree, 'sleep 300']);
        const paneId = tmuxBin(socket, ['list-panes', '-F', '#{pane_id}']);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_worktree', worktree]);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_branch', 'xt/pane']);
        process.env.TMUX = tmuxBin(socket, ['display-message', '-p', '#{socket_path},#{pid},0']);

        try {
            const outcome = await releasePane({
                paneId,
                client: '/dev/pts/0',
                dryRun: false,
                confirm: () => 'confirmed',
            });
            expect(outcome.action).toBe('released');
            expect(fs.existsSync(worktree)).toBe(false);
            expect(git(['worktree', 'list', '--porcelain'], repoRoot)).not.toContain(worktree);
        } finally {
            spawnSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'pipe' });
        }
    }, 60_000);

    it('refuses a pane whose process carries no identity, and names the migration path', async () => {
        const { repoRoot, worktree } = makeRepoWithWorktree();
        const socket = `xt-release-test-noid-${process.pid}`;

        // Deliberately no XTMUX_AGENT_*: the tmux server's own environment carries a
        // stale value from whatever started it, which the reader must not trust.
        tmuxBin(socket, ['new-session', '-d', '-s', 't', '-c', worktree, 'sleep 300']);
        const paneId = tmuxBin(socket, ['list-panes', '-F', '#{pane_id}']);
        process.env.TMUX = tmuxBin(socket, ['display-message', '-p', '#{socket_path},#{pid},0']);

        try {
            // CORE-2816: no label and no exported identity is exactly the state that
            // used to authorise a removal guessed from the pane's directory.
            const outcome = await releasePane({ paneId, client: '/dev/pts/0', dryRun: false });
            expect(outcome.action).toBe('refused');
            expect(outcome.detail).toContain('xt attach');
            expect(fs.existsSync(worktree)).toBe(true);
            expect(git(['worktree', 'list', '--porcelain'], repoRoot)).toContain(worktree);
        } finally {
            spawnSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'pipe' });
        }
    }, 60_000);

    it('refuses when HEAD moved while the prompt was open', async () => {
        const { repoRoot, worktree } = makeRepoWithWorktree();
        const socket = `xt-release-test-head-${process.pid}`;

        tmuxBin(socket, ['new-session', '-d', '-s', 't', '-c', worktree, `env XTMUX_AGENT_WORKTREE='${worktree}' sleep 300`]);
        const paneId = tmuxBin(socket, ['list-panes', '-F', '#{pane_id}']);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_worktree', worktree]);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_branch', 'xt/pane']);
        process.env.TMUX = tmuxBin(socket, ['display-message', '-p', '#{socket_path},#{pid},0']);

        try {
            // A commit made while the prompt is up is work the prompt never named: the
            // pinned HEAD is what refuses it, not the dirty check.
            const outcome = await releasePane({
                paneId,
                client: '/dev/pts/0',
                dryRun: false,
                confirm: () => {
                    fs.writeFileSync(path.join(worktree, 'late.ts'), 'export const late = 1;\n', 'utf8');
                    git(['add', 'late.ts'], worktree);
                    git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'late'], worktree);
                    return 'confirmed';
                },
            });
            expect(outcome.action).toBe('refused');
            expect(outcome.detail).toContain('expected-head');
            expect(fs.existsSync(worktree)).toBe(true);
        } finally {
            spawnSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'pipe' });
        }
    }, 120_000);

    it('refuses a dirty tree and leaves a non-agent pane untouched', async () => {
        const { repoRoot, worktree } = makeRepoWithWorktree();
        const socket = `xt-release-test-dirty-${process.pid}`;

        // `sleep` is not an agent: this case proves a pane whose foreground is a shell or
        // an ordinary process is never typed into.
        tmuxBin(socket, ['new-session', '-d', '-s', 't', '-c', worktree, `env XTMUX_AGENT_WORKTREE='${worktree}' sleep 300`]);
        const paneId = tmuxBin(socket, ['list-panes', '-F', '#{pane_id}']);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_worktree', worktree]);
        process.env.TMUX = tmuxBin(socket, ['display-message', '-p', '#{socket_path},#{pid},0']);

        try {
            fs.writeFileSync(path.join(worktree, 'work.ts'), 'export const x = 1;\n', 'utf8');

            const outcome = await releasePane({ paneId, client: '/dev/pts/0', dryRun: false });
            expect(outcome.action).toBe('refused');
            expect(outcome.detail).toContain('not an agent');
            expect(fs.existsSync(worktree)).toBe(true);
            expect(fs.existsSync(path.join(worktree, 'work.ts'))).toBe(true);
        } finally {
            spawnSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'pipe' });
        }
    }, 120_000);

    it('releases on --confirmed-by without a tmux client, and records the actor', async () => {
        // XTRM-1078: the threads app confirms in its own UI, so the process that releases
        // has no $TMUX and no client to prompt. The socket is named explicitly and must
        // answer; the removal itself is the same sequence as the interactive path.
        const { repoRoot, worktree } = makeRepoWithWorktree();
        const socket = `xt-release-test-confirmed-${process.pid}`;

        tmuxBin(socket, ['new-session', '-d', '-s', 't', '-c', worktree, `env XTMUX_AGENT_WORKTREE='${worktree}' sleep 300`]);
        const paneId = tmuxBin(socket, ['list-panes', '-F', '#{pane_id}']);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_worktree', worktree]);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_branch', 'xt/pane']);
        const previousTmux = process.env.TMUX;
        const previousSocket = process.env.XTRM_SESSION_SOCKET;
        delete process.env.TMUX;
        process.env.XTRM_SESSION_SOCKET = tmuxBin(socket, ['display-message', '-p', '#{socket_path}']);

        try {
            const head = git(['rev-parse', 'HEAD'], worktree);
            const outcome = await releasePane({ paneId, confirmedBy: 'app:threads', dryRun: false });
            expect(outcome.action).toBe('released');
            expect(outcome.detail).toContain('confirmed by app:threads');

            expect(fs.existsSync(worktree)).toBe(false);
            expect(git(['worktree', 'list', '--porcelain'], repoRoot)).not.toContain(worktree);
            // The pane was moved out of the tree before it was removed; the app cancels it.
            expect(tmuxBin(socket, ['display-message', '-p', '-t', paneId, '#{pane_current_path}']))
                .toBe(fs.realpathSync(repoRoot));
            expect(git(['rev-parse', '--verify', 'xt/pane'], repoRoot)).toBe(head);

            // The ledger is the audit trail: the actor is its own column, appended last.
            const rows = fs.readFileSync(releaseLogPath(), 'utf8').trim().split('\n');
            // Columns: timestamp+action, pane, client, worktree, branch, head, detail, actor.
            const released = rows.map(row => row.split('\t'))
                .find(fields => fields[0].endsWith(' released') && fields[3] === worktree);
            expect(released).toBeDefined();
            expect(released?.[7]).toBe('app:threads');
            expect(released?.[1]).toBe(paneId);
            expect(released?.[2]).toBe('');
        } finally {
            if (previousTmux === undefined) delete process.env.TMUX;
            else process.env.TMUX = previousTmux;
            if (previousSocket === undefined) delete process.env.XTRM_SESSION_SOCKET;
            else process.env.XTRM_SESSION_SOCKET = previousSocket;
            spawnSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'pipe' });
        }
    }, 120_000);

    it('refuses a dirty tree on --confirmed-by and types nothing into the pane', async () => {
        // The caller is a UI, not the agent's operator: a work order typed on its behalf
        // would come from the wrong source, so the blockers go back to the caller.
        const { repoRoot, worktree } = makeRepoWithWorktree();
        const socket = `xt-release-test-confirmed-dirty-${process.pid}`;

        tmuxBin(socket, ['new-session', '-d', '-s', 't', '-c', worktree, 'env', `XTMUX_AGENT_WORKTREE=${worktree}`, ...fakeAgentArgv()]);
        const paneId = tmuxBin(socket, ['list-panes', '-F', '#{pane_id}']);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_worktree', worktree]);
        const previousTmux = process.env.TMUX;
        const previousSocket = process.env.XTRM_SESSION_SOCKET;
        delete process.env.TMUX;
        process.env.XTRM_SESSION_SOCKET = tmuxBin(socket, ['display-message', '-p', '#{socket_path}']);

        try {
            fs.writeFileSync(path.join(worktree, 'work.ts'), 'export const x = 1;\n', 'utf8');
            const outcome = await releasePane({ paneId, confirmedBy: 'app:threads', dryRun: false });
            expect(outcome.action).toBe('refused');
            expect(outcome.detail).toContain('dirty');
            expect(outcome.blockers.map(blocker => blocker.kind)).toContain('dirty');
            expect(fs.existsSync(path.join(worktree, 'work.ts'))).toBe(true);

            // An agent pane WOULD have been nudged on the interactive path (the next test
            // proves it). Nothing may arrive here. Poll like the positive case instead of
            // waiting a fixed interval: a wrong nudge on a slow runner must be caught, not
            // outrun (CORE-2839).
            let screen = '';
            for (let i = 0; i < 30 && !screen.includes('read:XTRM'); i += 1) {
                spawnSync('sleep', ['0.1']);
                screen = tmuxBin(socket, ['capture-pane', '-p', '-t', paneId]);
            }
            expect(screen).not.toContain('read:XTRM');
        } finally {
            if (previousTmux === undefined) delete process.env.TMUX;
            else process.env.TMUX = previousTmux;
            if (previousSocket === undefined) delete process.env.XTRM_SESSION_SOCKET;
            else process.env.XTRM_SESSION_SOCKET = previousSocket;
            spawnSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'pipe' });
        }
    }, 120_000);

    it('types the nudge into an agent pane and names the dirty file', async () => {
        const { repoRoot, worktree } = makeRepoWithWorktree();
        const socket = `xt-release-test-nudge-${process.pid}`;

        tmuxBin(socket, ['new-session', '-d', '-s', 't', '-c', worktree, 'env', `XTMUX_AGENT_WORKTREE=${worktree}`, ...fakeAgentArgv()]);
        const paneId = tmuxBin(socket, ['list-panes', '-F', '#{pane_id}']);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_worktree', worktree]);
        process.env.TMUX = tmuxBin(socket, ['display-message', '-p', '#{socket_path},#{pid},0']);

        try {
            fs.writeFileSync(path.join(worktree, 'work.ts'), 'export const x = 1;\n', 'utf8');
            const outcome = await releasePane({ paneId, dryRun: false });
            expect(outcome.action).toBe('nudged');
            expect(fs.existsSync(worktree)).toBe(true);

            // The text must actually arrive in the pane, which the previous version of this
            // suite never checked: it asserted a refusal and called it a nudge.
            // A long nudge line wraps at the pane width, so assert on the parts that cannot
            // be split: the header, the named path, and the pane's own echo of the paste.
            let screen = '';
            for (let i = 0; i < 30 && !screen.includes('read:XTRM'); i += 1) {
                spawnSync('sleep', ['0.1']);
                screen = tmuxBin(socket, ['capture-pane', '-p', '-t', paneId]);
            }
            expect(screen).toContain('read:XTRM');
            expect(screen).toContain('work.ts');
            expect(screen).toContain('Commit and push');
        } finally {
            spawnSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'pipe' });
        }
    }, 120_000);

    it('refuses the same dirty tree with the same blockers on --client and --confirmed-by', async () => {
        // CORE-2839: the two paths must not drift. One fixture, one pane whose foreground
        // command is not an agent, so the interactive path cannot nudge either — both calls
        // reach the same predicate, and only the nudge attempt may differ.
        const { repoRoot, worktree } = makeRepoWithWorktree();
        const socket = `xt-release-test-equivalence-${process.pid}`;

        tmuxBin(socket, ['new-session', '-d', '-s', 't', '-c', worktree, `env XTMUX_AGENT_WORKTREE='${worktree}' sleep 300`]);
        const paneId = tmuxBin(socket, ['list-panes', '-F', '#{pane_id}']);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_worktree', worktree]);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_branch', 'xt/pane']);
        const previousTmux = process.env.TMUX;
        const previousSocket = process.env.XTRM_SESSION_SOCKET;

        try {
            fs.writeFileSync(path.join(worktree, 'work.ts'), 'export const x = 1;\n', 'utf8');

            process.env.TMUX = tmuxBin(socket, ['display-message', '-p', '#{socket_path},#{pid},0']);
            delete process.env.XTRM_SESSION_SOCKET;
            const interactive = await releasePane({ paneId, client: 'dev/pts/0', dryRun: false });

            delete process.env.TMUX;
            process.env.XTRM_SESSION_SOCKET = tmuxBin(socket, ['display-message', '-p', '#{socket_path}']);
            const confirmed = await releasePane({ paneId, confirmedBy: 'app:threads', dryRun: false });

            expect(interactive.action).toBe('refused');
            expect(confirmed.action).toBe('refused');

            const shape = (outcome: typeof interactive): string[] => outcome.blockers
                .map(blocker => `${blocker.kind}|${blocker.detail}|${blocker.paths.join(',')}`)
                .sort();
            expect(shape(confirmed)).toEqual(shape(interactive));
            expect(shape(confirmed).some(entry => entry.startsWith('dirty|'))).toBe(true);

            // The intended asymmetry, pinned so it is a decision and not a drift: the
            // interactive path tried a nudge and the pane is not an agent; the actor path
            // never types into the pane.
            expect(interactive.detail).toContain('nudge skipped');
            expect(confirmed.detail).not.toContain('nudge skipped');

            expect(fs.existsSync(worktree)).toBe(true);
            expect(fs.existsSync(path.join(worktree, 'work.ts'))).toBe(true);
        } finally {
            if (previousTmux === undefined) delete process.env.TMUX;
            else process.env.TMUX = previousTmux;
            if (previousSocket === undefined) delete process.env.XTRM_SESSION_SOCKET;
            else process.env.XTRM_SESSION_SOCKET = previousSocket;
            spawnSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'pipe' });
        }
    }, 120_000);

    it('reports a directory git no longer manages as not-a-worktree, with a ledger row', async () => {
        // CORE-2839: the branch used to answer "released" without a ledger row, and a UI
        // caller is the first to reach it. Nothing was removed, so nothing may be reported
        // as released, and the actor that asked must be answerable afterwards.
        const { repoRoot } = makeRepoWithWorktree();
        const stale = path.join(repoRoot, '.xtrm', 'worktrees', 'stale');
        fs.mkdirSync(stale, { recursive: true });
        const socket = `xt-release-test-unregistered-${process.pid}`;

        tmuxBin(socket, ['new-session', '-d', '-s', 't', '-c', stale, `env XTMUX_AGENT_WORKTREE='${stale}' sleep 300`]);
        const paneId = tmuxBin(socket, ['list-panes', '-F', '#{pane_id}']);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_worktree', stale]);
        const previousTmux = process.env.TMUX;
        const previousSocket = process.env.XTRM_SESSION_SOCKET;
        delete process.env.TMUX;
        process.env.XTRM_SESSION_SOCKET = tmuxBin(socket, ['display-message', '-p', '#{socket_path}']);

        try {
            const outcome = await releasePane({ paneId, confirmedBy: 'app:threads', dryRun: false });
            expect(outcome.action).toBe('not-a-worktree');
            expect(outcome.detail).toContain('nothing to release');
            expect(fs.existsSync(stale)).toBe(true);

            const rows = fs.readFileSync(releaseLogPath(), 'utf8').trim().split('\n');
            const row = rows.map(line => line.split('\t')).find(fields => fields[0].endsWith(' not-a-worktree'));
            expect(row).toBeDefined();
            expect(row).toHaveLength(8);
            expect(row?.[1]).toBe(paneId);
            expect(row?.[2]).toBe('');
            expect(row?.[3]).toBe(stale);
            // checkRelease stops at not-registered, before it reads a branch or a HEAD, so the
            // row records that it has no worktree facts instead of the enclosing repo's.
            expect(row?.[4]).toBe('');
            expect(row?.[5]).toBe('');
            expect(row?.[6]).toBe('not a git worktree — nothing to release');
            expect(row?.[7]).toBe('app:threads');
        } finally {
            if (previousTmux === undefined) delete process.env.TMUX;
            else process.env.TMUX = previousTmux;
            if (previousSocket === undefined) delete process.env.XTRM_SESSION_SOCKET;
            else process.env.XTRM_SESSION_SOCKET = previousSocket;
            spawnSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'pipe' });
        }
    }, 120_000);

    it('stops a descendant that outlives the pty hangup before removing the tree (CORE-2841)', async () => {
        // The reproduction: an MCP launcher starts its own session, so `respawn-pane -k`
        // hangs up the pty but never reaches it, and it keeps the tree's cwd until it is
        // stopped. The release must record the agent tree BEFORE the respawn and stop it.
        const { repoRoot, worktree } = makeRepoWithWorktree();
        const socket = `xt-release-test-descendant-${process.pid}`;

        tmuxBin(socket, ['new-session', '-d', '-s', 't', '-c', worktree,
            `env XTMUX_AGENT_WORKTREE='${worktree}' sh -c 'setsid sleep 300 & exec sleep 300'`]);
        const paneId = tmuxBin(socket, ['list-panes', '-F', '#{pane_id}']);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_worktree', worktree]);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_branch', 'xt/pane']);
        const previousTmux = process.env.TMUX;
        const previousSocket = process.env.XTRM_SESSION_SOCKET;
        delete process.env.TMUX;
        process.env.XTRM_SESSION_SOCKET = tmuxBin(socket, ['display-message', '-p', '#{socket_path}']);

        try {
            // Let the setsid'd child start before the snapshot is taken.
            spawnSync('sleep', ['0.3']);
            // The ledger is shared and outlives a run, and pane ids restart at %0: only rows
            // this call appends may be read.
            const before = ledgerLines().length;
            const outcome = await releasePane({ paneId, confirmedBy: 'app:threads', dryRun: false });

            expect(outcome.action).toBe('released');
            expect(fs.existsSync(worktree)).toBe(false);
            expect(git(['worktree', 'list', '--porcelain'], repoRoot)).not.toContain(worktree);

            const stopped = ledgerLines().slice(before).map(row => row.split('\t')).find(fields => fields[0].endsWith(' stopped-agent'));
            expect(stopped).toBeDefined();
            expect(stopped?.[6]).toContain('agent tree');
        } finally {
            if (previousTmux === undefined) delete process.env.TMUX;
            else process.env.TMUX = previousTmux;
            if (previousSocket === undefined) delete process.env.XTRM_SESSION_SOCKET;
            else process.env.XTRM_SESSION_SOCKET = previousSocket;
            spawnSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'pipe' });
        }
    }, 120_000);

    it('refuses an untracked path before the respawn, so the agent is never stopped (CORE-2842)', async () => {
        // The discriminating case: before CORE-2841 the predicate did not know about untracked
        // work, so a release would respawn the pane, stop the agent, and only then fail in
        // `git worktree remove`. Every check that can refuse now runs first, so the pane keeps
        // its agent and the tree keeps its file.
        const { worktree } = makeRepoWithWorktree();
        const socket = `xt-release-test-untracked-${process.pid}`;

        tmuxBin(socket, ['new-session', '-d', '-s', 't', '-c', worktree, `env XTMUX_AGENT_WORKTREE='${worktree}' sleep 300`]);
        const paneId = tmuxBin(socket, ['list-panes', '-F', '#{pane_id}']);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_worktree', worktree]);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_branch', 'xt/pane']);
        const previousTmux = process.env.TMUX;
        const previousSocket = process.env.XTRM_SESSION_SOCKET;
        delete process.env.TMUX;
        process.env.XTRM_SESSION_SOCKET = tmuxBin(socket, ['display-message', '-p', '#{socket_path}']);

        // Untracked and not ignored: exactly what `git worktree remove` refuses.
        fs.writeFileSync(path.join(worktree, 'notes.txt'), 'kept work\n', 'utf8');
        const panePidBefore = tmuxBin(socket, ['display-message', '-p', '-t', paneId, '#{pane_pid}']);

        try {
            const before = ledgerLines().length;
            const outcome = await releasePane({ paneId, confirmedBy: 'app:threads', dryRun: false });

            expect(outcome.action).toBe('refused');
            expect(outcome.blockers.map(blocker => blocker.kind)).toContain('untracked');
            // The blocker, not the summary line, names the paths.
            const untrackedBlocker = outcome.blockers.find(blocker => blocker.kind === 'untracked');
            expect((untrackedBlocker?.paths ?? []).join(' ')).toContain('notes.txt');
            expect(fs.existsSync(worktree)).toBe(true);
            expect(fs.readFileSync(path.join(worktree, 'notes.txt'), 'utf8')).toBe('kept work\n');
            // No respawn and no stop: the pane still has the agent it started with.
            expect(tmuxBin(socket, ['display-message', '-p', '-t', paneId, '#{pane_pid}'])).toBe(panePidBefore);
            expect(tmuxBin(socket, ['display-message', '-p', '-t', paneId, '#{pane_current_command}'])).toBe('sleep');
            expect(ledgerLines().slice(before).map(row => row.split('\t')).some(fields => fields[0].endsWith(' stopped-agent'))).toBe(false);
        } finally {
            if (previousTmux === undefined) delete process.env.TMUX;
            else process.env.TMUX = previousTmux;
            if (previousSocket === undefined) delete process.env.XTRM_SESSION_SOCKET;
            else process.env.XTRM_SESSION_SOCKET = previousSocket;
            spawnSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'pipe' });
        }
    }, 120_000);

    it('refuses on a foreign holder before the respawn, and never signals the foreign process', async () => {
        // A process that is not a descendant of the agent keeps the tree busy. It is visible
        // before the respawn, so the release must refuse there, and the stop that runs after a
        // respawn must never reach a process outside the recorded tree (CORE-2841, CORE-2842).
        const { worktree } = makeRepoWithWorktree();
        const socket = `xt-release-test-foreign-${process.pid}`;

        tmuxBin(socket, ['new-session', '-d', '-s', 't', '-c', worktree, `env XTMUX_AGENT_WORKTREE='${worktree}' sleep 300`]);
        const paneId = tmuxBin(socket, ['list-panes', '-F', '#{pane_id}']);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_worktree', worktree]);
        tmuxBin(socket, ['set-option', '-p', '-t', paneId, '@agent_branch', 'xt/pane']);
        const previousTmux = process.env.TMUX;
        const previousSocket = process.env.XTRM_SESSION_SOCKET;
        delete process.env.TMUX;
        process.env.XTRM_SESSION_SOCKET = tmuxBin(socket, ['display-message', '-p', '#{socket_path}']);

        // A holder outside the pane's tree: a child of the test runner with the tree as cwd.
        const foreign = spawn('sleep', ['300'], { cwd: worktree, detached: true, stdio: 'ignore' });
        foreign.unref();

        try {
            const before = ledgerLines().length;
            const outcome = await releasePane({ paneId, confirmedBy: 'app:threads', dryRun: false });

            expect(outcome.action).toBe('refused');
            expect(outcome.blockers.map(blocker => blocker.kind)).toContain('held-by-process');
            expect(fs.existsSync(worktree)).toBe(true);
            // The pane was not respawned: its agent is still the foreground command.
            expect(tmuxBin(socket, ['display-message', '-p', '-t', paneId, '#{pane_current_command}'])).toBe('sleep');
            // And the foreign holder is still alive: a release that killed everything with a cwd
            // inside the tree would fail here.
            expect(foreign.pid).toBeDefined();
            expect(() => process.kill(foreign.pid as number, 0)).not.toThrow();
            // Only rows this call appended count: the ledger is shared across runs and pane ids
            // restart at %0, so an earlier run's row looks like this one's.
            expect(ledgerLines().slice(before).map(row => row.split('\t')).some(fields => fields[0].endsWith(' stopped-agent'))).toBe(false);
        } finally {
            if (previousTmux === undefined) delete process.env.TMUX;
            else process.env.TMUX = previousTmux;
            if (previousSocket === undefined) delete process.env.XTRM_SESSION_SOCKET;
            else process.env.XTRM_SESSION_SOCKET = previousSocket;
            spawnSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'pipe' });
            try {
                foreign.kill('SIGKILL');
            } catch {
                // already gone
            }
        }
    }, 120_000);
});

// CORE-2851: the refusals that run before the predicate used to notify the pane and write
// a ledger row even under --dry-run. Neither needs a tmux server: both refuse before the
// server is resolved, so this suite runs on a host without tmux.
describe('releasePane dry-run refusals (CORE-2851)', () => {
    const originalTmux = process.env.TMUX;

    afterEach(() => {
        if (originalTmux === undefined) delete process.env.TMUX;
        else process.env.TMUX = originalTmux;
        vi.restoreAllMocks();
    });

    it('writes no ledger row and notifies nobody for an invalid pane id or actor under --dry-run', async () => {
        delete process.env.TMUX;
        const before = ledgerLines().length;
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

        const invalidPane = await releasePane({ paneId: 'not-a-pane', dryRun: true });
        const invalidActor = await releasePane({ paneId: '%1', confirmedBy: 'bad actor', dryRun: true });

        expect(invalidPane.action).toBe('refused');
        expect(invalidActor.action).toBe('refused');
        expect(ledgerLines().length).toBe(before);
        expect(errorSpy).not.toHaveBeenCalled();
    });

    it('still logs and notifies the same refusals without --dry-run', async () => {
        delete process.env.TMUX;
        const before = ledgerLines().length;
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

        await releasePane({ paneId: 'not-a-pane', dryRun: false });
        await releasePane({ paneId: '%1', confirmedBy: 'bad actor', dryRun: false });

        const rows = ledgerLines().slice(before);
        expect(rows).toHaveLength(2);
        expect(rows.every(row => row.includes('refused'))).toBe(true);
        expect(errorSpy).toHaveBeenCalledTimes(2);
    });
});

