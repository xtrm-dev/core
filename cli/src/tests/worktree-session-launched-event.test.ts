import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// CORE-2836: `agent.role.launched` reported plan.sessionName for a targeted placement
// (--pane, --window, --workers). Those launches create no session of that name — they
// place a pane in an existing one — so the event named a session nothing holds. The
// launcher now reads the session back from the placed pane. These tests run the real
// launcher over a hermetic spawnSync and capture the picker argv, one per placement kind.

const mocked = vi.hoisted(() => ({ spawnSync: vi.fn() }));
vi.mock('node:child_process', () => ({ spawnSync: mocked.spawnSync }));
vi.mock('../core/skills-scaffold.js', () => ({ ensureAgentsSkillsSymlink: vi.fn(async () => undefined) }));

const ROLE_SPEC = JSON.stringify({
    specialist: {
        metadata: { name: 'testrole', version: '1.0.0', category: 'testing', description: 'd' },
        execution: { mode: 'tool' },
        prompt: { system: 'You are the test role.' },
        skills: { paths: [] },
    },
});

const TARGET_SESSION = 'operator';
const TARGET_SESSION_ID = '$9';
const PLACED_PANE = '%77';

interface Harness {
    pickerCalls: string[][];
}

function install(repoRoot: string, harness: Harness): void {
    const picker = process.env.XTMUX_PICKER as string;
    mocked.spawnSync.mockImplementation((command: string, rawArgs: string[] = [], mo: Record<string, unknown> = {}) => {
        let args = rawArgs;
        // CORE-2802: the launcher binds tmux to the caller's socket; the verb is args[0] again.
        if (command === 'tmux' && args[0] === '-S') args = args.slice(2);
        const joined = args.join(' ');
        const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });

        if (command === picker) {
            harness.pickerCalls.push([...args]);
            return ok();
        }
        if (command === 'git') {
            if (joined === 'rev-parse --show-toplevel') return ok(`${repoRoot}\n`);
            if (args.includes('remote') && args.includes('get-url')) return ok('git@github.com:acme/demo.git\n');
            if (joined === 'rev-parse --git-common-dir') return ok('.git\n');
            if (args[0] === 'symbolic-ref') return ok('origin/main\n');
            if (args[0] === 'rev-parse' && args[1] === '--verify' && args[2] === '--quiet' && (args[3] ?? '').startsWith('origin/')) return ok();
            if (args[0] === 'rev-parse') return { status: 1, stdout: '', stderr: '' };
            if (args[0] === 'config') return { status: 1, stdout: '', stderr: '' };
            return ok();
        }
        if (command === 'bd') return { status: 1, stdout: '', stderr: 'no bd' };
        if (command === 'sp' && args[0] === 'view') return ok(ROLE_SPEC);
        if (command === 'sp' && args[0] === 'render-skill-prefix' && args[1] === '--help') return ok();
        if (command === 'sp' && args[0] === 'render-skill-prefix') return ok(JSON.stringify({ ok: true, skill_prefix: '' }));
        if (command === 'sp' && args[0] === 'render-task') return ok(JSON.stringify({ ok: true, initial_prompt: '', prompt_hash: 'h', components: [] }));
        if (command === 'sb') return { status: 1, stdout: '', stderr: 'no sb' };
        if (command === 'pi' || command === 'claude' || command === 'codex') return ok();
        if (command === 'tmux') {
            if (args[0] === 'has-session') return { status: 1, stdout: '', stderr: '' };
            if (args[0] === 'new-session') return ok();
            if (args[0] === 'split-window' || args[0] === 'new-window') return ok(`${PLACED_PANE}\n`);
            if (args[0] === 'list-windows') return ok('');
            if (args[0] === 'list-panes') return ok(`${PLACED_PANE}\n`);
            if (args[0] === 'display-message') {
                if (joined.includes('session_id')) return ok(`${TARGET_SESSION_ID}|${TARGET_SESSION}\n`);
                if (joined.includes('pane_id')) return ok(`${PLACED_PANE}\n`);
                if (joined.includes('window_id')) return ok('@1\n');
                return ok(`${TARGET_SESSION}\n`);
            }
            if (args[0] === 'load-buffer') {
                void (mo as { input?: string }).input;
                return ok();
            }
            return ok();
        }
        return ok();
    });
}

function launchedSession(pickerCalls: string[][]): string | undefined {
    const launched = pickerCalls.filter(args => args[2] === 'agent.role.launched');
    expect(launched).toHaveLength(1);
    const field = launched[0]?.find(arg => arg.startsWith('session='));
    return field?.slice('session='.length);
}

describe('agent.role.launched names the placed session (CORE-2836)', () => {
    let tempRoot = '';
    let repoRoot = '';
    let previousCwd = '';
    const saved: Record<string, string | undefined> = {};
    const KEYS = ['HOME', 'TMUX', 'TMUX_PANE', 'XTRM_SKIP_RUNTIME_COMPAT', 'XTMUX_PICKER',
        'XTRM_SESSION_SOCKET', 'XTRM_SESSION_ID', 'XTRM_SESSION_NAME', 'XTRM_ROLE', 'SUBSTRATE_HOLDER'];

    beforeEach(async () => {
        for (const key of KEYS) saved[key] = process.env[key];
        for (const key of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL',
            'SPECIALISTS_JOB_ID', 'XTRM_SUPERVISOR_LAUNCH', 'XTRM_SPECIALIST_DEFAULT']) delete process.env[key];
        tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'xtrm-launched-event-'));
        repoRoot = path.join(tempRoot, 'repo');
        await fs.ensureDir(repoRoot);
        const home = path.join(tempRoot, 'home');
        await fs.ensureDir(home);
        previousCwd = process.cwd();
        process.env.HOME = home;
        const configDir = path.join(home, '.claude');
        fs.ensureDirSync(configDir);
        fs.writeFileSync(path.join(configDir, 'settings.json'), JSON.stringify({ model: 'claude-opus-5' }));
        process.env.XTRM_SKIP_RUNTIME_COMPAT = '1';
        // The picker only has to exist; every spawn is intercepted above.
        process.env.XTMUX_PICKER = path.join(tempRoot, 'tmux-session-picker');
        fs.writeFileSync(process.env.XTMUX_PICKER, '#!/bin/sh\n');
        for (const key of KEYS.filter(key => !['HOME', 'XTRM_SKIP_RUNTIME_COMPAT', 'XTMUX_PICKER'].includes(key))) delete process.env[key];
        process.chdir(repoRoot);
        mocked.spawnSync.mockReset();
        vi.resetModules();
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(process.stdout, 'write').mockImplementation(() => true as never);
        vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit:${code ?? 0}`); }) as never);
    });

    afterEach(async () => {
        process.chdir(previousCwd);
        for (const key of KEYS) {
            if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
        }
        vi.restoreAllMocks();
        await fs.remove(tempRoot);
    });

    async function launch(placement: { pane?: string; window?: boolean; workers?: boolean }): Promise<Harness> {
        const harness: Harness = { pickerCalls: [] };
        install(repoRoot, harness);
        const { launchWorktreeSession } = await import('../utils/worktree-session.js');
        const worktree = path.join(repoRoot, '.xtrm', 'worktrees', 'repo-xt-claude-par1');
        await fs.ensureDir(worktree);
        await expect(launchWorktreeSession({
            runtime: 'claude',
            role: 'testrole',
            model: 'claude-opus-5',
            prompt: 'hello',
            attach: false,
            session: TARGET_SESSION,
            existingWorktree: { path: worktree, branch: 'xt/par1', slug: 'par1', dispatcher: {} },
            ...placement,
        })).rejects.toThrow('exit:0');
        return harness;
    }

    it('names the target session of a --pane placement', async () => {
        const harness = await launch({ pane: `${TARGET_SESSION}:0` });
        expect(launchedSession(harness.pickerCalls)).toBe(TARGET_SESSION);
    });

    it('names the target session of a --window placement', async () => {
        const harness = await launch({ window: true });
        expect(launchedSession(harness.pickerCalls)).toBe(TARGET_SESSION);
    });

    it('names the target session of a --workers placement', async () => {
        const harness = await launch({ workers: true });
        expect(launchedSession(harness.pickerCalls)).toBe(TARGET_SESSION);
    });
});
