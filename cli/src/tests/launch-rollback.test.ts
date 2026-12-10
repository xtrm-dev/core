import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// CORE-2827: a launch that fails after it created resources takes them back. A failed
// placement used to leave a running pane, the worktree and the branch behind, and the next
// launch of that name collided with the leftovers. These tests run the REAL
// launchWorktreeSession against a mocked spawnSync surface (no tmux server, no real git) and
// assert what the failure path leaves: no worktree removal for a tree the launch did not
// create, and a rollback of both the tree and the branch for one it did.

const mocked = vi.hoisted(() => ({
    spawnSync: vi.fn(),
    ensureAgentsSkillsSymlink: vi.fn(async () => undefined),
}));

vi.mock('node:child_process', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:child_process')>();
    return { ...actual, spawnSync: mocked.spawnSync };
});

vi.mock('../core/skills-scaffold.js', () => ({
    ensureAgentsSkillsSymlink: mocked.ensureAgentsSkillsSymlink,
}));

interface TmuxCall {
    argv: string[];
}

interface Script {
    /** `list-panes` fails: the placement target is not on the server (pre-flight refusal). */
    targetMissing?: boolean;
    /** The create verb fails without printing a pane id. */
    createFails?: string;
    /** A session of the resolved name already exists (a `--window` target, a reused seat). */
    sessionExists?: boolean;
    /** The runtime spawn itself throws, after the seat pane is live (CORE-2827 review). */
    runtimeSpawnThrows?: boolean;
    /** A branch of this name appears between the existence check and its creation. */
    branchRace?: boolean;
}

describe('launch rollback after a failed placement (CORE-2827)', () => {
    let dir = '';
    let home = '';
    let repoRoot = '';
    let previousCwd = '';
    let previousEnv: Record<string, string | undefined> = {};
    const savedEnvKeys = [
        'TMUX', 'TMUX_PANE', 'TMUX_TMPDIR', 'XTRM_SESSION_SOCKET', 'XTRM_SESSION_ID', 'XTRM_SESSION_NAME',
        'XTRM_LAUNCH_CONFIG', 'PI_AGENT_DIR', 'PI_CODING_AGENT_DIR',
    ] as const;
    let tmuxCalls: TmuxCall[] = [];
    let gitCalls: string[][] = [];
    let addedWorktreePath = '';
    let stdoutChunks: string[] = [];
    let stderrChunks: string[] = [];

    function tmuxFake(script: Script, argv: string[]): { status: number; stdout: string; stderr: string } {
        tmuxCalls.push({ argv });
        const verb = argv[0] === '-S' ? argv[2] : argv[0];
        if (verb === 'list-panes') {
            return script.targetMissing
                ? { status: 1, stdout: '', stderr: "can't find window: missing" }
                : { status: 0, stdout: '%9\n', stderr: '' };
        }
        if (verb === 'new-window' || verb === 'split-window' || verb === 'new-session') {
            if (script.createFails) return { status: 1, stdout: '', stderr: script.createFails };
            return { status: 0, stdout: '%9\n', stderr: '' };
        }
        if (verb === 'has-session') {
            return { status: script.sessionExists ? 0 : 1, stdout: '', stderr: '' };
        }
        if (verb === 'display-message') {
            if (argv.includes('nosuch')) return { status: 1, stdout: '', stderr: "can't find session: nosuch" };
            // resolveTmuxSessionIdentity: the shipped `<id>|<name>` format.
            return { status: 0, stdout: '$5|operator\n', stderr: '' };
        }
        return { status: 0, stdout: '', stderr: '' };
    }

    function installMock(script: Script): void {
        mocked.spawnSync.mockImplementation((command: string, args: string[] = []) => {
            if (command === 'tmux') return tmuxFake(script, args);
            const joined = args.join(' ');
            if (command === 'sh' && args[0] === '-c') return { status: 0, stdout: 'bin/pi\n', stderr: '' };
            if (command === 'git') {
                gitCalls.push(args);
                if (joined === 'rev-parse --show-toplevel') return { status: 0, stdout: `${repoRoot}\n`, stderr: '' };
                if (joined === 'rev-parse --git-common-dir') return { status: 0, stdout: '.git\n', stderr: '' };
                // No pre-existing branch of this name: this launch creates and may delete it.
                if (args[0] === 'rev-parse' && args[1] === '--verify' && args[2] === 'xt/roll') {
                    return { status: 1, stdout: '', stderr: '' };
                }
                // `worktree add [-b <ref>] <path> <start>`: the path is the token after the
                // optional branch flag.
                if (args[0] === 'worktree' && args[1] === 'add') {
                    if (script.branchRace) {
                        return { status: 128, stdout: '', stderr: "fatal: a branch named 'xt/roll' already exists\n" };
                    }
                    addedWorktreePath = args[2] === '-b' ? args[4] ?? '' : args[2] ?? '';
                    fs.ensureDirSync(addedWorktreePath);
                    return { status: 0, stdout: '', stderr: '' };
                }
                if (script.branchRace && args[0] === 'branch' && args[1] === 'xt/roll') {
                    return { status: 128, stdout: '', stderr: "fatal: a branch named 'xt/roll' already exists\n" };
                }
            }
            // Anything the launcher runs that is not tmux, git, a shell, xt or bd is the
            // runtime: the one spawn this case makes throw.
            if (script.runtimeSpawnThrows && !['tmux', 'git', 'sh', 'xt', 'bd', 'node'].includes(command)) {
                throw new Error('runtime spawn exploded');
            }
            return { status: 0, stdout: '', stderr: '' };
        });
    }

    beforeEach(async () => {
        dir = path.join(await fs.realpath(os.tmpdir()), `xtroll-${process.pid}-${Date.now()}`);
        await fs.ensureDir(dir);
        home = path.join(dir, 'home');
        await fs.ensureDir(home);
        repoRoot = path.join(dir, 'repo');
        await fs.ensureDir(path.join(repoRoot, '.beads'));
        // The caller the issue is about: no tmux identity, no client.
        previousEnv = Object.fromEntries(savedEnvKeys.map((key) => [key, process.env[key]]));
        for (const key of savedEnvKeys) delete process.env[key];
        process.env.HOME = home;
        process.env.PI_AGENT_DIR = path.join(home, 'pi-agent');
        process.env.PI_CODING_AGENT_DIR = path.join(home, 'pi-agent');
        previousCwd = process.cwd();
        process.chdir(repoRoot);
        tmuxCalls = [];
        gitCalls = [];
        addedWorktreePath = '';
        stdoutChunks = [];
        stderrChunks = [];
        mocked.spawnSync.mockReset();
        mocked.ensureAgentsSkillsSymlink.mockReset();
        mocked.ensureAgentsSkillsSymlink.mockResolvedValue(undefined);
        vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => {
            stdoutChunks.push(String(chunk));
            return true;
        }) as never);
        vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string) => {
            stderrChunks.push(String(chunk));
            return true;
        }) as never);
        vi.spyOn(console, 'error').mockImplementation(((...args: unknown[]) => {
            stderrChunks.push(args.map(String).join(' '));
        }) as never);
        vi.spyOn(process, 'exit').mockImplementation(((code?: string | number | null) => {
            throw new Error(`exit:${code ?? 0}`);
        }) as never);
        vi.resetModules();
    });

    afterEach(async () => {
        process.chdir(previousCwd);
        for (const [key, value] of Object.entries(previousEnv)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        vi.restoreAllMocks();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    function gitVerbPairs(): string[] {
        return gitCalls.map((args) => args.slice(0, 2).join(' '));
    }

    function restoreStdoutTty(): () => void {
        const own = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
        Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
        return () => {
            if (own) Object.defineProperty(process.stdout, 'isTTY', own);
            else delete (process.stdout as { isTTY?: boolean }).isTTY;
        };
    }

    function switchArgv(): string[][] {
        return tmuxCalls.map((call) => call.argv).filter((argv) => argv.includes('switch-client'));
    }

    it('follows an interactive targeted launch on the launch socket (CORE-2843)', async () => {
        installMock({});
        process.env.TMUX = '/tmp/seat.sock,4242,0';
        // This test is the operator at a shell: no seat identity in the caller's environment,
        // because a dispatched caller never follows (placement v2).
        for (const key of ['SUBSTRATE_HOLDER', 'XTRM_AGENT_NAME', 'XTRM_SESSION_ID', 'XTRM_DISPATCHER_NAME']) delete process.env[key];
        const restore = restoreStdoutTty();
        try {
            const { launchWorktreeSession } = await import('../utils/worktree-session.js');
            await expect(launchWorktreeSession({
                runtime: 'pi',
                name: 'follow',
                prompt: 'echo hi',
                workers: true,
                session: 'operator',
            })).rejects.toThrow('exit:0');
        } finally {
            restore();
        }

        expect(switchArgv()).toEqual([
            ['-S', '/tmp/seat.sock', 'switch-client', '-t', 'operator'],
        ]);
        expect(tmuxCalls.map((call) => call.argv)).toContainEqual(['-S', '/tmp/seat.sock', 'select-window', '-t', '%9']);
        expect(tmuxCalls.map((call) => call.argv)).toContainEqual(['-S', '/tmp/seat.sock', 'select-pane', '-t', '%9']);
    });

    it('does not follow with --no-attach, --json or --no-follow (CORE-2843)', async () => {
        process.env.TMUX = '/tmp/seat.sock,4242,0';
        const restore = restoreStdoutTty();
        const cases: Array<{ name: string; options: Record<string, unknown> }> = [
            { name: 'noattach', options: { attach: false } },
            { name: 'json', options: { attach: false, json: true } },
            { name: 'nofollow', options: { follow: false } },
        ];
        try {
            const { launchWorktreeSession } = await import('../utils/worktree-session.js');
            for (const testCase of cases) {
                installMock({});
                tmuxCalls = [];
                stdoutChunks = [];
                await expect(launchWorktreeSession({
                    runtime: 'pi',
                    name: testCase.name,
                    prompt: 'echo hi',
                    workers: true,
                    session: 'operator',
                    ...testCase.options,
                } as never)).rejects.toThrow('exit:0');
                expect(switchArgv()).toEqual([]);
            }
        } finally {
            restore();
        }
    });

    it('a refused placement target creates no worktree and no branch', async () => {
        installMock({ targetMissing: true });
        const { launchWorktreeSession } = await import('../utils/worktree-session.js');

        await expect(launchWorktreeSession({
            runtime: 'pi',
            name: 'roll',
            prompt: 'echo hi',
            attach: false,
            json: true,
            pane: 'missing:0',
        })).rejects.toThrow('exit:1');

        expect(stderrChunks.join('')).toMatch(/does not exist on the tmux server at .+; nothing was created/);
        // Nothing was created, so nothing had to be taken back.
        expect(gitVerbPairs()).not.toContain('worktree add');
        expect(gitVerbPairs()).not.toContain('worktree remove');
        expect(gitVerbPairs()).not.toContain('branch -D');
        expect(tmuxCalls.filter((call) => ['new-window', 'split-window', 'new-session'].includes(call.argv[0] ?? ''))).toEqual([]);
        // The probe is the only tmux call: the target was refused before any mutation.
        expect(tmuxCalls.map((call) => call.argv[0])).toEqual(['list-panes']);
    });

    it('a branch that appears mid-launch under --json is reported as branch_exists', async () => {
        // CORE-2828: the launcher checks for the branch, then creates it. A branch that lands
        // in that window used to surface as a generic worktree failure, so a host caller
        // could not tell a branch collision from a broken git.
        installMock({ branchRace: true });
        const { launchWorktreeSession } = await import('../utils/worktree-session.js');

        await expect(launchWorktreeSession({
            runtime: 'pi',
            name: 'roll',
            prompt: 'echo hi',
            attach: false,
            json: true,
            newSession: true,
        })).rejects.toThrow('exit:1');

        expect(stdoutChunks).toHaveLength(1);
        const outcome = JSON.parse(stdoutChunks[0] ?? '');
        expect(outcome.schema_version).toBe('xtrm.command-outcome.v1');
        expect(outcome.status).toBe('rejected');
        expect(outcome.reason_code).toBe('branch_exists');
        expect(outcome.summary).toContain("a branch named 'xt/roll' already exists");
        expect(stderrChunks.join('')).toContain('Could not start branch xt/roll');
    });

    it('a pre-existing worktree path under --json emits one outcome with its reason code', async () => {
        installMock({});
        const { launchWorktreeSession } = await import('../utils/worktree-session.js');
        const stalePath = path.join(repoRoot, '.xtrm', 'worktrees', `${path.basename(repoRoot)}-xt-pi-roll`);
        await fs.ensureDir(stalePath);

        await expect(launchWorktreeSession({
            runtime: 'pi',
            name: 'roll',
            prompt: 'echo hi',
            attach: false,
            json: true,
            newSession: true,
        })).rejects.toThrow('exit:1');

        expect(stdoutChunks).toHaveLength(1);
        const outcome = JSON.parse(stdoutChunks[0] ?? '');
        expect(outcome.schema_version).toBe('xtrm.command-outcome.v1');
        expect(outcome.status).toBe('rejected');
        expect(outcome.reason_code).toBe('worktree_path_exists');
        expect(outcome.summary).toContain('Worktree path already exists');
        expect(outcome.runtime).toEqual({ name: 'pi', version: null });
        expect(outcome.authoritative_mutation.completed).toBe(false);
        expect(stderrChunks.join('')).toContain('Worktree path already exists');
        expect(gitVerbPairs()).not.toContain('worktree add');
        expect(gitVerbPairs()).not.toContain('worktree remove');
    });

    it('a failed window create removes the worktree and the branch this launch made', async () => {
        installMock({ createFails: 'no current client', sessionExists: true });
        const { launchWorktreeSession } = await import('../utils/worktree-session.js');

        await expect(launchWorktreeSession({
            runtime: 'pi',
            name: 'roll',
            prompt: 'echo hi',
            attach: false,
            json: true,
            window: true,
            session: 'operator',
        })).rejects.toThrow('exit:1');
        // eslint-disable-next-line no-console
        if (process.env.ROLL_DEBUG) console.log(JSON.stringify({ git: gitCalls.map((a) => a.join(' ')), tmux: tmuxCalls.map((c) => c.argv.join(' ')), err: stderrChunks.join('') }, null, 1));

        expect(stderrChunks.join('')).toContain('tmux placement failed: no current client');
        // CORE-2827 review: the rollback names what it took back.
        expect(stderrChunks.join('')).toContain('↩ rolled back: removed worktree');
        // One line says what went: the tree and the branch it created (CORE-2827 review).
        expect(stderrChunks.join('')).toContain(`↩ rolled back: removed worktree ${addedWorktreePath} and branch xt/roll`);
        expect(addedWorktreePath).not.toBe('');
        expect(gitCalls).toContainEqual(['worktree', 'remove', '--force', addedWorktreePath]);
        expect(gitCalls).toContainEqual(['branch', '-D', 'xt/roll']);
        // A --json launch answers in the same contract after a rollback as a pre-provisioning
        // refusal does, and the outcome names what went (CORE-2827 review).
        const outcome = JSON.parse(stdoutChunks.join('').trim());
        expect(outcome.status).toBe('rejected');
        expect(outcome.reason_code).toBe('launch_failed_after_provisioning');
        expect(outcome.summary).toContain('rolled back');
        expect(outcome.summary).toContain('branch xt/roll');
        expect(outcome.authoritative_mutation.completed).toBe(false);
    });

    it('a multi-line tmux stderr still produces a valid rejection summary', async () => {
        // tmux answers with two lines here; the summary is one line, so the newline is
        // replaced before the outcome is written (CORE-2827 review).
        installMock({ createFails: "can't find session: operator\nno current client" });
        const { launchWorktreeSession } = await import('../utils/worktree-session.js');

        await expect(launchWorktreeSession({
            runtime: 'pi',
            name: 'roll',
            prompt: 'echo hi',
            attach: false,
            json: true,
            window: true,
            session: 'operator',
        })).rejects.toThrow('exit:1');

        const outcome = JSON.parse(stdoutChunks.join('').trim());
        expect(outcome.status).toBe('rejected');
        expect(outcome.summary).toContain("can't find session: operator no current client");
        expect(outcome.summary).not.toMatch(/[\u0000-\u001f\u007f]/);
        expect(outcome.summary.length).toBeLessThanOrEqual(240);
    });

    it('a reused worktree survives the failure and only the pane is taken back', async () => {
        installMock({ createFails: 'no current client', sessionExists: true });
        const { launchWorktreeSession } = await import('../utils/worktree-session.js');
        // The launch continues in a tree it did not create: the operator's work lives there.
        const reusedPath = path.join(repoRoot, '.xtrm', 'worktrees', 'reused');
        await fs.ensureDir(reusedPath);

        await expect(launchWorktreeSession({
            runtime: 'pi',
            name: 'reused',
            prompt: 'echo hi',
            attach: false,
            json: true,
            window: true,
            session: 'operator',
            existingWorktree: { path: reusedPath, branch: 'xt/reused', slug: 'reused', dispatcher: {} },
        })).rejects.toThrow('exit:1');

        expect(stderrChunks.join('')).toContain('tmux placement failed: no current client');
        // Nothing was created in this tree and the create verb made no pane, so the rollback
        // has nothing to announce and says so by staying silent.
        expect(stderrChunks.join('')).not.toContain('removed worktree');
        expect(gitVerbPairs()).not.toContain('worktree remove');
        expect(gitVerbPairs()).not.toContain('branch -D');
        expect(fs.pathExistsSync(reusedPath)).toBe(true);
    });

    it('refuses an unknown --parent before the worktree exists (CORE-2827 review)', async () => {
        installMock({ sessionExists: false });
        const { launchWorktreeSession } = await import('../utils/worktree-session.js');

        await expect(launchWorktreeSession({
            runtime: 'pi',
            name: 'roll',
            prompt: 'echo hi',
            attach: false,
            json: true,
            newSession: true,
            parent: 'nosuch',
        })).rejects.toThrow('exit:1');

        expect(stderrChunks.join('')).toContain("--parent 'nosuch': tmux session not found");
        // Validated before provisioning, so there is nothing to take back: no worktree, no
        // branch, and no cleanup to announce (CORE-2827 review, structural fix).
        expect(gitCalls).not.toContainEqual(['branch', '-D', 'xt/roll']);
        expect(gitVerbPairs()).not.toContain('worktree add');
        expect(gitVerbPairs()).not.toContain('worktree remove');
        expect(stderrChunks.join('')).not.toContain('rolled back');
        // Refused before the create verb: no pane was made, so none is killed.
        expect(tmuxCalls.filter((call) => ['new-window', 'split-window', 'new-session'].includes(call.argv[0] ?? ''))).toEqual([]);
    });

    it('refuses an unresolvable caller pane after taking the worktree back (CORE-2827 review)', async () => {
        installMock({});
        // Inside tmux, so the seat is this pane — but $TMUX_PANE names nothing, so the pane
        // the launcher would write its options to cannot be resolved.
        process.env.TMUX = '/tmp/seat.sock,4242,0';
        delete process.env.TMUX_PANE;
        const { launchWorktreeSession } = await import('../utils/worktree-session.js');

        await expect(launchWorktreeSession({
            runtime: 'pi',
            name: 'roll',
            prompt: 'echo hi',
            attach: true,
        })).rejects.toThrow('exit:1');

        expect(stderrChunks.join('')).toContain('Could not resolve current pane id');
        expect(gitCalls).toContainEqual(['worktree', 'remove', '--force', addedWorktreePath]);
        expect(gitCalls).toContainEqual(['branch', '-D', 'xt/roll']);
    });

    it('refuses a taken session name after taking the worktree back (CORE-2827 review)', async () => {
        installMock({ sessionExists: true });
        const { launchWorktreeSession } = await import('../utils/worktree-session.js');

        await expect(launchWorktreeSession({
            runtime: 'pi',
            name: 'roll',
            prompt: 'echo hi',
            attach: false,
            json: true,
            newSession: true,
        })).rejects.toThrow('exit:1');

        expect(stderrChunks.join('')).toContain('Could not find a free session name variant');
        expect(gitCalls).toContainEqual(['worktree', 'remove', '--force', addedWorktreePath]);
        expect(gitCalls).toContainEqual(['branch', '-D', 'xt/roll']);
        expect(tmuxCalls.filter((call) => call.argv[0] === 'kill-session')).toEqual([]);
    });

    it('a current-pane launch that throws after the seat is live keeps the tree and the branch', async () => {
        // `xt pi --role Y` inside tmux runs in the caller's pane. The pane is the seat the
        // moment its options are written, so an error after that must not take the worktree
        // the agent is working in, and no signal handler may survive to do it later.
        installMock({ runtimeSpawnThrows: true });
        process.env.TMUX = '/tmp/seat.sock,4242,0';
        process.env.TMUX_PANE = '%9';
        // The test runner has its own signal listeners, so the launch must return the count to
        // its baseline, not to zero.
        const baseline = {
            SIGINT: process.listenerCount('SIGINT'),
            SIGTERM: process.listenerCount('SIGTERM'),
            SIGHUP: process.listenerCount('SIGHUP'),
        };
        const { launchWorktreeSession } = await import('../utils/worktree-session.js');

        await expect(launchWorktreeSession({
            runtime: 'pi',
            name: 'roll',
            prompt: 'echo hi',
            attach: true,
        })).rejects.toThrow('runtime spawn exploded');

        expect(gitVerbPairs()).not.toContain('worktree remove');
        expect(gitVerbPairs()).not.toContain('branch -D');
        expect(stderrChunks.join('')).not.toContain('rolled back');
        expect(addedWorktreePath).not.toBe('');
        expect(fs.pathExistsSync(addedWorktreePath)).toBe(true);
        // Disarmed before the runtime starts: a later Ctrl-C reaches the runtime.
        expect(process.listenerCount('SIGINT')).toBe(baseline.SIGINT);
        expect(process.listenerCount('SIGTERM')).toBe(baseline.SIGTERM);
        expect(process.listenerCount('SIGHUP')).toBe(baseline.SIGHUP);
    });

    it('a failed create never kills a session the launch did not create', async () => {
        installMock({ createFails: 'duplicate session: pi-roll' });
        const { launchWorktreeSession } = await import('../utils/worktree-session.js');

        await expect(launchWorktreeSession({
            runtime: 'pi',
            name: 'roll',
            prompt: 'echo hi',
            attach: false,
            newSession: true,
        })).rejects.toThrow('exit:1');

        expect(stderrChunks.join('')).toContain('tmux new-session failed: duplicate session: pi-roll');
        expect(gitCalls).toContainEqual(['branch', '-D', 'xt/roll']);
        // `new-session` never succeeded, so the cleanup must not kill a same-named session.
        expect(tmuxCalls.filter((call) => call.argv[0] === 'kill-session')).toEqual([]);
    });
});
