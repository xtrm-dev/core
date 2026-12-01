import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// CORE-2826 e2e on a private tmux server that has NO attached client, which is how the
// thread app host launches (`--no-attach --json`, no $TMUX, no exported session identity).
// The unit fixtures in tmux-placement.test.ts cannot catch the defects this file pins:
//   - `--pane <session>:<window>` fell through to a NEW session when the caller had none,
//     and `--json` then reported `status: ok` for a launch that ignored the flag;
//   - `--window --json` was refused as an unsupported combination;
//   - a global `after-new-window`/`after-split-window` hook that needs a client (the
//     operator's `refresh-client -S`) makes the create verb exit non-zero AFTER the pane
//     exists, so a correct placement was reported as a failure.
// The server here also carries those two hooks, so the create verbs really do fail while
// the pane lands. Private in both directions: every call names `-S <test socket>` and
// `kill-server` runs on it; cleanup deletes with `find -delete`.
const actualCp = await vi.importActual<typeof import('node:child_process')>('node:child_process');
const tmuxAvailable = actualCp.spawnSync('tmux', ['-V'], { stdio: 'ignore' }).status === 0;

const mocked = vi.hoisted(() => ({
    spawnSync: vi.fn(),
    ensureAgentsSkillsSymlink: vi.fn(async () => undefined),
    getRepoRoot: vi.fn(),
    listXtWorktrees: vi.fn(),
}));

vi.mock('node:child_process', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:child_process')>();
    return { ...actual, spawnSync: mocked.spawnSync };
});

vi.mock('../core/skills-scaffold.js', () => ({
    ensureAgentsSkillsSymlink: mocked.ensureAgentsSkillsSymlink,
}));

// `xt attach` reads the worktree list from git; this test supplies one worktree so the
// real command, launcher and tmux placement run without inventing a repository history.
vi.mock('../commands/worktree.js', () => ({
    getRepoRoot: mocked.getRepoRoot,
    listXtWorktrees: mocked.listXtWorktrees,
}));

async function waitForFile(file: string, timeoutMs = 5_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await fs.pathExists(file)) return fs.readFile(file, 'utf8');
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(`no pane environment written to ${file}`);
}

describe.skipIf(!tmuxAvailable)('placement flags without a tmux client (CORE-2826)', () => {
    let dir = '';
    let home = '';
    let socketPath = '';
    let tmuxEnv: NodeJS.ProcessEnv = {};
    let previousEnv: Record<string, string | undefined> = {};
    let previousCwd = '';
    const realSpawnSync = actualCp.spawnSync;
    const savedEnvKeys = [
        'TMUX', 'TMUX_PANE', 'XTRM_SESSION_SOCKET', 'XTRM_SESSION_ID', 'XTRM_SESSION_NAME',
        'XTRM_PARENT_SESSION_ID', 'XTRM_PARENT_PANE_ID', 'XTRM_LAUNCH_CONFIG',
        'PI_AGENT_DIR', 'PI_CODING_AGENT_DIR',
    ] as const;

    function tmux(args: string[]): { status: number | null; stdout: string; stderr: string } {
        const result = realSpawnSync('tmux', ['-S', socketPath, ...args], { env: tmuxEnv, encoding: 'utf8', stdio: 'pipe' });
        return {
            status: result.status,
            stdout: String(result.stdout ?? '').trim(),
            stderr: String(result.stderr ?? '').trim(),
        };
    }

    function paneIds(): string[] {
        return tmux(['list-panes', '-a', '-F', '#{pane_id}']).stdout.split('\n').filter(Boolean);
    }

    /** The worktree-creation calls the launcher made, so a refusal can prove it left none. */
    function worktreeAdds(): string[][] {
        return mocked.spawnSync.mock.calls
            .filter(([command, args]) => command === 'git' && (args as string[])[0] === 'worktree' && (args as string[])[1] === 'add')
            .map(([, args]) => args as string[]);
    }

    let stdoutSpy: ReturnType<typeof vi.spyOn>;
    let stderrChunks: string[] = [];
    let consoleErrors: string[] = [];
    let dumpFile = '';
    let runtimePath = '';

    beforeEach(async () => {
        dir = path.join(await fs.realpath(os.tmpdir()), `xtplc-${process.pid}-${Date.now()}`);
        await fs.ensureDir(dir);
        home = path.join(dir, 'home');
        await fs.ensureDir(home);
        socketPath = path.join(dir, 'sock');
        // TMUX and TMUX_PANE are deliberately absent, and so is every exported identity:
        // this is the caller the issue is about.
        tmuxEnv = { PATH: process.env.PATH, HOME: home, TMUX_TMPDIR: dir };
        previousEnv = Object.fromEntries(savedEnvKeys.map((key) => [key, process.env[key]]));
        for (const key of savedEnvKeys) delete process.env[key];
        previousCwd = process.cwd();
        mocked.spawnSync.mockReset();
        mocked.ensureAgentsSkillsSymlink.mockReset();
        mocked.ensureAgentsSkillsSymlink.mockResolvedValue(undefined);
        mocked.getRepoRoot.mockReset();
        mocked.listXtWorktrees.mockReset();
        vi.resetModules();
        stderrChunks = [];
        consoleErrors = [];
        stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
        vi.spyOn(console, 'error').mockImplementation(((chunk: unknown) => {
            consoleErrors.push(String(chunk));
        }) as never);
        vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
            stderrChunks.push(String(chunk));
            return true;
        }) as never);

        // The server exists and holds exactly one session, with no client anywhere.
        expect(tmux(['new-session', '-d', '-s', 'operator', '-c', dir, 'sleep 300']).status).toBe(0);
        // The operator's global hooks: refresh-client needs a client, so the create verb
        // reports the hook's failure as its own exit status after the pane exists.
        expect(tmux(['set-hook', '-g', 'after-new-window', 'refresh-client -S']).status).toBe(0);
        expect(tmux(['set-hook', '-g', 'after-split-window', 'refresh-client -S']).status).toBe(0);
        // The launcher binds every call to the recorded socket, which is this test's server.
        process.env.XTRM_SESSION_SOCKET = socketPath;

        // A runtime stub that answers the version probe and records the identity env of the
        // pane it runs in, so the placed pane's environment is observable from the test.
        dumpFile = path.join(dir, 'pane-env.txt');
        runtimePath = path.join(dir, 'bin', 'pi');
        await fs.ensureDir(path.dirname(runtimePath));
        await fs.writeFile(runtimePath, [
            '#!/bin/sh',
            'if [ "$1" = "--version" ]; then echo "pi 0.74.2"; exit 0; fi',
            `printf '%s\\n' "\${XTRM_SESSION_NAME:-}|\${XTRM_SESSION_ID:-}|\${XTRM_SESSION_SOCKET:-}|\${XTRM_PARENT_SESSION_ID:-}" > ${dumpFile}`,
            'exec sleep 120',
            '',
        ].join('\n'), { mode: 0o755 });

        const repoRoot = path.join(dir, 'repo');
        await fs.ensureDir(path.join(repoRoot, '.beads'));
        process.env.PI_AGENT_DIR = path.join(home, 'pi-agent');
        process.env.PI_CODING_AGENT_DIR = path.join(home, 'pi-agent');
        process.chdir(repoRoot);
        const worktrees: string[] = [];

        mocked.spawnSync.mockImplementation((command: string, args: string[], options?: unknown) => {
            if (command === 'tmux') {
                // The launcher must bind its calls to the socket it recorded, never the default
                // server: this test would otherwise reach the operator's tmux.
                expect(args[0]).toBe('-S');
                expect(args[1]).toBe(socketPath);
                return realSpawnSync('tmux', args, options as never);
            }
            const joinedArgs = args.join(' ');
            if (command === 'sh' && args[0] === '-c') return { status: 0, stdout: `${runtimePath}\n`, stderr: '' };
            if (command === 'git' && joinedArgs === 'rev-parse --show-toplevel') return { status: 0, stdout: `${repoRoot}\n`, stderr: '' };
            if (command === 'git' && joinedArgs === 'rev-parse --git-common-dir') return { status: 0, stdout: '.git\n', stderr: '' };
            if (command === 'git' && args[0] === 'worktree' && args[1] === 'add') {
                const worktreePath = args[args.length - 1];
                worktrees.push(worktreePath);
                fs.ensureDirSync(worktreePath);
                return { status: 0, stdout: '', stderr: '' };
            }
            if (command === 'bd') return { status: 0, stdout: '', stderr: '' };
            return { status: 0, stdout: '', stderr: '' };
        });
    });

    afterEach(async () => {
        process.chdir(previousCwd);
        for (const [key, value] of Object.entries(previousEnv)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        tmux(['kill-server']);
        realSpawnSync('find', [dir, '-delete'], { stdio: 'ignore' });
        await fs.remove(dir);
        vi.restoreAllMocks();
    });

    function exitSpy(): ReturnType<typeof vi.spyOn> {
        return vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null) => {
            throw new Error(`exit:${code ?? 0}`) as never;
        });
    }

    it('places --pane <session>:<window> at that target and reports it under --json', async () => {
        exitSpy();
        const { launchWorktreeSession } = await import('../utils/worktree-session.js');

        await expect(launchWorktreeSession({
            runtime: 'pi',
            name: 'pane1',
            prompt: 'echo hi',
            attach: false,
            json: true,
            pane: 'operator:0',
        })).rejects.toThrow('exit:0');

        expect(stdoutSpy).toHaveBeenCalledTimes(1);
        const outcome = JSON.parse(String(stdoutSpy.mock.calls[0][0]));
        const sessionId = tmux(['display-message', '-p', '-t', 'operator', '#{session_id}']).stdout;
        expect(sessionId).toMatch(/^\$\d+$/);
        expect(outcome).toMatchObject({
            schema_version: 'xtrm.command-outcome.v1',
            status: 'ok',
            identity: { session_name: 'operator', tmux_session_id: sessionId },
        });
        expect(outcome.identity.pane_id).toMatch(/^%\d+$/);
        // The reported pane is the one that exists, inside the requested window.
        expect(tmux(['display-message', '-p', '-t', outcome.identity.pane_id, '#{session_name}:#{window_index}']).stdout)
            .toBe('operator:0');
        // No fallback session was created, and the flag was not silently ignored.
        expect(tmux(['list-sessions', '-F', '#{session_name}']).stdout.split('\n')).toEqual(['operator']);
        // The placed pane carries the placement identity, not the name of a session that was
        // never created (CONSTRAINTS: identity options correct on the placed pane).
        expect(tmux(['display-message', '-p', '-t', outcome.identity.pane_id, '#{@agent_worktree}']).stdout)
            .toBe(outcome.worktree.path);
        expect(tmux(['display-message', '-p', '-t', outcome.identity.pane_id, '#{@agent_branch}']).stdout)
            .toBe('xt/pane1');
        // A child launched from a process without $TMUX records the session placement resolved as
        // its parent (docs/agent-identity.md): the operator's session, not a session it invented.
        expect(tmux(['display-message', '-p', '-t', outcome.identity.pane_id, '#{@agent_parent_session}']).stdout)
            .toBe(sessionId);
        expect(await waitForFile(dumpFile)).toBe(`operator|${sessionId}|${socketPath}|${sessionId}\n`);
        // The server's after-split-window hook failed after the pane existed; the launch
        // continues and says so instead of dropping a placed pane.
        expect(stderrChunks.join('')).toContain('the pane is at the requested target');
        // CORE-2826 review: the same fact is structured in the outcome, so a JSON reader
        // never depends on the warning stream. This assertion fails if the launcher drops
        // the hook warning on its way into buildDetachedLaunchOutcome.
        expect(outcome.side_effects).toContainEqual({
            kind: 'tmux.create.hook-reported-failure',
            status: 'degraded',
            id: outcome.identity.pane_id,
        });
        expect(outcome.side_effects).toContainEqual({ kind: 'tmux.pane.created', status: 'ok', id: outcome.identity.pane_id });
    });

    it('opens --window in the requested session with --json and names that session', async () => {
        exitSpy();
        const { launchWorktreeSession } = await import('../utils/worktree-session.js');

        await expect(launchWorktreeSession({
            runtime: 'pi',
            name: 'win1',
            prompt: 'echo hi',
            attach: false,
            json: true,
            window: true,
            session: 'operator',
            windowName: 'placed',
        })).rejects.toThrow('exit:0');

        expect(stdoutSpy).toHaveBeenCalledTimes(1);
        const outcome = JSON.parse(String(stdoutSpy.mock.calls[0][0]));
        const sessionId = tmux(['display-message', '-p', '-t', 'operator', '#{session_id}']).stdout;
        expect(outcome).toMatchObject({
            status: 'ok',
            identity: { session_name: 'operator', tmux_session_id: sessionId },
        });
        expect(tmux(['list-windows', '-t', 'operator', '-F', '#{window_name}']).stdout.split('\n')).toContain('placed');
        expect(tmux(['display-message', '-p', '-t', outcome.identity.pane_id, '#{session_name}:#{window_name}']).stdout)
            .toBe('operator:placed');
        expect(tmux(['list-sessions', '-F', '#{session_name}']).stdout.split('\n')).toEqual(['operator']);
        expect(await waitForFile(dumpFile)).toBe(`operator|${sessionId}|${socketPath}|${sessionId}\n`);
    });

    it('keeps --new-session working under --json and reports the created session', async () => {
        exitSpy();
        const { launchWorktreeSession } = await import('../utils/worktree-session.js');

        await expect(launchWorktreeSession({
            runtime: 'pi',
            name: 'plain',
            prompt: 'echo hi',
            attach: false,
            json: true,
            newSession: true,
        })).rejects.toThrow('exit:0');

        const outcome = JSON.parse(String(stdoutSpy.mock.calls[0][0]));
        const sessionId = tmux(['display-message', '-p', '-t', 'pi-plain', '#{session_id}']).stdout;
        expect(outcome).toMatchObject({
            status: 'ok',
            identity: { session_name: 'pi-plain', tmux_session_id: sessionId },
        });
    });

    it('accepts a pane the after-split-window hook failed on and keeps the shell line', async () => {
        exitSpy();
        const { launchWorktreeSession } = await import('../utils/worktree-session.js');
        const target = paneIds()[0];
        const before = paneIds().length;

        await expect(launchWorktreeSession({
            runtime: 'pi',
            name: 'pane2',
            prompt: 'echo hi',
            attach: false,
            pane: target,
        })).rejects.toThrow('exit:0');

        // The hook made `split-window` exit non-zero after the pane existed: the launch must
        // keep the pane, print the established `<session>:<pane>` line and say what happened.
        expect(stdoutSpy).toHaveBeenCalledTimes(1);
        const printed = String(stdoutSpy.mock.calls[0][0]).trim();
        expect(printed).toMatch(/^operator:%\d+$/);
        expect(paneIds()).toHaveLength(before + 1);
        expect(tmux(['display-message', '-p', '-t', printed.split(':')[1], '#{session_name}']).stdout).toBe('operator');
        expect(stderrChunks.join('')).toContain('the pane is at the requested target');
    });

    it('refuses a placement target that is not on the server, before any worktree exists', async () => {
        exitSpy();
        const { launchWorktreeSession } = await import('../utils/worktree-session.js');
        const before = paneIds();

        await expect(launchWorktreeSession({
            runtime: 'pi',
            name: 'pane3',
            prompt: 'echo hi',
            attach: false,
            pane: 'nosuchsession:0',
        })).rejects.toThrow('exit:1');

        // CORE-2827: the target is probed before the worktree and branch exist, so the
        // refusal costs nothing to take back.
        expect([...consoleErrors, ...stderrChunks].join('')).toContain("tmux target 'nosuchsession:0' does not exist");
        expect([...consoleErrors, ...stderrChunks].join('')).toContain('nothing was created');
        expect(stdoutSpy).not.toHaveBeenCalled();
        expect(paneIds()).toEqual(before);
        expect(worktreeAdds()).toEqual([]);
        expect(await fs.pathExists(path.join(dir, 'repo', '.xtrm', 'worktrees'))).toBe(false);
        // Nothing was created, so nothing had to be taken back.
        const gitMutations = mocked.spawnSync.mock.calls
            .filter(([command, args]) => command === 'git' && (
                ((args as string[])[0] === 'worktree' && (args as string[])[1] === 'remove')
                || ((args as string[])[0] === 'branch' && (args as string[])[1] === '-D')))
            .map(([, args]) => (args as string[]).join(' '));
        expect(gitMutations).toEqual([]);
    });

    it('refuses --window without a session before any side effect', async () => {
        exitSpy();
        const { launchWorktreeSession } = await import('../utils/worktree-session.js');
        const before = paneIds();

        await expect(launchWorktreeSession({
            runtime: 'pi',
            name: 'refwin',
            prompt: 'echo hi',
            attach: false,
            json: true,
            window: true,
        })).rejects.toThrow('exit:1');

        const diagnostics = [...consoleErrors, ...stderrChunks].join('');
        expect(diagnostics).toMatch(/--window requires a tmux session/);
        // The refusal is the outcome: no fallback announcement for a session it will not create.
        expect(diagnostics).not.toMatch(/no tmux session to place this launch in/);
        const outcome = JSON.parse(stdoutSpy.mock.calls.map((call: unknown[]) => String(call[0])).join(''));
        expect(outcome).toMatchObject({
            status: 'rejected',
            reason_code: 'window_requires_session',
            authoritative_mutation: { completed: false, kind: 'interactive-session.window-created' },
            side_effects: [],
        });
        expect(worktreeAdds()).toEqual([]);
        expect(await fs.pathExists(path.join(dir, 'repo', '.xtrm', 'worktrees'))).toBe(false);
        expect(paneIds()).toEqual(before);
    });

    // CORE-2826 review: `--window --json` without `--no-attach` has two problems, and the
    // placement refusal answers first — deliberately. Without a session the window cannot be
    // placed at all, so `--no-attach` alone would not make the launch valid; the refusal is
    // the actionable answer and it is the one that returns the JSON rejection.
    it('answers a --window --json launch without --no-attach with the placement refusal', async () => {
        exitSpy();
        const { launchWorktreeSession } = await import('../utils/worktree-session.js');
        const before = paneIds();

        await expect(launchWorktreeSession({
            runtime: 'pi',
            name: 'refwinjson',
            prompt: 'echo hi',
            attach: true,
            json: true,
            window: true,
        })).rejects.toThrow('exit:1');

        const diagnostics = [...consoleErrors, ...stderrChunks].join('');
        expect(diagnostics).toMatch(/--window requires a tmux session/);
        expect(diagnostics).not.toMatch(/--json requires --no-attach/);
        const outcome = JSON.parse(String(stdoutSpy.mock.calls.at(-1)?.[0] ?? '{}'));
        expect(outcome).toMatchObject({
            status: 'rejected',
            reason_code: 'window_requires_session',
            side_effects: [],
        });
        expect(worktreeAdds()).toEqual([]);
        expect(paneIds()).toEqual(before);
    });

    // CORE-2826 review: --workers names a window of a session, so it is refused with its own
    // reason code when no session resolves — never a silent new session reported as ok.
    it('refuses --workers with no session, and reports it under --json', async () => {
        exitSpy();
        const { launchWorktreeSession } = await import('../utils/worktree-session.js');
        const before = paneIds();

        await expect(launchWorktreeSession({
            runtime: 'pi',
            name: 'refworkers',
            prompt: 'echo hi',
            attach: false,
            json: true,
            workers: true,
        })).rejects.toThrow('exit:1');

        const outcome = JSON.parse(String(stdoutSpy.mock.calls.at(-1)?.[0] ?? '{}'));
        expect(outcome).toMatchObject({
            status: 'rejected',
            reason_code: 'workers_requires_session',
            authoritative_mutation: { completed: false },
            side_effects: [],
        });
        expect([...consoleErrors, ...stderrChunks].join('')).toMatch(/--workers requires a tmux session/);
        expect(worktreeAdds()).toEqual([]);
        expect(paneIds()).toEqual(before);
    });

    // CORE-2826 review: a window name with no session to place it in is refused, not turned
    // into a new session that reports status ok. The JSON caller gets the reason code.
    it('refuses a bare --pane window with no session, and reports it under --json', async () => {
        exitSpy();
        const { launchWorktreeSession } = await import('../utils/worktree-session.js');
        const before = paneIds();

        await expect(launchWorktreeSession({
            runtime: 'pi',
            name: 'refbarepane',
            prompt: 'echo hi',
            attach: false,
            json: true,
            pane: 'workers',
        })).rejects.toThrow('exit:1');

        const outcome = JSON.parse(String(stdoutSpy.mock.calls.at(-1)?.[0] ?? '{}'));
        expect(outcome).toMatchObject({
            status: 'rejected',
            reason_code: 'pane_target_requires_session',
            authoritative_mutation: { completed: false },
            side_effects: [],
        });
        expect([...consoleErrors, ...stderrChunks].join('')).toMatch(/--pane requires a tmux session/);
        expect(worktreeAdds()).toEqual([]);
        expect(await fs.pathExists(path.join(dir, 'repo', '.xtrm', 'worktrees'))).toBe(false);
        expect(paneIds()).toEqual(before);
    });

    it('refuses --json without --no-attach before any side effect', async () => {
        exitSpy();
        const { launchWorktreeSession } = await import('../utils/worktree-session.js');
        const before = paneIds();

        await expect(launchWorktreeSession({
            runtime: 'pi',
            name: 'refjson',
            prompt: 'echo hi',
            attach: true,
            json: true,
            newSession: true,
        })).rejects.toThrow('exit:1');

        expect([...consoleErrors, ...stderrChunks].join('')).toMatch(/--json requires --no-attach/);
        expect(worktreeAdds()).toEqual([]);
        expect(paneIds()).toEqual(before);
    });

    it('places xt attach --fresh --no-attach --json without a client and prints one outcome', async () => {
        exitSpy();
        const repoRoot = path.join(dir, 'repo');
        const worktreePath = path.join(repoRoot, '.xtrm', 'worktrees', 'repo-xt-pi-demo');
        await fs.ensureDir(path.join(worktreePath, '.xtrm'));
        await fs.writeJson(path.join(worktreePath, '.xtrm', 'session-meta.json'), {
            runtime: 'pi',
            launchedAt: new Date().toISOString(),
        });
        mocked.getRepoRoot.mockReturnValue(repoRoot);
        mocked.listXtWorktrees.mockReturnValue([{
            path: worktreePath,
            branch: 'refs/heads/xt/demo',
            head: 'deadbeef',
            runtime: 'pi',
            launchedAt: new Date().toISOString(),
        }]);
        const { createAttachCommand } = await import('../commands/attach.js');

        await expect(createAttachCommand().parseAsync(
            ['node', 'xt', 'demo', '--fresh', '--no-attach', '--json', '--workers', '--session', 'operator'],
        )).rejects.toThrow('exit:0');

        expect(stdoutSpy).toHaveBeenCalledTimes(1);
        const outcome = JSON.parse(String(stdoutSpy.mock.calls[0][0]));
        const sessionId = tmux(['display-message', '-p', '-t', 'operator', '#{session_id}']).stdout;
        expect(outcome).toMatchObject({
            schema_version: 'xtrm.command-outcome.v1',
            status: 'ok',
            identity: { session_name: 'operator', tmux_session_id: sessionId },
            worktree: { path: worktreePath, branch: 'xt/demo' },
        });
        expect(outcome.identity.pane_id).toMatch(/^%\d+$/);
        // The placement flag was honored in the caller's session, not replaced by a new one.
        expect(tmux(['display-message', '-p', '-t', outcome.identity.pane_id, '#{session_name}']).stdout).toBe('operator');
        expect(tmux(['list-sessions', '-F', '#{session_name}']).stdout.split('\n')).toEqual(['operator']);
    });
});
