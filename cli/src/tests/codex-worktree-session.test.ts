import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { validate } from '@xtrm/contracts';

import { DISPATCHER_ENV_KEYS, attachDispatcherEnv } from '../core/dispatcher-identity.js';
import { resolveWorkerIssueRef } from '../commands/attach.js';
import type { CodexWorktreeSessionOptions } from '../utils/codex-worktree-session.js';

const mocked = vi.hoisted(() => ({ spawnSync: vi.fn() }));

vi.mock('node:child_process', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:child_process')>();
    return { ...actual, spawnSync: mocked.spawnSync };
});

const roots: string[] = [];
const originalCwd = process.cwd();

function exitByThrow(): ReturnType<typeof vi.spyOn> {
    return vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
        throw new Error(`exit:${code}`);
    }) as never);
}

beforeEach(() => {
    mocked.spawnSync.mockReset();
    // CORE-2528: a supervisor-launched session exports these; they must not decide a test.
    for (const key of ['SPECIALISTS_JOB_ID', 'XTRM_SUPERVISOR_LAUNCH', 'XTRM_SPECIALIST_DEFAULT']) delete process.env[key];
    for (const key of Object.keys(process.env)) {
        if (key === 'GIT_CONFIG_COUNT' || key.startsWith('GIT_CONFIG_KEY_') || key.startsWith('GIT_CONFIG_VALUE_')) delete process.env[key];
    }
});
afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.CODEX_HOME;
    process.chdir(originalCwd);
    for (const root of roots.splice(0)) fs.removeSync(root);
});

describe('Codex worktree launcher', () => {
    it('rejects a role-declared project-pack skill even with --issue (SEC-03)', async () => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xtrm-codex-issue-pack-'));
        roots.push(repoRoot);
        process.chdir(repoRoot);
        fs.ensureDirSync(path.join(repoRoot, '.xtrm', 'skills', 'infra', 'service-knowledge'));
        fs.writeFileSync(path.join(repoRoot, '.xtrm', 'skills', 'infra', 'service-knowledge', 'SKILL.md'), '# pack');

        mocked.spawnSync.mockImplementation((command: string, args: string[] = []) => {
            // CORE-2802: the launcher binds tmux to the caller's socket; the verb is args[0] again.
                        // CORE-2802 review (finding 5): the binding is asserted, never merely stripped.
            if (command === 'tmux' && args[0] === '-S') { expect(args[1]).toMatch(/^(?:\/|tmux-)/); args = args.slice(2); }
            const joined = args.join(' ');
            if (command === 'sh') return { status: 0, stdout: 'bin/codex\n', stderr: '' };
            if (command === 'git' && joined === 'rev-parse --show-toplevel') {
                return { status: 0, stdout: `${repoRoot}\n`, stderr: '' };
            }
            if (command === 'git' && joined === 'rev-parse --git-common-dir') {
                return { status: 0, stdout: '.git\n', stderr: '' };
            }
            if (command === 'git' && joined.startsWith('show-ref --verify')) {
                return { status: 1, stdout: '', stderr: '' };
            }
            if (command === 'sp' && args[0] === 'view') {
                return {
                    status: 0,
                    stdout: JSON.stringify({
                        specialist: {
                            metadata: { name: 'roller', version: '1.0.0', category: 'testing', description: 'd' },
                            execution: {
                                mode: 'tool', model: 'openai-codex/gpt-5.6-codex', timeout_ms: 0, stall_timeout_ms: 600000,
                                max_retries: 0, interactive: false, response_format: 'markdown', output_type: 'workflow',
                                permission_required: 'LOW', requires_worktree: true, bare: false, auto_commit: 'never',
                            },
                            prompt: { system: 'sys', task_template: 'task' },
                            skills: { paths: ['service-knowledge'] },
                        },
                    }),
                    stderr: '',
                };
            }
            if (command === 'sp' && args[0] === 'render-task') {
                return { status: 0, stdout: JSON.stringify({ ok: true, initial_prompt: 'body', prompt_hash: 'h', components: [] }), stderr: '' };
            }
            return { status: 0, stdout: '', stderr: '' };
        });

        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const exitSpy = exitByThrow();
        const { launchCodexWorktreeSession } = await import('../utils/codex-worktree-session.js');
        await expect(launchCodexWorktreeSession({
            name: 'issue-pack',
            role: 'roller',
            attach: false,
            json: true,
            yolo: false,
            issue: 'xtrm-lk07w.14',
        })).rejects.toThrow('exit:1');

        expect(errorSpy.mock.calls.flat().join(' ')).toContain('do not support');
        // Rejection happens before any worktree state exists.
        expect(mocked.spawnSync).not.toHaveBeenCalledWith('bd', expect.anything(), expect.anything());
        expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('rejects hook-trust bypass before any worktree mutation', async () => {
        const exitSpy = exitByThrow();
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { launchCodexWorktreeSession } = await import('../utils/codex-worktree-session.js');

        await expect(launchCodexWorktreeSession({
            name: 'unsafe',
            attach: false,
            json: true,
            yolo: true,
            passthrough: ['--dangerously-bypass-hook-trust'],
        })).rejects.toThrow('exit:1');

        expect(errorSpy.mock.calls.flat().join(' ')).toContain('persisted hook trust is required');
        expect(mocked.spawnSync).not.toHaveBeenCalledWith('bd', expect.anything(), expect.anything());
        expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('answers an invalid --layout under --json with one invalid_layout outcome (CORE-2851)', async () => {
        const stdout: string[] = [];
        const stderr: string[] = [];
        vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => { stdout.push(String(chunk)); return true; }) as never);
        vi.spyOn(console, 'error').mockImplementation(((message: string) => { stderr.push(String(message)); }) as never);
        const exitSpy = exitByThrow();
        const { launchCodexWorktreeSession } = await import('../utils/codex-worktree-session.js');

        await expect(launchCodexWorktreeSession({
            name: 'bad-layout',
            attach: false,
            json: true,
            yolo: true,
            layout: 'bad layout',
        })).rejects.toThrow('exit:1');

        const lines = stdout.join('').split('\n').filter(Boolean);
        expect(lines).toHaveLength(1);
        const outcome = JSON.parse(lines[0]);
        expect(validate('xtrm.command-outcome.v1', outcome)).toMatchObject({ valid: true, errors: [] });
        expect(outcome).toMatchObject({
            schema_version: 'xtrm.command-outcome.v1',
            status: 'rejected',
            reason_code: 'invalid_layout',
            runtime: { name: 'codex', version: null },
        });
        expect(outcome.summary).toContain("invalid tmux layout 'bad layout'");
        expect(stderr.join(' ')).toContain("invalid tmux layout 'bad layout'");
        expect(exitSpy).toHaveBeenCalledWith(1);
        // The refusal runs before the layout reaches placement or repository discovery.
        expect(mocked.spawnSync).not.toHaveBeenCalled();
    });

    it('keeps the red stderr refusal for a plain invalid --layout (CORE-2851)', async () => {
        const stdout: string[] = [];
        const stderr: string[] = [];
        vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => { stdout.push(String(chunk)); return true; }) as never);
        vi.spyOn(console, 'error').mockImplementation(((message: string) => { stderr.push(String(message)); }) as never);
        const exitSpy = exitByThrow();
        const { launchCodexWorktreeSession } = await import('../utils/codex-worktree-session.js');

        await expect(launchCodexWorktreeSession({
            name: 'bad-layout',
            attach: false,
            yolo: true,
            layout: 'bad layout',
        })).rejects.toThrow('exit:1');

        expect(stdout.join('')).toBe('');
        expect(stderr.join(' ')).toContain("invalid tmux layout 'bad layout'");
        expect(exitSpy).toHaveBeenCalledWith(1);
        expect(mocked.spawnSync).not.toHaveBeenCalled();
    });

    it('persists an explicit thread and emits one structured outcome', async () => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xtrm-codex-launch-'));
        roots.push(repoRoot);
        const codexHome = path.join(repoRoot, 'codex-home');
        const worktreePath = path.join(repoRoot, '.xtrm', 'worktrees', `${path.basename(repoRoot)}-xt-codex-demo`);
        process.env.CODEX_HOME = codexHome;
        process.chdir(repoRoot);
        fs.ensureDirSync(path.join(repoRoot, '.beads'));

        mocked.spawnSync.mockImplementation((command: string, args: string[] = []) => {
            // CORE-2802: the launcher binds tmux to the caller's socket; the verb is args[0] again.
                        // CORE-2802 review (finding 5): the binding is asserted, never merely stripped.
            if (command === 'tmux' && args[0] === '-S') { expect(args[1]).toMatch(/^(?:\/|tmux-)/); args = args.slice(2); }
            const joined = args.join(' ');
            if (command === 'sh') return { status: 0, stdout: 'bin/codex\n', stderr: '' };
            if (command === 'git' && joined === 'rev-parse --show-toplevel') {
                return { status: 0, stdout: `${repoRoot}\n`, stderr: '' };
            }
            if (command === 'git' && joined === 'rev-parse --git-common-dir') {
                return { status: 0, stdout: '.git\n', stderr: '' };
            }
            if (command === 'git' && joined === 'show-ref --verify --quiet refs/heads/xt/demo') {
                return { status: 1, stdout: '', stderr: '' };
            }
            if (command === 'bd' && args[0] === 'worktree') {
                fs.ensureDirSync(worktreePath);
                return { status: 0, stdout: '', stderr: '' };
            }
            if (command === 'tmux' && args[0] === 'has-session') return { status: 1, stdout: '', stderr: '' };
            if (command === 'tmux' && args[0] === 'wait-for' && args[1] === '-S') {
                const sessions = path.join(codexHome, 'sessions', '2026', '08', '02');
                fs.ensureDirSync(sessions);
                fs.writeFileSync(path.join(sessions, 'rollout.jsonl'), `${JSON.stringify({
                    type: 'session_meta',
                    payload: {
                        session_id: '019fc3bc-fb7a-7ae0-9536-125624bf726b',
                        id: '019fc3bc-fb7a-7ae0-9536-125624bf726b',
                        timestamp: new Date().toISOString(),
                        cwd: worktreePath,
                        cli_version: '0.146.0',
                    },
                })}\n`);
                return { status: 0, stdout: '', stderr: '' };
            }
            if (command === 'tmux' && args[0] === 'list-panes') return { status: 0, stdout: '%17\n', stderr: '' };
            if (command === 'tmux' && args[0] === 'list-sessions') return { status: 0, stdout: 'codex-demo|$42\n', stderr: '' };
            if (command === 'tmux' && args[0] === 'display-message') return { status: 0, stdout: '$42\n', stderr: '' };
            if (command === path.join(repoRoot, 'bin', 'codex') && args[0] === '--version') {
                return { status: 0, stdout: 'codex-cli 0.146.0\n', stderr: '' };
            }
            return { status: 0, stdout: '', stderr: '' };
        });

        const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
        const exitSpy = exitByThrow();
        const { launchCodexWorktreeSession } = await import('../utils/codex-worktree-session.js');
        await expect(launchCodexWorktreeSession({
            name: 'demo',
            prompt: 'inspect the launcher',
            attach: false,
            json: true,
            yolo: false,
        })).rejects.toThrow('exit:0');

        expect(stdoutSpy).toHaveBeenCalledTimes(1);
        const outcome = JSON.parse(String(stdoutSpy.mock.calls[0][0]));
        expect(outcome).toMatchObject({
            runtime: { name: 'codex', version: 'codex-cli 0.146.0' },
            identity: { thread_id: '019fc3bc-fb7a-7ae0-9536-125624bf726b' },
            safety_profile: { name: 'codex-workspace-write' },
        });
        expect(fs.readJsonSync(path.join(worktreePath, '.xtrm', 'session-meta.json'))).toMatchObject({
            runtime: 'codex',
            threadId: '019fc3bc-fb7a-7ae0-9536-125624bf726b',
            profileName: expect.stringMatching(/^xtrm-[0-9a-f]{16}$/),
            profilePath: expect.stringMatching(/\.config\.toml$/),
        });
        expect(mocked.spawnSync).toHaveBeenCalledWith(
            'tmux',
            expect.arrayContaining(['-e', 'XTMUX_AGENT_RUNTIME=codex']),
            expect.objectContaining({ stdio: 'pipe' }),
        );
        expect(mocked.spawnSync).toHaveBeenCalledWith(
            path.join(repoRoot, 'bin', 'codex'),
            ['--version'],
            expect.objectContaining({ cwd: worktreePath, stdio: 'pipe' }),
        );
        const payloadCall = mocked.spawnSync.mock.calls.find(([, args]) => args[0] === 'load-buffer');
        expect(JSON.parse(payloadCall?.[2]?.input as string)).toMatchObject({
            runtimeCmd: path.join(repoRoot, 'bin', 'codex'),
            runtimeArgs: expect.arrayContaining(['--profile']),
        });
        expect(exitSpy).toHaveBeenCalledWith(0);
    });

    it('--window opens a detached window in the caller session carrying the dispatcher identity (CORE-2390)', async () => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xtrm-codex-window-'));
        roots.push(repoRoot);
        const codexHome = path.join(repoRoot, 'codex-home');
        const homeRoot = path.join(repoRoot, 'home');
        const worktreePath = path.join(repoRoot, '.xtrm', 'worktrees', `${path.basename(repoRoot)}-xt-codex-win`);
        const saved = { HOME: process.env.HOME, TMUX: process.env.TMUX, TMUX_PANE: process.env.TMUX_PANE, SUBSTRATE_HOLDER: process.env.SUBSTRATE_HOLDER, XTRM_ROLE: process.env.XTRM_ROLE };
        process.env.CODEX_HOME = codexHome;
        process.env.HOME = homeRoot;
        process.env.TMUX = '/tmp/tmux-1000/default,1,0';
        process.env.TMUX_PANE = '%5';
        process.env.SUBSTRATE_HOLDER = 'coord-self';
        // CORE-2528: a reviewer-only host; the hand-set XTRM_ROLE must survive and
        // the transport must be exported for the reviewer App.
        fs.mkdirSync(path.join(homeRoot, '.xtrm', 'config'), { recursive: true });
        fs.writeFileSync(path.join(homeRoot, '.xtrm', 'config', 'identity-role-map.json'), JSON.stringify({
            version: 1, default: 'worker', specialists: { 'pr-reviewer': 'reviewer' },
            apps: { worker: 'xtrm-worker', reviewer: 'xtrm-reviewer', coordinator: 'xtrm-coord' },
        }));
        fs.mkdirSync(path.join(homeRoot, '.xtrm', 'identities', 'github-apps', 'xtrm-reviewer'), { recursive: true });
        fs.writeFileSync(
            path.join(homeRoot, '.xtrm', 'identities', 'github-apps', 'xtrm-reviewer', 'app.json'),
            JSON.stringify({ slug: 'xtrm-reviewer', appId: '12345', owner: 'xtrm-dev', installations: { 'xtrm-dev': '42' } }),
        );
        process.env.XTRM_ROLE = 'reviewer';
        fs.ensureDirSync(path.join(homeRoot, '.claude', 'sessions'));
        fs.writeJsonSync(path.join(homeRoot, '.claude', 'sessions', `${process.ppid}.json`), {
            pid: process.ppid, name: 'coord-1', messagingSocketPath: '/run/cc/77.sock',
        });
        process.chdir(repoRoot);

        let windowArgs: string[] = [];
        mocked.spawnSync.mockImplementation((command: string, args: string[] = []) => {
            // CORE-2802: the launcher binds tmux to the caller's socket; the verb is args[0] again.
                        // CORE-2802 review (finding 5): the binding is asserted, never merely stripped.
            if (command === 'tmux' && args[0] === '-S') { expect(args[1]).toMatch(/^(?:\/|tmux-)/); args = args.slice(2); }
            const joined = args.join(' ');
            if (command === 'sh') return { status: 0, stdout: 'bin/codex\n', stderr: '' };
            if (command === 'git' && joined === 'rev-parse --show-toplevel') return { status: 0, stdout: `${repoRoot}\n`, stderr: '' };
            if (command === 'git' && joined === 'rev-parse --git-common-dir') return { status: 0, stdout: '.git\n', stderr: '' };
            if (command === 'git' && joined.includes('remote get-url origin')) return { status: 0, stdout: 'https://github.com/xtrm-dev/core.git\n', stderr: '' };
            if (command === 'git' && joined.startsWith('show-ref --verify')) return { status: 1, stdout: '', stderr: '' };
            // CORE-2525: the operator email the launcher resolves for the child.
            if (command === 'git' && args[0] === 'config' && args[1] === '--get') return { status: 0, stdout: 'op@example.com\n', stderr: '' };
            if (command === 'git' && args[0] === 'worktree') {
                fs.ensureDirSync(worktreePath);
                return { status: 0, stdout: '', stderr: '' };
            }
            if (command === 'tmux' && args[0] === 'new-window') {
                windowArgs = [...args];
                return { status: 0, stdout: '%21\n', stderr: '' };
            }
            if (command === 'tmux' && args[0] === 'wait-for' && args[1] === '-S') {
                const sessions = path.join(codexHome, 'sessions', '2026', '10', '15');
                fs.ensureDirSync(sessions);
                fs.writeFileSync(path.join(sessions, 'rollout.jsonl'), `${JSON.stringify({
                    type: 'session_meta',
                    payload: { id: '019fc3bc-fb7a-7ae0-9536-125624bf726c', timestamp: new Date().toISOString(), cwd: worktreePath },
                })}\n`);
                return { status: 0, stdout: '', stderr: '' };
            }
            if (command === 'tmux' && args[0] === 'display-message') {
                return { status: 0, stdout: joined.includes('session_name') ? 'coord-sess\n' : '$42\n', stderr: '' };
            }
            return { status: 0, stdout: '', stderr: '' };
        });

        const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        exitByThrow();
        try {
            const { launchCodexWorktreeSession } = await import('../utils/codex-worktree-session.js');
            // CORE-2727: pin the one environment-dependent input, so the pane-unset
            // expectations below do not depend on this host's /proc entries.
            await expect(launchCodexWorktreeSession({
                name: 'win', attach: false, yolo: true, window: true,
                // CORE-2831: the caller's own SUBSTRATE_HOLDER is the declared dispatcher;
                // the live lookup enriches it from the ancestor's session record.
                dispatcherDeps: {
                    readEnviron: (pid: number) => (pid === process.ppid ? { SUBSTRATE_HOLDER: 'coord-self' } : null),
                },
            })).rejects.toThrow('exit:0');
        } finally {
            for (const [k, v] of Object.entries(saved)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        }

        expect(windowArgs.slice(0, 7)).toEqual(['new-window', '-d', '-P', '-F', '#{pane_id}', '-t', '$42:']);
        const env = Object.fromEntries(windowArgs.flatMap((a, i) => (windowArgs[i - 1] === '-e' ? [a.split(/=(.*)/s, 2)] : [])));
        // CORE-2524.4: a tmux-created pane inherits the server's PATH, so the
        // launcher forwards its own with the gh shim directory first.
        const shimDir = path.join(homeRoot, '.local', 'bin');
        const panePathValue = String(env.PATH ?? '');
        expect(panePathValue.startsWith(`${shimDir}${path.delimiter}`)).toBe(true);
        expect(panePathValue.split(path.delimiter).filter((entry: string) => entry === shimDir)).toHaveLength(1);
        expect(env).toMatchObject({
            SUBSTRATE_HOLDER: 'win',
            // CORE-2606: the visible review attribution reads the full worktree name.
            XTRM_AGENT_NAME: path.basename(worktreePath),
            // CORE-2525: the worker's own git identity rides the same -e block.
            GIT_AUTHOR_NAME: 'win',
            GIT_COMMITTER_NAME: 'win',
            GIT_AUTHOR_EMAIL: 'op@example.com',
            GIT_COMMITTER_EMAIL: 'op@example.com',
            XTRM_DISPATCHER_NAME: 'coord-1',
            XTRM_DISPATCHER_ADDRESS: 'uds:/run/cc/77.sock',
            XTRM_PARENT_PANE_ID: '%5',
            XTRM_PARENT_SESSION_ID: '$42',
            XTMUX_AGENT_RUNTIME: 'codex',
            // CORE-2528: the reviewer App identity and transport, when installed.
            XTRM_ROLE: 'reviewer',
            GIT_CONFIG_COUNT: '5',
        });
        expect(mocked.spawnSync.mock.calls.some(([c, a]) => c === 'tmux' && a?.[0] === 'new-session')).toBe(false);
        expect(stdoutSpy).toHaveBeenCalledWith('coord-sess:%21\n');

        // CORE-2727 (D7): a tmux `-e` cannot clear a key, so the Codex pane command
        // unsets every dispatcher key this launch carries no value for.
        const paneCommand = String(windowArgs[windowArgs.length - 1] ?? '');
        for (const key of DISPATCHER_ENV_KEYS) {
            const carried = String(env[key] ?? '').trim() !== '';
            if (carried) expect(paneCommand).not.toContain(`-u '${key}'`);
            else expect(paneCommand).toContain(`-u '${key}'`);
        }
        // CORE-2831: the caller's declared identity is stamped, never inferred only from
        // the tmux server environment.
        expect(env.XTRM_DISPATCHER_PARTICIPANT).toBe('coord-self');
        expect(paneCommand).not.toContain("-u 'XTRM_DISPATCHER_PARTICIPANT'");
    });

    // CORE-2802 (review finding 3): every codex change in this diff is pinned here. The
    // placement rule resolves the dispatcher's session from an identity the caller carries,
    // so `--window` no longer needs `$TMUX`; the window, the exported identity and the
    // printed `<session>:<pane>` all name the RESOLVED session, never the dead client one.
    function setPaneOption(calls: string[][], key: string): string | undefined {
        return calls.find((call) => call[0] === 'tmux' && call.includes('set-option') && call.includes(key))?.at(-1);
    }

    function codexWindowHarness(
        sessionAnswers: { pane?: string; name?: string },
        options: {
            launch?: Partial<CodexWorktreeSessionOptions>;
            listWindows?: string;
            listSessions?: string;
            placedPane?: string;
            createStatus?: number;
            exitCode?: number;
        } = {},
    ) {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xtrm-codex-place-'));
        roots.push(repoRoot);
        const codexHome = path.join(repoRoot, 'codex-home');
        const homeRoot = path.join(repoRoot, 'home');
        const worktreePath = path.join(repoRoot, '.xtrm', 'worktrees', `${path.basename(repoRoot)}-xt-codex-place`);
        process.env.CODEX_HOME = codexHome;
        process.env.HOME = homeRoot;
        fs.mkdirSync(path.join(homeRoot, '.xtrm', 'config'), { recursive: true });
        process.chdir(repoRoot);
        const calls: string[][] = [];
        const printed: string[] = [];
        const placedPane = options.placedPane ?? '%21';
        mocked.spawnSync.mockImplementation((command: string, args: string[] = []) => {
            // Record the RAW argv: the `-S` binding is part of what this test proves.
            calls.push([command, ...args]);
                        // CORE-2802 review (finding 5): the binding is asserted, never merely stripped.
            if (command === 'tmux' && args[0] === '-S') { expect(args[1]).toMatch(/^(?:\/|tmux-)/); args = args.slice(2); }
            const joined = args.join(' ');
            if (command === 'sh') return { status: 0, stdout: 'bin/codex\n', stderr: '' };
            if (command === 'git' && joined === 'rev-parse --show-toplevel') return { status: 0, stdout: `${repoRoot}\n`, stderr: '' };
            if (command === 'git' && joined === 'rev-parse --git-common-dir') return { status: 0, stdout: '.git\n', stderr: '' };
            if (command === 'git' && joined.includes('remote get-url origin')) return { status: 0, stdout: 'https://github.com/xtrm-dev/core.git\n', stderr: '' };
            if (command === 'git' && joined.startsWith('show-ref --verify')) return { status: 1, stdout: '', stderr: '' };
            if (command === 'git' && args[0] === 'config' && args[1] === '--get') return { status: 0, stdout: 'op@example.com\n', stderr: '' };
            if (command === 'git' && args[0] === 'worktree') { fs.ensureDirSync(worktreePath); return { status: 0, stdout: '', stderr: '' }; }
            if (command === 'tmux' && args[0] === 'has-session') return { status: 1, stdout: '', stderr: '' };
            if (command === 'tmux' && args[0] === 'new-window') return options.createStatus
                ? { status: options.createStatus, stdout: '', stderr: 'create failed\n' }
                : { status: 0, stdout: `${placedPane}\n`, stderr: '' };
            if (command === 'tmux' && args[0] === 'split-window') return options.createStatus
                ? { status: options.createStatus, stdout: '', stderr: 'create failed\n' }
                : { status: 0, stdout: `${placedPane}\n`, stderr: '' };
            if (command === 'tmux' && args[0] === 'new-session') return { status: 0, stdout: '', stderr: '' };
            if (command === 'tmux' && args[0] === 'list-windows') return { status: 0, stdout: `${options.listWindows ?? ''}\n`, stderr: '' };
            if (command === 'tmux' && args[0] === 'list-sessions') return { status: 0, stdout: `${options.listSessions ?? 'coord-sess|$42'}\n`, stderr: '' };
            if (command === 'tmux' && args[0] === 'list-panes') return { status: 0, stdout: `${placedPane}\n`, stderr: '' };
            if (command === 'tmux' && args[0] === 'wait-for' && args[1] === '-S') {
                const sessions = path.join(codexHome, 'sessions', '2026', '11', '29');
                fs.ensureDirSync(sessions);
                fs.writeFileSync(path.join(sessions, 'rollout.jsonl'), `${JSON.stringify({
                    type: 'session_meta',
                    payload: { id: '019fc3bc-fb7a-7ae0-9536-125624bf7270', timestamp: new Date().toISOString(), cwd: worktreePath },
                })}\n`);
                return { status: 0, stdout: '', stderr: '' };
            }
            if (command === 'tmux' && args[0] === 'display-message') {
                if (joined.includes('window_id')) return { status: 0, stdout: '@7\n', stderr: '' };
                return { status: 0, stdout: `${joined.includes('session_name') ? sessionAnswers.name ?? 'coord-sess' : sessionAnswers.pane ?? '$42'}\n`, stderr: '' };
            }
            return { status: 0, stdout: '', stderr: '' };
        });
        const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => { printed.push(String(chunk)); return true; }) as never);
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        exitByThrow();
        return {
            calls,
            printed,
            stdoutSpy,
            launch: async () => {
                const { launchCodexWorktreeSession } = await import('../utils/codex-worktree-session.js');
                await expect(launchCodexWorktreeSession({
                    name: 'place', attach: false, yolo: true, window: true,
                    dispatcherDeps: { readEnviron: () => null },
                    ...options.launch,
                })).rejects.toThrow(`exit:${options.exitCode ?? 0}`);
            },
        };
    }

    it('--window places the window in the resolved dispatcher session without $TMUX (CORE-2802)', async () => {
        const saved = { TMUX: process.env.TMUX, TMUX_PANE: process.env.TMUX_PANE, XTRM_SESSION_ID: process.env.XTRM_SESSION_ID, XTRM_SESSION_NAME: process.env.XTRM_SESSION_NAME, XTRM_SESSION_SOCKET: process.env.XTRM_SESSION_SOCKET, XTRM_PARENT_PANE_ID: process.env.XTRM_PARENT_PANE_ID, SUBSTRATE_HOLDER: process.env.SUBSTRATE_HOLDER };
        delete process.env.TMUX; // the worker shell of the issue: no client of its own
        delete process.env.XTRM_SESSION_NAME;
        delete process.env.XTRM_SESSION_ID;
        process.env.XTRM_SESSION_SOCKET = '/tmp/tmux-1000/coord';
        process.env.XTRM_PARENT_PANE_ID = '%5';
        process.env.SUBSTRATE_HOLDER = 'place';
        const h = codexWindowHarness({ pane: '$42', name: 'coord-sess' });
        try {
            await h.launch();
        } finally {
            for (const [k, v] of Object.entries(saved)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        }
        const windowCall = h.calls.find((call) => call.includes('new-window'));
        const verbAt = windowCall?.indexOf('new-window') ?? -1;
        expect(windowCall?.slice(verbAt, verbAt + 7)).toEqual(['new-window', '-d', '-P', '-F', '#{pane_id}', '-t', '$42:']);
        // Both decisions of the placement rule are bound to the socket the identity came
        // from: the identity probe and the verb that creates the pane.
        const bound = h.calls.filter((entry) => entry[0] === 'tmux' && entry[1] === '-S');
        expect(bound.every((call) => call[2] === '/tmp/tmux-1000/coord')).toBe(true);
        expect(bound.some((call) => call.includes('display-message') && call.includes('%5'))).toBe(true);
        expect(windowCall?.slice(1, 3)).toEqual(['-S', '/tmp/tmux-1000/coord']);
        // The printed handle names the resolved session, not a guessed one.
        expect(h.printed.join('')).toBe('coord-sess:%21\n');
    });

    // CORE-2802 review (finding 4): codex applies order 3 too. A caller with no identity of
    // its own still has a place to go when the launch config names the session — the same
    // answer `xt pi --window` and `xt claude --window` give.
    it('--window falls back to the configured session when the caller carries no identity (CORE-2802)', async () => {
        const saved: Record<string, string | undefined> = {};
        for (const key of ['TMUX', 'TMUX_PANE', 'XTRM_SESSION_ID', 'XTRM_SESSION_NAME', 'XTRM_SESSION_SOCKET', 'XTRM_PARENT_SESSION_ID', 'XTRM_PARENT_PANE_ID', 'XTRM_LAUNCH_CONFIG']) {
            saved[key] = process.env[key];
            delete process.env[key];
        }
        const h = codexWindowHarness({ pane: '$7', name: 'coord' });
        fs.writeFileSync(
            path.join(process.env.HOME!, '.xtrm', 'config', 'launch.json'),
            JSON.stringify({ version: 1, session: 'coord', placement: {} }),
        );
        try {
            await h.launch();
        } finally {
            for (const [k, v] of Object.entries(saved)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        }
        const windowCall = h.calls.find((call) => call.includes('new-window'));
        const verbAt = windowCall?.indexOf('new-window') ?? -1;
        expect(windowCall?.slice(verbAt, verbAt + 7)).toEqual(['new-window', '-d', '-P', '-F', '#{pane_id}', '-t', 'coord:']);
        // A configured session lives on the default server, so nothing is bound.
        expect(h.calls.some((call) => call[0] === 'tmux' && call[1] === '-S')).toBe(false);
        expect(h.printed.join('')).toBe('coord:%21\n');
    });

    it('--window refuses a caller with no session it can resolve (CORE-2802)', async () => {
        const saved = { TMUX: process.env.TMUX, TMUX_PANE: process.env.TMUX_PANE, XTRM_SESSION_ID: process.env.XTRM_SESSION_ID, XTRM_SESSION_NAME: process.env.XTRM_SESSION_NAME, XTRM_SESSION_SOCKET: process.env.XTRM_SESSION_SOCKET, XTRM_PARENT_PANE_ID: process.env.XTRM_PARENT_PANE_ID, SUBSTRATE_HOLDER: process.env.SUBSTRATE_HOLDER };
        for (const key of ['TMUX', 'TMUX_PANE', 'XTRM_SESSION_ID', 'XTRM_SESSION_NAME', 'XTRM_SESSION_SOCKET', 'XTRM_PARENT_PANE_ID']) delete process.env[key];
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xtrm-codex-nowhere-'));
        roots.push(repoRoot);
        const errors: string[] = [];
        vi.spyOn(console, 'error').mockImplementation(((...msg: string[]) => { errors.push(msg.flat().join(' ')); }) as never);
        exitByThrow();
        mocked.spawnSync.mockImplementation(() => ({ status: 0, stdout: '', stderr: '' }));
        try {
            const { launchCodexWorktreeSession } = await import('../utils/codex-worktree-session.js');
            await expect(launchCodexWorktreeSession({ name: 'nowhere', attach: false, yolo: true, window: true }))
                .rejects.toThrow(/exit:1|--window requires a tmux session/);
        } finally {
            for (const [k, v] of Object.entries(saved)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        }
        expect(errors.join(' ')).toContain('--window requires a tmux session');
    });

    it('--pane splits the requested target and emits the placed-pane outcome (CORE-2829)', async () => {
        const h = codexWindowHarness(
            { pane: '$42', name: 'operator' },
            { launch: { window: false, pane: 'operator:0', layout: 'main-vertical', json: true }, placedPane: '%31' },
        );
        await h.launch();

        const splitCall = h.calls.find((call) => call.includes('split-window'));
        const splitAt = splitCall?.indexOf('split-window') ?? -1;
        expect(splitCall?.slice(splitAt, splitAt + 8)).toEqual([
            'split-window', '-d', '-P', '-F', '#{pane_id}', '-t', 'operator:0', '-c',
        ]);
        expect(splitCall?.[splitAt + 8]).toContain('-xt-codex-place');
        expect(h.calls.some((call) => call[0] === 'tmux' && call.includes('select-layout') && call.includes('%31') && call.includes('main-vertical'))).toBe(true);
        expect(setPaneOption(h.calls, '@agent_parent_session')).toBe('$42');
        expect(setPaneOption(h.calls, '@agent_worktree')).toContain('-xt-codex-place');
        expect(setPaneOption(h.calls, '@agent_branch')).toBe('xt/place');

        const outcome = JSON.parse(h.printed.join(''));
        expect(outcome.identity).toMatchObject({ session_name: 'operator', tmux_session_id: '$42', pane_id: '%31' });
        expect(outcome.authoritative_mutation).toEqual({ completed: true, kind: 'interactive-session.pane-placed' });
        expect(outcome.side_effects).toEqual(expect.arrayContaining([
            { kind: 'tmux.pane.created', status: 'ok', id: '%31' },
        ]));
    });

    it('--pane create failure does not kill the hosting session (CORE-2829)', async () => {
        const h = codexWindowHarness(
            { pane: '$42', name: 'operator' },
            { launch: { window: false, pane: 'operator:0' }, createStatus: 1, exitCode: 1 },
        );
        await h.launch();

        expect(h.calls.some((call) => call[0] === 'tmux' && call.includes('kill-session'))).toBe(false);
    });

    it('follows the placed pane for an interactive targeted codex launch (CORE-2851)', async () => {
        const previousTmux = process.env.TMUX;
        process.env.TMUX = '/tmp/seat.sock,4242,0';
        // This test is the operator at a shell: no seat identity in the caller's environment,
        // because a dispatched caller never follows (placement v2).
        const dispatchIdentity = ['SUBSTRATE_HOLDER', 'XTRM_AGENT_NAME', 'XTRM_SESSION_ID', 'XTRM_DISPATCHER_NAME']
            .map(key => [key, process.env[key]] as const);
        for (const [key] of dispatchIdentity) delete process.env[key];
        const ownTty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
        Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
        try {
            const h = codexWindowHarness(
                { pane: '$42', name: 'operator' },
                { launch: { window: false, pane: 'operator:0', attach: true }, placedPane: '%31' },
            );
            await h.launch();

            const followCalls = h.calls.filter((call) => call[0] === 'tmux' && call.includes('switch-client'));
            expect(followCalls).toHaveLength(1);
            expect(followCalls[0]).toEqual(expect.arrayContaining(['-S', '/tmp/seat.sock', 'switch-client', '-t', 'operator']));
            expect(h.calls.some((call) => call[0] === 'tmux' && call.includes('select-window') && call.includes('%31'))).toBe(true);
            expect(h.calls.some((call) => call[0] === 'tmux' && call.includes('select-pane') && call.includes('%31'))).toBe(true);
        } finally {
            if (ownTty) Object.defineProperty(process.stdout, 'isTTY', ownTty);
            else delete (process.stdout as { isTTY?: boolean }).isTTY;
            if (previousTmux === undefined) delete process.env.TMUX;
            else process.env.TMUX = previousTmux;
            for (const [key, value] of dispatchIdentity) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
        }
    });

    it('does not follow for --no-attach, --json, --no-follow or a non-TTY (CORE-2851)', async () => {
        const previousTmux = process.env.TMUX;
        process.env.TMUX = '/tmp/seat.sock,4242,0';
        const ownTty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
        const cases: Array<{ name: string; launch: Partial<CodexWorktreeSessionOptions>; tty: boolean }> = [
            { name: 'noattach', launch: { attach: false }, tty: true },
            { name: 'json', launch: { attach: false, json: true }, tty: true },
            { name: 'nofollow', launch: { attach: true, follow: false }, tty: true },
            { name: 'nontty', launch: { attach: true }, tty: false },
        ];
        try {
            for (const testCase of cases) {
                Object.defineProperty(process.stdout, 'isTTY', { value: testCase.tty, configurable: true });
                const h = codexWindowHarness(
                    { pane: '$42', name: 'operator' },
                    { launch: { window: false, pane: 'operator:0', ...testCase.launch }, placedPane: '%32' },
                );
                await h.launch();
                expect(h.calls.filter((call) => call[0] === 'tmux' && call.includes('switch-client')), testCase.name).toHaveLength(0);
            }
        } finally {
            if (ownTty) Object.defineProperty(process.stdout, 'isTTY', ownTty);
            else delete (process.stdout as { isTTY?: boolean }).isTTY;
            if (previousTmux === undefined) delete process.env.TMUX;
            else process.env.TMUX = previousTmux;
        }
    });

    it('--window --session opens the window in the named session (CORE-2829)', async () => {
        const h = codexWindowHarness(
            { pane: '$42', name: 'operator' },
            { launch: { window: true, session: 'operator', layout: 'even-horizontal', json: true }, placedPane: '%41' },
        );
        await h.launch();

        const windowCall = h.calls.find((call) => call.includes('new-window'));
        const windowAt = windowCall?.indexOf('new-window') ?? -1;
        expect(windowCall?.slice(windowAt, windowAt + 7)).toEqual(['new-window', '-d', '-P', '-F', '#{pane_id}', '-t', 'operator:']);
        expect(h.calls.some((call) => call[0] === 'tmux' && call.includes('select-layout') && call.includes('%41') && call.includes('even-horizontal'))).toBe(true);
        expect(setPaneOption(h.calls, '@agent_parent_session')).toBe('$42');
        expect(setPaneOption(h.calls, '@agent_worktree')).toContain('-xt-codex-place');
        expect(setPaneOption(h.calls, '@agent_branch')).toBe('xt/place');

        const outcome = JSON.parse(h.printed.join(''));
        expect(outcome.identity).toMatchObject({ session_name: 'operator', tmux_session_id: '$42', pane_id: '%41' });
        expect(outcome.authoritative_mutation).toEqual({ completed: true, kind: 'interactive-session.window-created' });
        expect(outcome.side_effects).toEqual(expect.arrayContaining([
            { kind: 'tmux.window.created', status: 'ok', id: '@7' },
        ]));
    });

    it('--workers fills an existing workers window (CORE-2829)', async () => {
        const h = codexWindowHarness(
            { pane: '$42', name: 'operator' },
            { launch: { window: false, workers: true, session: 'operator', json: true }, listWindows: '@3|workers|1', placedPane: '%51' },
        );
        await h.launch();

        const splitCall = h.calls.find((call) => call.includes('split-window'));
        const splitAt = splitCall?.indexOf('split-window') ?? -1;
        expect(splitCall?.slice(splitAt, splitAt + 7)).toEqual(['split-window', '-d', '-P', '-F', '#{pane_id}', '-t', '@3']);
        expect(setPaneOption(h.calls, '@agent_parent_session')).toBe('$42');
        expect(setPaneOption(h.calls, '@agent_worktree')).toContain('-xt-codex-place');
        expect(setPaneOption(h.calls, '@agent_branch')).toBe('xt/place');

        const outcome = JSON.parse(h.printed.join(''));
        expect(outcome.identity).toMatchObject({ session_name: 'operator', tmux_session_id: '$42', pane_id: '%51' });
        expect(outcome.authoritative_mutation).toEqual({ completed: true, kind: 'interactive-session.pane-placed' });
        expect(outcome.side_effects).toEqual(expect.arrayContaining([
            { kind: 'tmux.pane.created', status: 'ok', id: '%51' },
        ]));
    });

    it('--workers opens a fresh workers window when none has room (CORE-2829)', async () => {
        const h = codexWindowHarness(
            { pane: '$42', name: 'operator' },
            { launch: { window: false, workers: true, session: 'operator', json: true }, listWindows: '@3|main|1', placedPane: '%52' },
        );
        await h.launch();

        const windowCall = h.calls.find((call) => call.includes('new-window'));
        const windowAt = windowCall?.indexOf('new-window') ?? -1;
        expect(windowCall?.slice(windowAt, windowAt + 9)).toEqual([
            'new-window', '-d', '-P', '-F', '#{pane_id}', '-t', 'operator:', '-n', 'workers',
        ]);

        const outcome = JSON.parse(h.printed.join(''));
        expect(outcome.identity).toMatchObject({ session_name: 'operator', tmux_session_id: '$42', pane_id: '%52' });
        expect(outcome.authoritative_mutation).toEqual({ completed: true, kind: 'interactive-session.window-created' });
        expect(outcome.side_effects).toEqual(expect.arrayContaining([
            { kind: 'tmux.window.created', status: 'ok', id: '@7' },
        ]));
    });

    it('--new-session creates the named detached session and emits the session outcome (CORE-2829)', async () => {
        const h = codexWindowHarness(
            { pane: '$42', name: 'codex-place' },
            { launch: { window: false, newSession: true, json: true }, listSessions: 'codex-place|$42' },
        );
        await h.launch();

        const newSessionCall = h.calls.find((call) => call.includes('new-session'));
        const sessionAt = newSessionCall?.indexOf('new-session') ?? -1;
        expect(newSessionCall?.slice(sessionAt, sessionAt + 5)).toEqual(['new-session', '-d', '-s', 'codex-place', '-c']);

        const outcome = JSON.parse(h.printed.join(''));
        expect(outcome.identity).toMatchObject({ session_name: 'codex-place', tmux_session_id: '$42', pane_id: '%21' });
        expect(outcome.authoritative_mutation).toEqual({ completed: true, kind: 'interactive-session.created' });
        expect(outcome.side_effects).toEqual(expect.arrayContaining([
            { kind: 'tmux.session.created', status: 'ok', id: '$42' },
        ]));
    });

    it('refuses an invalid role name before creating a worktree (CORE-2528)', async () => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xtrm-codex-role-'));
        roots.push(repoRoot);
        const saved = { HOME: process.env.HOME };
        process.env.HOME = path.join(repoRoot, 'home');
        process.chdir(repoRoot);
        let worktreeAdds = 0;
        mocked.spawnSync.mockImplementation((command: string, args: string[] = []) => {
            // CORE-2802: the launcher binds tmux to the caller's socket; the verb is args[0] again.
                        // CORE-2802 review (finding 5): the binding is asserted, never merely stripped.
            if (command === 'tmux' && args[0] === '-S') { expect(args[1]).toMatch(/^(?:\/|tmux-)/); args = args.slice(2); }
            const joined = args.join(' ');
            if (command === 'sh') return { status: 0, stdout: 'bin/codex\n', stderr: '' };
            if (command === 'git' && joined === 'rev-parse --show-toplevel') return { status: 0, stdout: `${repoRoot}\n`, stderr: '' };
            if (command === 'git' && joined === 'rev-parse --git-common-dir') return { status: 0, stdout: '.git\n', stderr: '' };
            if (command === 'git' && joined.includes('remote get-url origin')) return { status: 0, stdout: 'https://github.com/xtrm-dev/core.git\n', stderr: '' };
            if (command === 'git' && joined.startsWith('show-ref --verify')) return { status: 1, stdout: '', stderr: '' };
            if (command === 'git' && args[0] === 'worktree' && args[1] === 'add') { worktreeAdds += 1; return { status: 0, stdout: '', stderr: '' }; }
            return { status: 0, stdout: '', stderr: '' };
        });
        exitByThrow();
        const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            const { launchCodexWorktreeSession } = await import('../utils/codex-worktree-session.js');
            await expect(launchCodexWorktreeSession({ name: 'bad', role: '../evil', attach: false, yolo: true })).rejects.toThrow('exit:1');
        } finally {
            for (const [k, v] of Object.entries(saved)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        }
        const said = [
            ...stderr.mock.calls.map(([line]) => String(line)),
            ...consoleError.mock.calls.map(([line]) => String(line)),
        ].join('');
        stderr.mockRestore();
        consoleError.mockRestore();
        expect(said).toMatch(/not a valid role or specialist name/);
        expect(worktreeAdds).toBe(0);
    });

    it('prints the identity note on the codex path when a role cannot export (CORE-2528)', async () => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xtrm-codex-note-'));
        roots.push(repoRoot);
        const homeRoot = path.join(repoRoot, 'home');
        const worktreePath = path.join(repoRoot, '.xtrm', 'worktrees', `${path.basename(repoRoot)}-xt-codex-note`);
        const saved = { HOME: process.env.HOME, TMUX: process.env.TMUX, TMUX_PANE: process.env.TMUX_PANE, XTRM_ROLE: process.env.XTRM_ROLE };
        process.env.HOME = homeRoot;
        process.env.TMUX = '/tmp/tmux-1000/default,1,0';
        process.env.TMUX_PANE = '%5';
        process.env.XTRM_ROLE = 'worker';
        fs.mkdirSync(path.join(homeRoot, '.xtrm', 'config'), { recursive: true });
        fs.writeFileSync(path.join(homeRoot, '.xtrm', 'config', 'identity-role-map.json'), JSON.stringify({
            version: 1, default: 'worker', specialists: {}, apps: { worker: 'xtrm-worker', reviewer: 'xtrm-reviewer', coordinator: 'xtrm-coord' },
        }));
        process.chdir(repoRoot);
        mocked.spawnSync.mockImplementation((command: string, args: string[] = []) => {
            // CORE-2802: the launcher binds tmux to the caller's socket; the verb is args[0] again.
                        // CORE-2802 review (finding 5): the binding is asserted, never merely stripped.
            if (command === 'tmux' && args[0] === '-S') { expect(args[1]).toMatch(/^(?:\/|tmux-)/); args = args.slice(2); }
            const joined = args.join(' ');
            if (command === 'sh') return { status: 0, stdout: 'bin/codex\n', stderr: '' };
            if (command === 'git' && joined === 'rev-parse --show-toplevel') return { status: 0, stdout: `${repoRoot}\n`, stderr: '' };
            if (command === 'git' && joined === 'rev-parse --git-common-dir') return { status: 0, stdout: '.git\n', stderr: '' };
            if (command === 'git' && joined.startsWith('show-ref --verify')) return { status: 1, stdout: '', stderr: '' };
            if (command === 'git' && joined.includes('remote get-url origin')) return { status: 0, stdout: 'https://github.com/xtrm-dev/core.git\n', stderr: '' };
            if (command === 'git' && args[0] === 'fetch') return { status: 0, stdout: '', stderr: '' };
            if (command === 'git' && args[0] === 'worktree') { fs.ensureDirSync(worktreePath); return { status: 0, stdout: '', stderr: '' }; }
            if (command === 'tmux' && args[0] === 'new-window') return { status: 0, stdout: '%21\n', stderr: '' };
            if (command === 'tmux' && args[0] === 'display-message') return { status: 0, stdout: joined.includes('session_name') ? 's\n' : '$42\n', stderr: '' };
            if (command === 'tmux' && args[0] === 'wait-for') return { status: 1, stdout: '', stderr: '' };
            return { status: 0, stdout: '', stderr: '' };
        });
        exitByThrow();
        const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
        const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
        const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        try {
            const { launchCodexWorktreeSession } = await import('../utils/codex-worktree-session.js');
            await expect(launchCodexWorktreeSession({ name: 'note', attach: false, yolo: true, window: true })).rejects.toThrow();
        } finally {
            for (const [k, v] of Object.entries(saved)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        }
        const said = stderr.mock.calls.map(([line]) => String(line)).join('');
        stderr.mockRestore();
        stdoutSpy.mockRestore();
        consoleLog.mockRestore();
        expect(said).toMatch(/no xtrm-worker App is configured/);
    });

    it('removes the worktree and branch after a post-creation tmux failure', async () => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xtrm-codex-cleanup-'));
        roots.push(repoRoot);
        const worktreePath = path.join(repoRoot, '.xtrm', 'worktrees', `${path.basename(repoRoot)}-xt-codex-fail`);
        const codexHome = path.join(repoRoot, 'codex-home');
        process.env.CODEX_HOME = codexHome;
        process.chdir(repoRoot);

        mocked.spawnSync.mockImplementation((command: string, args: string[] = []) => {
            // CORE-2802: the launcher binds tmux to the caller's socket; the verb is args[0] again.
                        // CORE-2802 review (finding 5): the binding is asserted, never merely stripped.
            if (command === 'tmux' && args[0] === '-S') { expect(args[1]).toMatch(/^(?:\/|tmux-)/); args = args.slice(2); }
            const joined = args.join(' ');
            if (command === 'sh') return { status: 0, stdout: '/opt/xtrm/bin/codex\n', stderr: '' };
            if (command === 'git' && joined === 'rev-parse --show-toplevel') return { status: 0, stdout: `${repoRoot}\n`, stderr: '' };
            if (command === 'git' && joined === 'rev-parse --git-common-dir') return { status: 0, stdout: '.git\n', stderr: '' };
            if (command === 'git' && joined === 'show-ref --verify --quiet refs/heads/xt/fail') {
                return { status: 1, stdout: '', stderr: '' };
            }
            if (command === 'bd' && args[0] === 'worktree') {
                fs.ensureDirSync(worktreePath);
                return { status: 0, stdout: '', stderr: '' };
            }
            if (command === 'tmux' && args[0] === 'has-session') return { status: 1, stdout: '', stderr: '' };
            if (command === 'tmux' && args[0] === 'new-session') return { status: 1, stdout: '', stderr: 'launch failed' };
            return { status: 0, stdout: '', stderr: '' };
        });

        exitByThrow();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { launchCodexWorktreeSession } = await import('../utils/codex-worktree-session.js');
        await expect(launchCodexWorktreeSession({
            name: 'fail',
            attach: false,
            json: true,
            yolo: true,
        })).rejects.toThrow('exit:1');

        expect(mocked.spawnSync).toHaveBeenCalledWith(
            'git', ['worktree', 'remove', '--force', worktreePath], expect.objectContaining({ cwd: repoRoot }),
        );
        expect(mocked.spawnSync).toHaveBeenCalledWith(
            'git', ['branch', '-D', 'xt/fail'], expect.objectContaining({ cwd: repoRoot }),
        );
        expect(mocked.spawnSync).toHaveBeenCalledWith(
            'tmux', ['delete-buffer', '-b', expect.stringMatching(/^xtrm-codex-[0-9a-f]{32}$/)],
            expect.objectContaining({ stdio: 'ignore' }),
        );
        expect(fs.existsSync(codexHome)
            ? fs.readdirSync(codexHome).filter((name) => name.startsWith('xtrm-'))
            : []).toEqual([]);
    });

    it('rejects a pre-existing branch before any worktree mutation', async () => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xtrm-codex-existing-'));
        roots.push(repoRoot);
        process.chdir(repoRoot);

        mocked.spawnSync.mockImplementation((command: string, args: string[] = []) => {
            // CORE-2802: the launcher binds tmux to the caller's socket; the verb is args[0] again.
                        // CORE-2802 review (finding 5): the binding is asserted, never merely stripped.
            if (command === 'tmux' && args[0] === '-S') { expect(args[1]).toMatch(/^(?:\/|tmux-)/); args = args.slice(2); }
            const joined = args.join(' ');
            if (command === 'sh') return { status: 0, stdout: '/opt/xtrm/bin/codex\n', stderr: '' };
            if (command === 'git' && joined === 'rev-parse --show-toplevel') return { status: 0, stdout: `${repoRoot}\n`, stderr: '' };
            if (command === 'git' && joined === 'rev-parse --git-common-dir') return { status: 0, stdout: '.git\n', stderr: '' };
            if (command === 'git' && joined === 'check-ref-format --branch xt/existing') {
                return { status: 0, stdout: '', stderr: '' };
            }
            if (command === 'git' && joined === 'show-ref --verify --quiet refs/heads/xt/existing') {
                return { status: 0, stdout: '', stderr: '' };
            }
            return { status: 1, stdout: '', stderr: '' };
        });

        exitByThrow();
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
        const { launchCodexWorktreeSession } = await import('../utils/codex-worktree-session.js');
        await expect(launchCodexWorktreeSession({
            name: 'existing',
            attach: false,
            json: true,
            yolo: true,
        })).rejects.toThrow('exit:1');

        expect(errorSpy.mock.calls.flat().join(' ')).toContain('Worktree branch already exists: xt/existing');
        expect(stdoutSpy).toHaveBeenCalledTimes(1);
        const outcome = JSON.parse(String(stdoutSpy.mock.calls[0]?.[0]));
        expect(outcome.schema_version).toBe('xtrm.command-outcome.v1');
        expect(outcome.status).toBe('rejected');
        expect(outcome.reason_code).toBe('branch_exists');
        expect(outcome.summary).toContain('Worktree branch already exists: xt/existing');
        expect(outcome.runtime).toEqual({ name: 'codex', version: null });
        expect(mocked.spawnSync).not.toHaveBeenCalledWith('bd', expect.anything(), expect.anything());
        expect(mocked.spawnSync).not.toHaveBeenCalledWith(
            'git', expect.arrayContaining(['worktree', 'add']), expect.anything(),
        );
    });

    it('rejects a pre-existing worktree path with one JSON outcome under --json', async () => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xtrm-codex-path-'));
        roots.push(repoRoot);
        process.chdir(repoRoot);
        const worktreePath = path.join(repoRoot, '.xtrm', 'worktrees', `${path.basename(repoRoot)}-xt-codex-existing`);
        fs.ensureDirSync(worktreePath);

        mocked.spawnSync.mockImplementation((command: string, args: string[] = []) => {
            if (command === 'tmux' && args[0] === '-S') { expect(args[1]).toMatch(/^(?:\/|tmux-)/); args = args.slice(2); }
            const joined = args.join(' ');
            if (command === 'sh') return { status: 0, stdout: '/opt/xtrm/bin/codex\n', stderr: '' };
            if (command === 'git' && joined === 'rev-parse --show-toplevel') return { status: 0, stdout: `${repoRoot}\n`, stderr: '' };
            if (command === 'git' && joined === 'rev-parse --git-common-dir') return { status: 0, stdout: '.git\n', stderr: '' };
            if (command === 'git' && joined === 'check-ref-format --branch xt/existing') return { status: 0, stdout: '', stderr: '' };
            if (command === 'git' && joined === 'show-ref --verify --quiet refs/heads/xt/existing') return { status: 1, stdout: '', stderr: '' };
            return { status: 1, stdout: '', stderr: '' };
        });

        exitByThrow();
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
        const { launchCodexWorktreeSession } = await import('../utils/codex-worktree-session.js');
        await expect(launchCodexWorktreeSession({
            name: 'existing',
            attach: false,
            json: true,
            yolo: true,
        })).rejects.toThrow('exit:1');

        expect(errorSpy.mock.calls.flat().join(' ')).toContain('Worktree path already exists:');
        expect(stdoutSpy).toHaveBeenCalledTimes(1);
        const outcome = JSON.parse(String(stdoutSpy.mock.calls[0]?.[0]));
        expect(outcome.schema_version).toBe('xtrm.command-outcome.v1');
        expect(outcome.status).toBe('rejected');
        expect(outcome.reason_code).toBe('worktree_path_exists');
        expect(outcome.summary).toContain('Worktree path already exists:');
        expect(outcome.runtime).toEqual({ name: 'codex', version: null });
        expect(mocked.spawnSync).not.toHaveBeenCalledWith('git', expect.arrayContaining(['worktree', 'add']), expect.anything());
    });

    it('cleans partial state from a failed git worktree creation before bd fallback', async () => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xtrm-codex-partial-'));
        roots.push(repoRoot);
        const worktreePath = path.join(repoRoot, '.xtrm', 'worktrees', `${path.basename(repoRoot)}-xt-codex-partial`);
        process.chdir(repoRoot);
        let branchChecks = 0;

        mocked.spawnSync.mockImplementation((command: string, args: string[] = []) => {
            // CORE-2802: the launcher binds tmux to the caller's socket; the verb is args[0] again.
                        // CORE-2802 review (finding 5): the binding is asserted, never merely stripped.
            if (command === 'tmux' && args[0] === '-S') { expect(args[1]).toMatch(/^(?:\/|tmux-)/); args = args.slice(2); }
            const joined = args.join(' ');
            if (command === 'sh') return { status: 0, stdout: '/opt/xtrm/bin/codex\n', stderr: '' };
            if (command === 'git' && joined === 'rev-parse --show-toplevel') return { status: 0, stdout: `${repoRoot}\n`, stderr: '' };
            if (command === 'git' && joined === 'rev-parse --git-common-dir') return { status: 0, stdout: '.git\n', stderr: '' };
            if (command === 'git' && joined === 'check-ref-format --branch xt/partial') return { status: 0, stdout: '', stderr: '' };
            if (command === 'git' && joined === 'show-ref --verify --quiet refs/heads/xt/partial') {
                branchChecks += 1;
                return { status: branchChecks === 1 ? 1 : 0, stdout: '', stderr: '' };
            }
            if (command === 'tmux' && args[0] === 'has-session') return { status: 1, stdout: '', stderr: '' };
            if (command === 'git' && args[0] === 'worktree' && args[1] === 'add') {
                fs.ensureDirSync(worktreePath);
                return { status: 1, stdout: '', stderr: 'partial failure' };
            }
            if (command === 'bd' && args[0] === 'worktree') {
                return { status: 0, stdout: '', stderr: '' };
            }
            return { status: 0, stdout: '', stderr: '' };
        });

        exitByThrow();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { launchCodexWorktreeSession } = await import('../utils/codex-worktree-session.js');
        await expect(launchCodexWorktreeSession({
            name: 'partial',
            attach: false,
            json: true,
            yolo: true,
        })).rejects.toThrow('exit:1');

        expect(mocked.spawnSync).toHaveBeenCalledWith(
            'git', ['worktree', 'remove', '--force', worktreePath], expect.objectContaining({ cwd: repoRoot }),
        );
        expect(mocked.spawnSync).toHaveBeenCalledWith(
            'git', ['branch', '-D', 'xt/partial'], expect.objectContaining({ cwd: repoRoot }),
        );
        // Fail-closed: partial state never reaches the bd fallback.
        expect(mocked.spawnSync).not.toHaveBeenCalledWith(
            'bd', expect.arrayContaining(['worktree', 'create']), expect.anything(),
        );
    });

    it('falls back to bd worktree create when git worktree add fails cleanly', async () => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xtrm-codex-gitfail-'));
        roots.push(repoRoot);
        const worktreePath = path.join(repoRoot, '.xtrm', 'worktrees', `${path.basename(repoRoot)}-xt-codex-gitfail`);
        const codexHome = path.join(repoRoot, 'codex-home');
        process.env.CODEX_HOME = codexHome;
        process.chdir(repoRoot);

        mocked.spawnSync.mockImplementation((command: string, args: string[] = []) => {
            // CORE-2802: the launcher binds tmux to the caller's socket; the verb is args[0] again.
                        // CORE-2802 review (finding 5): the binding is asserted, never merely stripped.
            if (command === 'tmux' && args[0] === '-S') { expect(args[1]).toMatch(/^(?:\/|tmux-)/); args = args.slice(2); }
            const joined = args.join(' ');
            if (command === 'sh') return { status: 0, stdout: '/opt/xtrm/bin/codex\n', stderr: '' };
            if (command === 'git' && joined === 'rev-parse --show-toplevel') return { status: 0, stdout: `${repoRoot}\n`, stderr: '' };
            if (command === 'git' && joined === 'rev-parse --git-common-dir') return { status: 0, stdout: '.git\n', stderr: '' };
            if (command === 'git' && joined === 'check-ref-format --branch xt/gitfail') return { status: 0, stdout: '', stderr: '' };
            if (command === 'git' && joined.startsWith('show-ref --verify')) {
                return { status: 1, stdout: '', stderr: '' };
            }
            if (command === 'tmux' && args[0] === 'has-session') return { status: 1, stdout: '', stderr: '' };
            if (command === 'git' && args[0] === 'worktree' && args[1] === 'add') {
                return { status: 1, stdout: '', stderr: 'git add unavailable' };
            }
            if (command === 'bd' && args[0] === 'worktree') {
                fs.ensureDirSync(worktreePath);
                return { status: 0, stdout: '', stderr: '' };
            }
            if (command === 'tmux' && args[0] === 'new-session') return { status: 1, stdout: '', stderr: 'stop here' };
            return { status: 0, stdout: '', stderr: '' };
        });

        exitByThrow();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { launchCodexWorktreeSession } = await import('../utils/codex-worktree-session.js');
        await expect(launchCodexWorktreeSession({
            name: 'gitfail',
            attach: false,
            json: true,
            yolo: true,
        })).rejects.toThrow('exit:1');

        // git-first attempted, then bd fallback created the worktree (later
        // tmux failure proves creation succeeded and triggered cleanup).
        expect(mocked.spawnSync).toHaveBeenCalledWith(
            'git', expect.arrayContaining(['worktree', 'add']), expect.anything(),
        );
        expect(mocked.spawnSync).toHaveBeenCalledWith(
            'bd', expect.arrayContaining(['worktree', 'create']), expect.anything(),
        );
        expect(mocked.spawnSync).toHaveBeenCalledWith(
            'git', ['worktree', 'remove', '--force', worktreePath], expect.objectContaining({ cwd: repoRoot }),
        );
    });

    /**
     * A real Codex `--issue` launch on a mocked spawn surface. `sbResult` models the
     * launch-time `sb provenance dispatch` answer, so M9 can fail it.
     */
    async function issueLaunch(sbResult: { status: number | null; stdout?: string; stderr?: string } = { status: 0, stdout: '{}' }) {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xtrm-codex-issue-dispatch-'));
        roots.push(repoRoot);
        const codexHome = path.join(repoRoot, 'codex-home');
        const worktreePath = path.join(repoRoot, '.xtrm', 'worktrees', `${path.basename(repoRoot)}-xt-codex-demo`);
        process.env.CODEX_HOME = codexHome;
        process.chdir(repoRoot);
        fs.ensureDirSync(path.join(repoRoot, '.beads'));

        const sbCalls: string[][] = [];
        mocked.spawnSync.mockImplementation((command: string, args: string[] = []) => {
            // CORE-2802: the launcher binds tmux to the caller's socket; the verb is args[0] again.
                        // CORE-2802 review (finding 5): the binding is asserted, never merely stripped.
            if (command === 'tmux' && args[0] === '-S') { expect(args[1]).toMatch(/^(?:\/|tmux-)/); args = args.slice(2); }
            const joined = args.join(' ');
            if (command === 'sb') {
                sbCalls.push(args);
                return { status: sbResult.status, stdout: sbResult.stdout ?? '', stderr: sbResult.stderr ?? '' };
            }
            if (command === 'sh') return { status: 0, stdout: 'bin/codex\n', stderr: '' };
            if (command === 'git' && joined === 'rev-parse --show-toplevel') {
                return { status: 0, stdout: `${repoRoot}\n`, stderr: '' };
            }
            if (command === 'git' && joined === 'rev-parse --git-common-dir') {
                return { status: 0, stdout: '.git\n', stderr: '' };
            }
            if (command === 'git' && joined.startsWith('show-ref --verify')) {
                return { status: 1, stdout: '', stderr: '' };
            }
            if (command === 'bd' && args[0] === 'worktree') {
                fs.ensureDirSync(worktreePath);
                return { status: 0, stdout: '', stderr: '' };
            }
            if (command === 'tmux' && args[0] === 'has-session') return { status: 1, stdout: '', stderr: '' };
            if (command === 'tmux' && args[0] === 'wait-for' && args[1] === '-S') {
                const sessions = path.join(codexHome, 'sessions', '2026', '08', '02');
                fs.ensureDirSync(sessions);
                fs.writeFileSync(path.join(sessions, 'rollout.jsonl'), `${JSON.stringify({
                    type: 'session_meta',
                    payload: {
                        session_id: '019fc3bc-fb7a-7ae0-9536-125624bf726b',
                        id: '019fc3bc-fb7a-7ae0-9536-125624bf726b',
                        timestamp: new Date().toISOString(),
                        cwd: worktreePath,
                        cli_version: '0.146.0',
                    },
                })}\n`);
                return { status: 0, stdout: '', stderr: '' };
            }
            if (command === 'tmux' && args[0] === 'list-panes') return { status: 0, stdout: '%17\n', stderr: '' };
            if (command === 'tmux' && args[0] === 'list-sessions') return { status: 0, stdout: 'codex-demo|$42\n', stderr: '' };
            if (command === 'tmux' && args[0] === 'display-message') return { status: 0, stdout: '$42\n', stderr: '' };
            if (command === path.join(repoRoot, 'bin', 'codex') && args[0] === '--version') {
                return { status: 0, stdout: 'codex-cli 0.146.0\n', stderr: '' };
            }
            return { status: 0, stdout: '', stderr: '' };
        });

        const savedHome = process.env.HOME;
        const homeRoot = path.join(repoRoot, 'home');
        process.env.HOME = homeRoot;
        const sessionsDir = path.join(homeRoot, '.claude', 'sessions');
        fs.ensureDirSync(sessionsDir);
        fs.writeJsonSync(path.join(sessionsDir, '100.json'), {
            pid: 100,
            name: 'g04z-lead',
            messagingSocketPath: '/run/cc/100.sock',
            sessionId: '01a1ec56-3da4-77fb-aed5-c6dee5eb40ce',
        });
        const table: Record<number, { ppid: number }> = { 300: { ppid: 200 }, 200: { ppid: 100 }, 100: { ppid: 1 } };
        const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
        const stderrLines: string[] = [];
        const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
            stderrLines.push(String(chunk));
            return true;
        }) as never);
        exitByThrow();
        const { launchCodexWorktreeSession } = await import('../utils/codex-worktree-session.js');
        const launch = launchCodexWorktreeSession({
            name: 'demo',
            attach: false,
            json: true,
            yolo: false,
            issue: 'CORE-2728',
            dispatcherParticipant: 'g04z',
            dispatcherDeps: {
                sessionsDir,
                startPid: 300,
                readProcess: (pid: number) => table[pid] ?? null,
                readEnviron: (pid: number) => (pid === 100 ? { SUBSTRATE_HOLDER: 'g04z' } : null),
                env: {},
            },
        });
        await expect(launch).rejects.toThrow('exit:0');
        stderrSpy.mockRestore();
        process.env.HOME = savedHome;
        return { sbCalls, stderrLines, stdoutSpy, worktreePath, sessionsDir };
    }

    it('a --issue launch records the dispatcher on the Substrate binding (CORE-2728)', async () => {
        const { sbCalls, stderrLines, stdoutSpy, worktreePath, sessionsDir } = await issueLaunch();

        expect(sbCalls).toHaveLength(1);
        expect(sbCalls[0]).toEqual([
            'provenance', 'dispatch', 'CORE-2728',
            '--dispatcher-participant', 'g04z',
            '--dispatcher-session', '01a1ec56-3da4-77fb-aed5-c6dee5eb40ce',
            '--workspace', worktreePath,
        ]);
        expect(stderrLines).toEqual([]);
        expect(stdoutSpy).toHaveBeenCalled();
        // CORE-2728 S1: the issue rides the Codex session record, so `xt attach`
        // can resolve the issue (and the binding) with no pane left at all.
        expect(fs.readJsonSync(path.join(worktreePath, '.xtrm', 'session-meta.json'))).toMatchObject({
            runtime: 'codex',
            threadId: '019fc3bc-fb7a-7ae0-9536-125624bf726b',
            issue: 'CORE-2728',
        });
        // End to end: a real Codex --issue launch, NO pane, then attach resolves
        // the ref from the record and restores the original participant.
        const ref = resolveWorkerIssueRef(worktreePath, { paneIssue: () => null });
        expect(ref).toBe('CORE-2728');
        const restored = attachDispatcherEnv(ref, {
            env: {},
            run: () => ({
                ok: true,
                stdout: JSON.stringify({
                    schema: 'substrate-cli/v1', command: 'provenance.trace', ok: true,
                    data: { bindings: [{ id: 'exb_1', dispatcherParticipantId: 'g04z', createdAt: 1 }] },
                }),
            }),
            identity: {
                sessionsDir,
                readProcess: () => ({ ppid: 1 }),
                readEnviron: (pid: number) => (pid === 100 ? { SUBSTRATE_HOLDER: 'g04z' } : null),
                env: {},
            },
        });
        expect(restored.XTRM_DISPATCHER_PARTICIPANT).toBe('g04z');
        expect(restored.XTRM_DISPATCHER_ADDRESS).toBe('uds:/run/cc/100.sock');
    });

    it('CORE-2728 M9: a failed sb still warns once and the launch continues', async () => {
        const { sbCalls, stderrLines, worktreePath } = await issueLaunch({ status: 1, stdout: '', stderr: 'no store' });
        expect(sbCalls).toHaveLength(1);
        // One warning, no stack, and the launch still wrote its record and outcome.
        const warnings = stderrLines.filter((line) => line.includes('could not record the dispatcher'));
        expect(warnings).toEqual([
            'xt: could not record the dispatcher on CORE-2728 (launch continues): sb (sb) exited 1: no store\n',
        ]);
        expect(fs.readJsonSync(path.join(worktreePath, '.xtrm', 'session-meta.json'))).toMatchObject({
            runtime: 'codex',
            issue: 'CORE-2728',
        });
    });
});
