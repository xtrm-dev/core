// CORE-2910: `xt reap --sessions` closes the panes of finished xt workers.
//
// Two layers. The decision (`classifyPane`) is exercised on projection rows with fake
// Substrate answers, one condition per test. The integration block then runs the shipped
// projection, kill and live re-read against a real, private tmux server (`tmux -S <socket>`
// under the test's own temp dir, TMUX unset), with Substrate, the worktree release and the
// journal replaced by recording stubs: a closed-issue idle pane is closed, an open-issue pane
// and an operator pane are kept, and a dry run closes nothing.

import { spawnSync } from 'node:child_process';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import type { TopologyPane } from '@xtrm/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseDurationMs, parseParticipants, renderSessionReapTimer, runSessionsReap } from '../commands/reap.js';
import {
    DEFAULT_SESSION_IDLE_MS,
    applySessionReap,
    buildSessionPlan,
    classifyPane,
    parseIssueFacts,
    productionDeps,
    readMetaIssue,
    withTmuxArgs,
    type IssueFacts,
    type PlanOptions,
    type SessionReapDeps,
} from '../core/session-reap.js';
import { collectProjection, defaultRunner, type CommandRunner } from '../core/topology-projection.js';
import type { ReleaseOutcome } from '../core/worktree-release-pane.js';

const NOW = Date.parse('2026-12-13T12:00:00Z');
const HOUR = 3_600_000;
const WORKTREE = '/repo/.xtrm/worktrees/repo-xt-pi-w1';

const CLOSED: IssueFacts = { ref: 'CORE-1', lifecycle: 'done', terminal: true, resultEntries: 2 };
const OPEN: IssueFacts = { ref: 'CORE-2', lifecycle: 'open', terminal: false, resultEntries: 3 };

function pane(agent: Partial<NonNullable<TopologyPane['agent']>> | null, over: Partial<TopologyPane> = {}): TopologyPane {
    return {
        pane_id: '%7', session_id: '$1', session_name: 'xx', window_id: '@1', window_index: 1, window_name: 'workers',
        window_active: false, pane_index: 1, pane_active: true, current_command: 'pi', current_path: WORKTREE,
        agent: agent === null ? null : {
            state: 'done', role: null, task: 'session:w1', bead_id: null, worktree: WORKTREE, branch: 'xt/w1',
            parent_session_id: '$0', parent_pane_id: null, instance_id: 'inst-1',
            holder: 'w1', dispatcher: 'lead-a', last_transition_ms: NOW - HOUR, ...agent,
        },
        jobs: [], bead: null, worktree: null, pull_request: null, agent_session: null,
        ...over,
    } as TopologyPane;
}

const options: PlanOptions = { idleMs: DEFAULT_SESSION_IDLE_MS, operatorParticipants: new Set(), ownPaneId: undefined };

function fakeDeps(issues: Record<string, IssueFacts | null>, meta: Record<string, string> = {}) {
    const reads: string[] = [];
    const deps = {
        metaIssue: (worktree: string) => meta[worktree] ?? null,
        readIssue: async (ref: string) => { reads.push(ref); return issues[ref] ?? null; },
        now: () => NOW,
    };
    return { deps, reads };
}

describe('classifyPane: the conditions of a close', () => {
    it('closes an idle pane whose terminal Issue has a result entry, reading the ref from the session record', async () => {
        const { deps, reads } = fakeDeps({ 'CORE-1': CLOSED }, { [WORKTREE]: 'CORE-1' });
        const verdict = await classifyPane(pane({}), options, deps);
        expect(verdict).toMatchObject({ action: 'close', issue: 'CORE-1', pane_id: '%7', worktree: WORKTREE });
        expect(verdict.reason).toContain('CORE-1 is done with 2 result entries');
        expect(reads).toEqual(['CORE-1']);
    });

    it('prefers the live pane Issue to the session record', async () => {
        const { deps } = fakeDeps({ 'CORE-1': CLOSED, 'CORE-2': OPEN }, { [WORKTREE]: 'CORE-1' });
        const verdict = await classifyPane(pane({ bead_id: 'CORE-2' }), options, deps);
        expect(verdict).toMatchObject({ action: 'keep', issue: 'CORE-2' });
        expect(verdict.reason).toContain('CORE-2 is open, not terminal');
    });

    it('keeps a pane whose Issue is open, however many result entries it has', async () => {
        const { deps } = fakeDeps({ 'CORE-2': OPEN });
        expect((await classifyPane(pane({ bead_id: 'CORE-2' }), options, deps)).action).toBe('keep');
    });

    it('keeps a terminal Issue with no result entry', async () => {
        const { deps } = fakeDeps({ 'CORE-1': { ...CLOSED, resultEntries: 0 } });
        const verdict = await classifyPane(pane({ bead_id: 'CORE-1' }), options, deps);
        expect(verdict.action).toBe('keep');
        expect(verdict.reason).toContain('no result journal entry');
    });

    it('keeps a pane when Substrate does not answer, or names no Issue at all', async () => {
        const { deps } = fakeDeps({});
        expect((await classifyPane(pane({ bead_id: 'CORE-1' }), options, deps)).reason).toContain('could not be read');
        expect((await classifyPane(pane({}), options, deps)).reason).toContain('no Issue recorded');
    });

    it('never passes a malformed ref to Substrate', async () => {
        const { deps, reads } = fakeDeps({});
        const verdict = await classifyPane(pane({ bead_id: '--db=/etc/passwd' }), options, deps);
        expect(verdict.action).toBe('keep');
        expect(reads).toEqual([]);
    });

    it('keeps an operator pane: no recorded launcher, no holder, or an operator participant', async () => {
        const { deps, reads } = fakeDeps({ 'CORE-1': CLOSED });
        const launched = { bead_id: 'CORE-1' };
        expect((await classifyPane(pane({ ...launched, dispatcher: null }), options, deps)).reason).toContain('no recorded launcher');
        expect((await classifyPane(pane({ ...launched, holder: null }), options, deps)).reason).toContain('no recorded holder');
        const owned = { ...options, operatorParticipants: new Set(['lead-a']) };
        expect((await classifyPane(pane(launched), owned, deps)).reason).toContain('operator-owned');
        expect((await classifyPane(pane(launched), { ...options, operatorParticipants: new Set(['w1']) }, deps)).reason).toContain('operator-owned');
        expect(reads).toEqual([]);
    });

    it('keeps a pane that is working, waiting for input, stopped by the operator or not yet idle long enough', async () => {
        const { deps } = fakeDeps({ 'CORE-1': CLOSED });
        for (const state of ['running', 'needs-input', 'off', null]) {
            expect((await classifyPane(pane({ bead_id: 'CORE-1', state }), options, deps)).action).toBe('keep');
        }
        const recent = await classifyPane(pane({ bead_id: 'CORE-1', last_transition_ms: NOW - 14 * 60_000 }), options, deps);
        expect(recent.reason).toContain('idle 14m, under 15m');
        expect((await classifyPane(pane({ bead_id: 'CORE-1', last_transition_ms: null }), options, deps)).reason).toContain('no state-change stamp');
        for (const state of ['idle', 'done', 'exited']) {
            expect((await classifyPane(pane({ bead_id: 'CORE-1', state }), options, deps)).action).toBe('close');
        }
    });

    it('keeps a pane outside an xt worktree, a plain shell and the pane the command runs in', async () => {
        const { deps } = fakeDeps({ 'CORE-1': CLOSED });
        expect((await classifyPane(pane({ bead_id: 'CORE-1', worktree: '/repo' }), options, deps)).reason).toContain('not an xt worktree pane');
        expect((await classifyPane(pane(null), options, deps)).reason).toBe('not an agent pane');
        expect((await classifyPane(pane({ bead_id: 'CORE-1' }), { ...options, ownPaneId: '%7' }, deps)).reason).toContain('this command runs in');
    });
});

describe('parsers', () => {
    it('reads Issue facts from an `sb --json issue show` envelope', () => {
        const envelope = (data: object, ok = true) => JSON.stringify({ ok, data });
        expect(parseIssueFacts('CORE-1', envelope({
            lifecycleState: 'done', readinessState: 'terminal', operationalContext: { countsByKind: { result: 4, handoff: 1 } },
        }))).toEqual({ ref: 'CORE-1', lifecycle: 'done', terminal: true, resultEntries: 4 });
        expect(parseIssueFacts('CORE-1', envelope({ lifecycleState: 'open', readinessState: 'ready' }))).toEqual({
            ref: 'CORE-1', lifecycle: 'open', terminal: false, resultEntries: 0,
        });
        expect(parseIssueFacts('CORE-1', envelope({}, false))).toBeNull();
        expect(parseIssueFacts('CORE-1', 'not json')).toBeNull();
    });

    it('reads the Issue of a worktree session record, and none for a missing or unreadable one', async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'reap-meta-'));
        try {
            expect(readMetaIssue(dir)).toBeNull();
            await fs.ensureDir(path.join(dir, '.xtrm'));
            await fs.writeFile(path.join(dir, '.xtrm', 'session-meta.json'), '{broken');
            expect(readMetaIssue(dir)).toBeNull();
            await fs.writeFile(path.join(dir, '.xtrm', 'session-meta.json'), JSON.stringify({ issue: ' CORE-9 ' }));
            expect(readMetaIssue(dir)).toBe('CORE-9');
            await fs.writeFile(path.join(dir, '.xtrm', 'session-meta.json'), JSON.stringify({ bead: 'XTRM-3' }));
            expect(readMetaIssue(dir)).toBe('XTRM-3');
        } finally {
            await fs.remove(dir);
        }
    });

    it('parses durations and participant lists', () => {
        expect(parseDurationMs('15m', 0)).toBe(900_000);
        expect(parseDurationMs('2h', 0)).toBe(2 * HOUR);
        expect(parseDurationMs('90s', 0)).toBe(90_000);
        expect(parseDurationMs('20', 0)).toBe(20 * 60_000);
        expect(parseDurationMs('soon', 7)).toBe(7);
        expect([...parseParticipants(' a, b ,,c')]).toEqual(['a', 'b', 'c']);
    });

    it('renders a timer that runs the apply mode on a bounded period', () => {
        const [service, timer] = renderSessionReapTimer({ intervalMs: 300_000, xtCommand: '/bin/xt', pathEnv: '/a:/b c', unitDir: '/u' });
        expect(service.path).toBe('/u/xt-reap-sessions.service');
        expect(service.content).toContain('ExecStart=/bin/xt reap --sessions --apply --yes');
        expect(service.content).toContain('Environment="PATH=/a:/b c"');
        expect(timer.content).toContain('OnUnitActiveSec=300s');
        // Under a minute is raised to a minute: the idle threshold is in minutes.
        expect(renderSessionReapTimer({ intervalMs: 5_000, xtCommand: 'xt', pathEnv: '', unitDir: '/u' })[1].content).toContain('OnUnitActiveSec=60s');
    });
});

const tmuxAvailable = spawnSync('tmux', ['-V'], { stdio: 'ignore' }).status === 0;

describe.skipIf(!tmuxAvailable)('xt reap --sessions on a real, private tmux server', () => {
    let dir = '';
    let socket = '';
    let env: NodeJS.ProcessEnv = {};
    let released: string[] = [];
    let journaled: Array<{ ref: string; text: string }> = [];
    const issues: Record<string, IssueFacts | null> = { 'CORE-1': CLOSED, 'CORE-2': OPEN };

    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    const tmux = (...args: string[]) => {
        const r = spawnSync('tmux', ['-S', socket, ...args], { env, encoding: 'utf8', stdio: 'pipe' });
        return { status: r.status, out: String(r.stdout ?? '').trim(), err: String(r.stderr ?? '').trim() };
    };
    const panes = () => tmux('list-panes', '-a', '-F', '#{pane_id}').out.split('\n').filter(Boolean);
    const options = (paneId: string, values: Record<string, string>) => {
        for (const [key, value] of Object.entries(values)) expect(tmux('set-option', '-p', '-t', paneId, key, value).status).toBe(0);
    };

    /** One window per pane, so closing one never closes a neighbour. Returns the pane id. */
    function addPane(window: string, values: Record<string, string>): string {
        const created = tmux(...(window === 'first'
            ? ['new-session', '-d', '-s', 'reap', '-n', window, '-P', '-F', '#{pane_id}', 'sleep 600']
            : ['new-window', '-t', 'reap', '-n', window, '-P', '-F', '#{pane_id}', 'sleep 600']));
        expect(created.status, created.err).toBe(0);
        options(created.out, values);
        return created.out;
    }

    const launched = (worktree: string, over: Record<string, string> = {}) => ({
        '@agent_state': 'done', '@agent_holder': 'w1', '@agent_dispatcher': 'lead-a', '@agent_instance_id': `inst-${worktree.length}`,
        '@agent_last_transition': ago(HOUR), '@agent_worktree': worktree, '@agent_parent_session': '$0', ...over,
    });

    function depsFor(): SessionReapDeps {
        const tmuxOnly: CommandRunner = (bin, args, opts) => (bin === 'tmux' ? defaultRunner(bin, ['-S', socket, ...args], opts) : Promise.resolve({ kind: 'missing' }));
        const real = productionDeps({ tmuxArgs: ['-S', socket], env });
        return {
            ...real,
            collect: () => collectProjection({ includeGithub: false, runner: tmuxOnly }),
            readIssue: async (ref) => issues[ref] ?? null,
            releaseWorktree: async (worktree) => {
                released.push(worktree);
                return { action: 'released', paneId: '', worktree, blockers: [], detail: 'removed' } satisfies ReleaseOutcome;
            },
            journal: async (ref, text) => { journaled.push({ ref, text }); return { ok: true, detail: '' }; },
            sleep: async () => undefined,
        };
    }

    let closedPane = '';
    let openPane = '';
    let operatorPane = '';
    let metaPane = '';
    const trees = (name: string) => path.join(dir, name, '.xtrm', 'worktrees', `${name}-xt-pi-w`);

    beforeEach(async () => {
        dir = path.join(await fs.realpath(os.tmpdir()), `reap-${process.pid}-${Date.now()}`);
        await fs.ensureDir(dir);
        socket = path.join(dir, 'tmux.sock');
        // TMUX and TMUX_PANE are absent on purpose: nothing here may reach the operator's server.
        env = { PATH: process.env.PATH, HOME: dir, TMUX_TMPDIR: dir };
        released = [];
        journaled = [];

        closedPane = addPane('first', launched(trees('closed'), { '@agent_issue': 'CORE-1' }));
        openPane = addPane('open', launched(trees('open'), { '@agent_issue': 'CORE-2', '@agent_holder': 'w2' }));
        // An operator's own launch: no dispatcher recorded, though everything else matches a worker.
        operatorPane = addPane('operator', launched(trees('operator'), { '@agent_issue': 'CORE-1', '@agent_dispatcher': '', '@agent_holder': 'op' }));
        // A closed worker: `sb issue close` already cleared @agent_issue, so the ref comes from the session record.
        const metaTree = trees('meta');
        await fs.ensureDir(path.join(metaTree, '.xtrm'));
        await fs.writeFile(path.join(metaTree, '.xtrm', 'session-meta.json'), JSON.stringify({ issue: 'CORE-1' }));
        metaPane = addPane('meta', launched(metaTree, { '@agent_holder': 'w3' }));
    });

    afterEach(async () => {
        // Only the server this test created: -S names its own socket under its own temp dir.
        if (socket.startsWith(dir)) tmux('kill-server');
        await fs.remove(dir);
    });

    it('plans the closed-issue panes as close and the open-issue and operator panes as keep', async () => {
        const plan = await buildSessionPlan(depsFor(), { idleMs: DEFAULT_SESSION_IDLE_MS, operatorParticipants: new Set() }, 'dry-run');
        const verdicts = Object.fromEntries(plan.candidates.map((c) => [c.pane_id, c.action]));
        expect(verdicts).toEqual({ [closedPane]: 'close', [openPane]: 'keep', [operatorPane]: 'keep', [metaPane]: 'close' });
        expect(plan.summary).toEqual({ agent_panes: 4, close: 2, keep: 2 });
        const operator = plan.candidates.find((c) => c.pane_id === operatorPane);
        expect(operator?.reason).toContain('no recorded launcher');
    });

    it('closes by pane id, releases the worktree, journals on the Issue and leaves every other pane alive', async () => {
        const deps = depsFor();
        const plan = await buildSessionPlan(deps, { idleMs: DEFAULT_SESSION_IDLE_MS, operatorParticipants: new Set() }, 'apply');
        const outcomes = await applySessionReap(plan, deps);

        expect(outcomes.map((o) => [o.pane_id, o.status]).sort()).toEqual([[closedPane, 'closed'], [metaPane, 'closed']].sort());
        expect(panes().sort()).toEqual([openPane, operatorPane].sort());
        expect(released.sort()).toEqual([trees('closed'), trees('meta')].sort());
        expect(journaled.map((j) => j.ref)).toEqual(['CORE-1', 'CORE-1']);
        expect(journaled[0].text).toContain('xt reap --sessions closed pane');
        expect(outcomes.every((o) => o.journaled && o.worktree?.action === 'released')).toBe(true);
    });

    it('skips a pane whose agent started working again between the plan and the kill', async () => {
        const deps = depsFor();
        const plan = await buildSessionPlan(deps, { idleMs: DEFAULT_SESSION_IDLE_MS, operatorParticipants: new Set() }, 'apply');
        options(closedPane, { '@agent_state': 'running' });
        options(metaPane, { '@agent_last_transition': ago(1_000) });

        const outcomes = await applySessionReap(plan, deps);
        expect(outcomes.map((o) => o.status)).toEqual(['skipped', 'skipped']);
        expect(panes()).toHaveLength(4);
        expect(released).toEqual([]);
        expect(journaled).toEqual([]);
    });

    it('closes nothing on a dry run and names the pane ids it would close', async () => {
        const lines: string[] = [];
        const code = await runSessionsReap({ apply: false, yes: false, json: false, idle: '15m' }, depsFor(), {}, (line) => lines.push(line));
        expect(code).toBe(0);
        const text = lines.join('\n');
        expect(text).toContain('would close (2)');
        expect(text).toContain(closedPane);
        expect(panes()).toHaveLength(4);
        expect(released).toEqual([]);
        expect(journaled).toEqual([]);
    });

    it('closes with --apply --yes, and an --operator participant is never closed', async () => {
        const out: string[] = [];
        const code = await runSessionsReap({ apply: true, yes: true, json: true, idle: '15m', operator: 'w3' }, depsFor(), {}, (line) => out.push(line));
        expect(code).toBe(0);
        const result = JSON.parse(out.join('\n'));
        expect(result.mode).toBe('apply');
        expect(result.outcomes.map((o: { pane_id: string }) => o.pane_id)).toEqual([closedPane]);
        expect(panes().sort()).toEqual([openPane, operatorPane, metaPane].sort());
    });

    it('addresses only the named tmux server', () => {
        const calls: string[][] = [];
        const runner: CommandRunner = async (bin, args) => { calls.push([bin, ...args]); return { kind: 'missing' }; };
        const wrapped = withTmuxArgs(runner, ['-S', '/x']);
        void wrapped('tmux', ['list-panes'], { timeoutMs: 1 });
        void wrapped('sb', ['show'], { timeoutMs: 1 });
        expect(calls).toEqual([['tmux', '-S', '/x', 'list-panes'], ['sb', 'show']]);
    });
});
