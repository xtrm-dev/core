import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    DEFAULT_HOST_BUDGET,
    checkHostBudget,
    LIVE_AGENTS_SCHEMA,
    countAgentProcesses,
    enforceHostBudget,
    evaluateHostBudget,
    formatHostBudgetRefusal,
    formatReadings,
    gateLaunchOnHostBudget,
    hostBudgetOverrideLogPath,
    loadHostBudgetThresholds,
    liveAgentsDir,
    readLiveAgentReports,
    parseLoad1,
    parseMemAvailableGb,
    parsePsiFullAvg10,
    type HostReadings,
} from '../core/host-budget.js';
import { launchWorktreeSession } from '../utils/worktree-session.js';
import { launchCodexWorktreeSession } from '../utils/codex-worktree-session.js';

const GIB_KB = 1024 * 1024;
const formatReadingsLine = (verdict: { readings: HostReadings }): string => formatReadings(verdict.readings);

interface FakeProc {
    psi?: string | null;
    memAvailableKb?: number | null;
    load?: string | null;
    comms?: string[];
}

/** A stubbed /proc: only the files the gate reads. */
function makeProc(root: string, spec: FakeProc): string {
    const proc = path.join(root, 'proc');
    fs.mkdirSync(path.join(proc, 'pressure'), { recursive: true });
    const psi = spec.psi === undefined ? 'some avg10=0.20 avg60=0.2 avg300=0.3 total=1\nfull avg10=0.14 avg60=0.1 avg300=0.2 total=1\n' : spec.psi;
    if (psi !== null) fs.writeFileSync(path.join(proc, 'pressure', 'memory'), psi);
    const kb = spec.memAvailableKb === undefined ? 8 * GIB_KB : spec.memAvailableKb;
    if (kb !== null) fs.writeFileSync(path.join(proc, 'meminfo'), `MemTotal: 99999999 kB\nMemAvailable:   ${kb} kB\nSwapTotal: 0 kB\n`);
    const load = spec.load === undefined ? '3.67 4.04 3.85 2/4200 692065\n' : spec.load;
    if (load !== null) fs.writeFileSync(path.join(proc, 'loadavg'), load);
    (spec.comms ?? []).forEach((comm, index) => {
        const dir = path.join(proc, String(1000 + index));
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'comm'), `${comm}\n`);
    });
    return proc;
}

describe('host budget gate (CORE-2920)', () => {
    let tmp: string;
    let uid: number | null;

    beforeEach(() => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'host-budget-'));
        // Fake /proc entries are owned by the test user.
        uid = typeof process.getuid === 'function' ? process.getuid() : null;
    });
    afterEach(() => {
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    /** A config that turns the opt-in agent cap on at 18 (the doctrine's old default). */
    const cap18 = (): NodeJS.ProcessEnv => {
        const file = path.join(tmp, 'cap18.json');
        fs.writeFileSync(file, JSON.stringify({ agentCap: 18 }));
        return { XTRM_HOST_BUDGET_CONFIG: file };
    };

    const check = (spec: FakeProc, env: NodeJS.ProcessEnv = {}) =>
        checkHostBudget({ env: { XTRM_HOST_BUDGET_CONFIG: path.join(tmp, 'none.json'), ...env }, home: tmp, procRoot: makeProc(tmp, spec), uid, platform: 'linux' });

    describe('readings', () => {
        it('parses PSI full avg10, MemAvailable and load1', () => {
            expect(parsePsiFullAvg10('some avg10=1.00 avg60=0\nfull avg10=7.25 avg60=0\n')).toBe(7.25);
            expect(parsePsiFullAvg10('some avg10=1.00\n')).toBeNull();
            expect(parsePsiFullAvg10(null)).toBeNull();
            expect(parseMemAvailableGb('MemAvailable:  4194304 kB\n')).toBe(4);
            expect(parseMemAvailableGb('MemFree: 1 kB\n')).toBeNull();
            expect(parseLoad1('15.50 1 1 1/1 1\n')).toBe(15.5);
            expect(parseLoad1('nope')).toBeNull();
        });

        it('counts only the configured process names', () => {
            const proc = makeProc(tmp, { comms: ['claude', 'pi', 'pi', 'codex', 'zsh', 'claude-desktop'] });
            expect(countAgentProcesses(proc, ['claude', 'pi', 'codex'], uid)).toEqual({ total: 4, breakdown: { claude: 1, pi: 2, codex: 1 } });
            expect(countAgentProcesses(path.join(tmp, 'missing'), ['pi'], uid)).toBeNull();
        });
    });

    describe('verdicts', () => {
        it('passes when every reading is inside its limit', () => {
            const verdict = check({ comms: ['claude', 'pi'] });
            expect(verdict.ok).toBe(true);
            expect(verdict.failures).toEqual([]);
        });

        it('passes exactly at the limits', () => {
            const verdict = check({ psi: 'full avg10=10.00 avg60=0\n', memAvailableKb: 4 * GIB_KB, load: '20.00 1 1 1/1 1', comms: Array(17).fill('pi') }, cap18());
            expect(verdict.ok).toBe(true);
        });

        it('refuses on memory pressure with the reading and the limit', () => {
            const verdict = check({ psi: 'full avg10=10.01 avg60=0\n' });
            expect(verdict.failures.map((f) => f.reason)).toEqual(['memory_pressure']);
            expect(verdict.failures[0]).toMatchObject({ reading: '10.01', threshold: '<= 10' });
        });

        it('refuses on available memory', () => {
            const verdict = check({ memAvailableKb: Math.floor(3.5 * GIB_KB) });
            expect(verdict.failures.map((f) => f.reason)).toEqual(['memory_available']);
            expect(verdict.failures[0]).toMatchObject({ reading: '3.50 GiB', threshold: '>= 4 GiB' });
        });

        it('production load between 15 and 20 passes: the launch gate is load1 <= 20 (operator, 2026-12-03)', () => {
            expect(check({ load: '15.01 1 1 1/1 1' }).ok).toBe(true);
            expect(check({ load: '19.99 1 1 1/1 1' }).ok).toBe(true);
            expect(DEFAULT_HOST_BUDGET.load1Max).toBe(20);
        });

        it('refuses on load', () => {
            const verdict = check({ load: '20.01 1 1 1/1 1' });
            expect(verdict.failures.map((f) => f.reason)).toEqual(['load']);
            expect(verdict.failures[0]).toMatchObject({ reading: '20.01', threshold: '<= 20' });
        });

        it('refuses when the launch would pass the agent cap, naming the count by process', () => {
            const verdict = check({ comms: [...Array(10).fill('pi'), ...Array(8).fill('claude')] }, cap18());
            expect(verdict.failures.map((f) => f.reason)).toEqual(['agent_cap']);
            expect(verdict.failures[0].reading).toContain('18 live');
            expect(verdict.failures[0].reading).toContain('pi=10');
        });

        it('lists every failing reading, not the first', () => {
            const verdict = check({ psi: 'full avg10=30 avg60=0\n', memAvailableKb: GIB_KB, load: '40 1 1 1/1 1', comms: Array(20).fill('pi') }, cap18());
            expect(verdict.failures.map((f) => f.reason).sort()).toEqual(['agent_cap', 'load', 'memory_available', 'memory_pressure']);
        });

        it.each([
            ['psi', { psi: null }],
            ['meminfo', { memAvailableKb: null }],
            ['loadavg', { load: null }],
        ] as const)('fails closed when %s cannot be read', (_name, spec) => {
            const verdict = check(spec);
            expect(verdict.ok).toBe(false);
            expect(verdict.failures.map((f) => f.reason)).toEqual(['reading_unavailable']);
            expect(verdict.failures[0].message).toContain('fails closed');
        });

        it('fails closed when /proc cannot be listed', () => {
            const verdict = checkHostBudget({ env: { XTRM_HOST_BUDGET_CONFIG: path.join(tmp, 'none.json') }, home: tmp, procRoot: path.join(tmp, 'absent'), platform: 'linux' });
            expect(verdict.ok).toBe(false);
            expect(verdict.failures.every((f) => f.reason === 'reading_unavailable')).toBe(true);
        });

        it('skips the gate on a host without /proc', () => {
            const verdict = checkHostBudget({ env: {}, home: tmp, platform: 'darwin' });
            expect(verdict.ok).toBe(true);
            expect(verdict.skipped).toMatch(/Linux only/);
        });

        it('the refusal text carries readings and thresholds, never a bare error', () => {
            const verdict = check({ load: '22.5 1 1 1/1 1', comms: ['pi'] }, cap18());
            const text = formatHostBudgetRefusal(verdict, 'xt pi launch demo');
            expect(text).toContain('xt pi launch demo');
            expect(text).toContain('load (load1) is above the limit (reading 22.50, required <= 20)');
            expect(text).toContain('readings: psi_full_avg10=0.14 mem_available_gb=8 load1=22.50 agents=1');
            expect(text).toContain('limits: psi_full_avg10<=10 mem_available>=4GiB load1<=20 agents<18');
            expect(text).toContain('--override-host-budget');
        });

        it('the agent cap is OFF by default: 40 agents pass, the count is still shown, no limit is claimed', () => {
            const verdict = check({ comms: Array(40).fill('pi') });
            expect(verdict.ok).toBe(true);
            expect(verdict.readings.agentProcesses).toBe(40);
            expect(verdict.thresholds.agentCap).toBeNull();
            expect(DEFAULT_HOST_BUDGET.agentCap).toBeNull();
            const refusing = check({ load: '30 1 1 1/1 1', comms: Array(40).fill('pi') });
            expect(refusing.failures.map((f) => f.reason)).toEqual(['load']);
            const text = formatHostBudgetRefusal(refusing, 'x');
            expect(text).toContain('agents: no cap (opt-in, set agentCap)');
            expect(text).toContain('agents=40');
        });

        it('an unreadable agent count refuses only when the cap is on', () => {
            const unreadable: HostReadings = { psiFullAvg10: 0, memAvailableGb: 100, load1: 0, agentProcesses: null, inProcessActivations: 0, agentBreakdown: {}, notApplicable: [] };
            expect(evaluateHostBudget(unreadable, DEFAULT_HOST_BUDGET)).toEqual([]);
            expect(evaluateHostBudget(unreadable, { ...DEFAULT_HOST_BUDGET, agentCap: 18 }).map((f) => f.reason)).toEqual(['reading_unavailable']);
        });

        it('memory and load gates stay on with no agent cap', () => {
            const verdict = check({ psi: 'full avg10=30 avg60=0\n', memAvailableKb: GIB_KB, load: '40 1 1 1/1 1', comms: Array(40).fill('pi') });
            expect(verdict.failures.map((f) => f.reason).sort()).toEqual(['load', 'memory_available', 'memory_pressure']);
        });

        it('evaluateHostBudget is pure over readings', () => {
            const readings: HostReadings = { psiFullAvg10: 0, memAvailableGb: 100, load1: 0, agentProcesses: 0, inProcessActivations: 0, agentBreakdown: {}, notApplicable: [] };
            expect(evaluateHostBudget(readings, DEFAULT_HOST_BUDGET)).toEqual([]);
        });
    });

    describe('what the agent cap measures (review of core#1056)', () => {
        const withExe = (proc: string, pid: number, exe: string): void => {
            fs.symlinkSync(exe, path.join(proc, String(pid), 'exe'));
        };
        const report = (dir: string, pid: number, count: number, extra: Record<string, unknown> = {}): void => {
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify({ schema: LIVE_AGENTS_SCHEMA, pid, inProcessActivations: count, ...extra }));
        };
        const dir = (): string => path.join(tmp, '.xtrm', 'state', 'live-agents');

        it('does not count a desktop-app process that carries an agent name', () => {
            const proc = makeProc(tmp, { comms: ['claude', 'codex', 'codex', 'pi'] });
            withExe(proc, 1001, '/usr/lib/chatgpt/resources/codex');
            withExe(proc, 1002, '/usr/lib/chatgpt/resources/codex');
            withExe(proc, 1000, '/home/u/.pi/agent/npm/node_modules/claude');
            expect(countAgentProcesses(proc, ['claude', 'pi', 'codex'], uid, [])?.total).toBe(4);
            expect(countAgentProcesses(proc, ['claude', 'pi', 'codex'], uid, ['/usr/lib/chatgpt/'])).toEqual({ total: 2, breakdown: { claude: 1, pi: 1 } });
        });

        it('the default config excludes the ChatGPT desktop app, and the exclusion list is configurable', () => {
            expect(DEFAULT_HOST_BUDGET.agentExcludeExePrefixes).toEqual(['/usr/lib/chatgpt/']);
            const file = path.join(tmp, 'host-budget.json');
            fs.writeFileSync(file, JSON.stringify({ agentExcludeExePrefixes: ['/opt/app/', 'relative'] }));
            const { thresholds, warnings } = loadHostBudgetThresholds({ XTRM_HOST_BUDGET_CONFIG: file }, tmp);
            expect(thresholds.agentExcludeExePrefixes).toEqual(['/usr/lib/chatgpt/']);
            expect(warnings[0]).toContain('agentExcludeExePrefixes');
        });

        it('counts in-process activations that a live specialists host reports', () => {
            const proc = makeProc(tmp, { comms: ['pi'] });
            report(dir(), 1000, 5); // pid 1000 is the fake `pi` entry: alive
            const verdict = checkHostBudget({ env: { XTRM_HOST_BUDGET_CONFIG: path.join(tmp, 'none.json') }, home: tmp, procRoot: proc, uid, platform: 'linux' });
            expect(verdict.readings.agentProcesses).toBe(6);
            expect(verdict.readings.inProcessActivations).toBe(5);
            expect(verdict.readings.agentBreakdown).toEqual({ pi: 1, activations: 5 });
        });

        it('activation fan-out inside one host reaches the cap', () => {
            const proc = makeProc(tmp, { comms: ['pi'] });
            report(dir(), 1000, 17);
            const verdict = checkHostBudget({ env: cap18(), home: tmp, procRoot: proc, uid, platform: 'linux' });
            expect(verdict.failures.map((f) => f.reason)).toEqual(['agent_cap']);
            expect(verdict.failures[0].reading).toContain('activations=17');
        });

        it('ignores a report from a host that is gone, a foreign uid, a wrong schema and a bad count', () => {
            const proc = makeProc(tmp, { comms: ['pi'] });
            report(dir(), 99999, 9); // no such pid
            report(dir(), 1000, 3, { schema: 'other' });
            report(dir(), 1000, -1);
            fs.writeFileSync(path.join(dir(), 'broken.json'), '{nope');
            expect(readLiveAgentReports(dir(), proc, uid)).toEqual({ activations: 0, hosts: 0, stale: 1 });
            report(dir(), 1000, 4);
            expect(readLiveAgentReports(dir(), proc, uid)).toMatchObject({ activations: 4, hosts: 1 });
            // The same live pid belongs to another user: not this user's host.
            expect(readLiveAgentReports(dir(), proc, (uid ?? 0) + 1)).toMatchObject({ activations: 0, hosts: 0 });
        });

        it('reads reports from XTRM_LIVE_AGENTS_DIR when set', () => {
            expect(liveAgentsDir({ XTRM_LIVE_AGENTS_DIR: '/x/y' }, '/home/u')).toBe('/x/y');
            expect(liveAgentsDir({}, '/home/u')).toBe('/home/u/.xtrm/state/live-agents');
        });

        it('only this user\'s processes are counted', () => {
            const proc = makeProc(tmp, { comms: ['pi', 'pi'] });
            expect(countAgentProcesses(proc, ['pi'], (uid ?? 0) + 1, [])?.total).toBe(0);
            expect(countAgentProcesses(proc, ['pi'], uid, [])?.total).toBe(2);
        });

        it('the refusal text says what the count measures', () => {
            const text = formatHostBudgetRefusal(check({ comms: Array(19).fill('pi') }), 'xt pi launch');
            expect(text).toContain('agents = live claude|pi|codex processes of this user (minus /usr/lib/chatgpt/) plus in-process specialist activations');
        });
    });

    describe('a reading that does not exist on this host (review of core#1056)', () => {
        const noPsi: FakeProc = { psi: null };
        const configWith = (value: Record<string, unknown>): string => {
            const file = path.join(tmp, 'host-budget.json');
            fs.writeFileSync(file, JSON.stringify(value));
            return file;
        };

        it('a missing PSI file refuses by default and names the config key that resolves it', () => {
            const verdict = check(noPsi);
            expect(verdict.failures.map((f) => f.reason)).toEqual(['reading_unavailable']);
            expect(verdict.failures[0].message).toContain('"notApplicable": ["psi"]');
        });

        it('notApplicable: ["psi"] runs the rest of the gate and says so', () => {
            const verdict = check(noPsi, { XTRM_HOST_BUDGET_CONFIG: configWith({ notApplicable: ['psi'] }) });
            expect(verdict.ok).toBe(true);
            expect(verdict.readings.notApplicable).toEqual(['psi']);
            expect(formatReadingsLine(verdict)).toContain('psi_full_avg10=n/a(config)');
            const refusing = check({ ...noPsi, load: '30 1 1 1/1 1' }, { XTRM_HOST_BUDGET_CONFIG: configWith({ notApplicable: ['psi'] }) });
            expect(refusing.failures.map((f) => f.reason)).toEqual(['load']);
            expect(formatHostBudgetRefusal(refusing, 'x')).toContain('not applicable (config): psi');
        });

        it('every reading can be marked not applicable, and an unknown name is refused with a warning', () => {
            const file = configWith({ notApplicable: ['psi', 'memAvailable', 'load1', 'agents'] });
            const verdict = check({ psi: null, memAvailableKb: null, load: null }, { XTRM_HOST_BUDGET_CONFIG: file });
            expect(verdict.ok).toBe(true);
            const bad = loadHostBudgetThresholds({ XTRM_HOST_BUDGET_CONFIG: configWith({ notApplicable: ['swap'] }) }, tmp);
            expect(bad.thresholds.notApplicable).toEqual([]);
            expect(bad.warnings[0]).toContain('notApplicable');
        });

        it('a read error other than "not marked" stays a refusal for the other readings', () => {
            const verdict = check({ psi: null, memAvailableKb: null }, { XTRM_HOST_BUDGET_CONFIG: configWith({ notApplicable: ['psi'] }) });
            expect(verdict.failures.map((f) => f.reason)).toEqual(['reading_unavailable']);
            expect(verdict.failures[0].threshold).toBe('MemAvailable');
        });
    });

    describe('thresholds config', () => {
        it('holds the doctrine limits by default', () => {
            const { thresholds, warnings } = loadHostBudgetThresholds({ XTRM_HOST_BUDGET_CONFIG: path.join(tmp, 'none.json') }, tmp);
            expect(thresholds).toMatchObject({ psiFullAvg10Max: 10, memAvailableMinGb: 4, load1Max: 20, agentCap: null });
            expect(warnings).toEqual([]);
        });

        it('reads overrides from the one config file and ignores a bad entry with a warning', () => {
            const file = path.join(tmp, 'host-budget.json');
            fs.writeFileSync(file, JSON.stringify({ load1Max: 25, agentCap: 'many', agentComms: ['pi'] }));
            const { thresholds, warnings } = loadHostBudgetThresholds({ XTRM_HOST_BUDGET_CONFIG: file }, tmp);
            expect(thresholds.load1Max).toBe(25);
            expect(thresholds.agentCap).toBeNull(); // a bad value never turns the cap on
            expect(thresholds.agentComms).toEqual(['pi']);
            expect(warnings).toHaveLength(1);
            expect(warnings[0]).toContain('agentCap');
        });

        it('agentCap in the config turns the cap on; null turns it off again; a bad value leaves it off', () => {
            const load = (value: unknown) => {
                const file = path.join(tmp, 'cap.json');
                fs.writeFileSync(file, JSON.stringify({ agentCap: value }));
                return loadHostBudgetThresholds({ XTRM_HOST_BUDGET_CONFIG: file }, tmp);
            };
            expect(load(25).thresholds.agentCap).toBe(25);
            expect(load(0).thresholds.agentCap).toBe(0);
            expect(load(null)).toMatchObject({ thresholds: { agentCap: null }, warnings: [] });
            expect(load(-3).warnings[0]).toContain('agentCap');
        });

        it('falls back to the defaults and warns when the file is not JSON', () => {
            const file = path.join(tmp, 'host-budget.json');
            fs.writeFileSync(file, '{nope');
            const { thresholds, warnings } = loadHostBudgetThresholds({ XTRM_HOST_BUDGET_CONFIG: file }, tmp);
            expect(thresholds.load1Max).toBe(20);
            expect(warnings[0]).toContain('not valid JSON');
        });

        it('the gate applies the config thresholds', () => {
            const file = path.join(tmp, 'host-budget.json');
            fs.writeFileSync(file, JSON.stringify({ load1Max: 2 }));
            const verdict = check({ load: '3 1 1 1/1 1' }, { XTRM_HOST_BUDGET_CONFIG: file });
            expect(verdict.failures.map((f) => f.reason)).toEqual(['load']);
        });
    });

    describe('operator override', () => {
        const refusing = (): FakeProc => ({ load: '30 1 1 1/1 1' });
        const deps = (extra: Record<string, unknown> = {}) => ({
            env: { XTRM_HOST_BUDGET_CONFIG: path.join(tmp, 'none.json') } as NodeJS.ProcessEnv,
            home: tmp,
            procRoot: makeProc(tmp, refusing()),
            uid,
            platform: 'linux' as const,
            now: () => new Date('2026-12-13T10:00:00Z'),
            ...extra,
        });

        it('refuses without an override', () => {
            const decision = enforceHostBudget({ subject: 'xt pi launch x' }, deps());
            expect(decision.action).toBe('refuse');
            expect(decision.message).toContain('load (load1) is above the limit (reading 30, required <= 20)');
            expect(fs.existsSync(hostBudgetOverrideLogPath(tmp))).toBe(false);
        });

        it('proceeds with an override and writes the audit log and the Issue Journal', () => {
            const journal = vi.fn(() => ({ status: 0 }));
            const decision = enforceHostBudget({ subject: 'xt pi launch x', overrideReason: 'operator ruled: urgent hotfix', issue: 'CORE-1' }, deps({ journal }));
            expect(decision).toMatchObject({ action: 'proceed', overridden: true });
            expect(decision.override).toMatchObject({ logged: true, journaled: true });
            const [line] = fs.readFileSync(hostBudgetOverrideLogPath(tmp), 'utf8').trim().split('\n');
            expect(JSON.parse(line)).toMatchObject({ ts: '2026-12-13T10:00:00.000Z', reason: 'operator ruled: urgent hotfix', subject: 'xt pi launch x', issue: 'CORE-1' });
            expect(journal).toHaveBeenCalledTimes(1);
            const args = (journal.mock.calls[0] as unknown as [string[], string])[0];
            expect(args).toEqual(['journal', 'append', 'CORE-1', '--kind', 'decision', '--summary-file', '-']);
            const summary = (journal.mock.calls[0] as unknown as string[])[1];
            expect(summary).toContain('operator ruled: urgent hotfix');
            expect(summary).toContain('load (30');
        });

        it('says so when the journal write failed; the launch still proceeds', () => {
            const decision = enforceHostBudget(
                { subject: 'xt pi launch x', overrideReason: 'r', issue: 'CORE-1' },
                deps({ journal: () => ({ status: 1, stderr: 'no such issue' }) }),
            );
            expect(decision.action).toBe('proceed');
            expect(decision.override?.journaled).toBe(false);
            expect(decision.message).toContain('journal NO');
            expect(decision.message).toContain('no such issue');
        });

        it('takes the override from the environment when no flag exists (attach, specialists host)', () => {
            const decision = enforceHostBudget(
                { subject: 'xt attach' },
                deps({ env: { XTRM_HOST_BUDGET_CONFIG: path.join(tmp, 'none.json'), XTRM_HOST_BUDGET_OVERRIDE: 'env reason' } }),
            );
            expect(decision).toMatchObject({ action: 'proceed', overridden: true });
        });

        it('records nothing when the gate is open', () => {
            const open = enforceHostBudget({ subject: 'x', overrideReason: 'unneeded' }, { ...deps(), procRoot: makeProc(tmp, {}) });
            expect(open).toMatchObject({ action: 'proceed', overridden: false });
            expect(fs.existsSync(hostBudgetOverrideLogPath(tmp))).toBe(false);
        });
    });

    describe('launchers refuse before creating anything', () => {
        let exit: ReturnType<typeof vi.spyOn>;
        let stderr: ReturnType<typeof vi.spyOn>;
        let stdout: ReturnType<typeof vi.spyOn>;
        const saved = {
            config: process.env.XTRM_HOST_BUDGET_CONFIG,
            path: process.env.PATH,
            home: process.env.HOME,
            cwd: process.cwd(),
        };
        let repo: string;

        const useConfig = (value: Record<string, unknown>): void => {
            const file = path.join(tmp, 'launcher-budget.json');
            fs.writeFileSync(file, JSON.stringify({ psiFullAvg10Max: 100, memAvailableMinGb: 0, load1Max: 1e9, agentCap: 1e9, ...value }));
            process.env.XTRM_HOST_BUDGET_CONFIG = file;
        };
        const errText = (): string => stderr.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');

        beforeEach(() => {
            // The launcher refuses a nested worktree before the gate, so it runs in a main checkout.
            repo = path.join(tmp, 'repo');
            fs.mkdirSync(repo);
            for (const args of [['init', '-q'], ['config', 'user.email', 't@t'], ['config', 'user.name', 't'], ['commit', '-q', '--allow-empty', '-m', 'init']]) {
                const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
                if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
            }
            const bin = path.join(tmp, 'bin');
            fs.mkdirSync(bin);
            fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
            process.env.PATH = `${bin}${path.delimiter}${saved.path}`;
            process.env.HOME = tmp;
            process.chdir(repo);
            useConfig({ agentCap: 0 });
            exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
            stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
            stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
        });
        afterEach(() => {
            process.chdir(saved.cwd);
            process.env.PATH = saved.path;
            process.env.HOME = saved.home;
            process.env.XTRM_HOST_BUDGET_CONFIG = saved.config;
            process.env.XTRM_HOST_BUDGET_QUIET = '1';
            vi.restoreAllMocks();
        });

        it('gateLaunchOnHostBudget exits 1 with the readings and emits the JSON refusal', () => {
            expect(() => gateLaunchOnHostBudget({ runtime: 'pi', structured: true, name: 'demo' })).toThrow('exit 1');
            expect(errText()).toMatch(/agent cap: live agent processes plus in-process activations; one more would pass the cap \(reading \d+ live/);
            expect(errText()).toContain('limits: ');
            const outcome = JSON.parse(String(stdout.mock.calls[0][0]));
            expect(outcome.reason_code).toBe('host_budget_agent_cap');
            expect(outcome.status).toBe('rejected');
        });

        it.each(['pi', 'claude'] as const)('xt %s launch is refused by the gate', async (runtime) => {
            await expect(launchWorktreeSession({ runtime, name: 'demo' })).rejects.toThrow('exit 1');
            expect(errText()).toContain('Host budget refuses xt ' + runtime + ' launch demo');
            expect(exit).toHaveBeenCalledWith(1);
        });

        it('xt codex launch is refused by the gate', async () => {
            await expect(launchCodexWorktreeSession({ name: 'demo', yolo: true, passthrough: [] })).rejects.toThrow('exit 1');
            expect(errText()).toContain('Host budget refuses xt codex launch demo');
        });

        it('an override proceeds past the gate, is logged, and the launch goes on to its next check', async () => {
            await expect(launchWorktreeSession({ runtime: 'pi', name: 'demo', role: 'no-such-role-s2920', overrideHostBudget: 'operator: urgent' })).rejects.toThrow('exit 1');
            expect(errText()).toContain('Host budget overridden for xt pi launch demo: "operator: urgent"');
            expect(errText()).not.toContain('Host budget refuses');
            const lines = fs.readFileSync(hostBudgetOverrideLogPath(tmp), 'utf8').trim().split('\n');
            expect(JSON.parse(lines[0])).toMatchObject({ reason: 'operator: urgent', subject: 'xt pi launch demo' });
        });

        it('an argument the launch refuses anyway records no override (the gate runs after cheap validation)', async () => {
            await expect(launchWorktreeSession({ runtime: 'pi', name: 'demo', layout: 'bad layout!', overrideHostBudget: 'operator: urgent' })).rejects.toThrow('exit 1');
            expect(errText()).not.toContain('Host budget');
            expect(fs.existsSync(hostBudgetOverrideLogPath(tmp))).toBe(false);
            await expect(launchCodexWorktreeSession({ name: 'demo', yolo: true, passthrough: [], layout: 'bad layout!', overrideHostBudget: 'x' })).rejects.toThrow('exit 1');
            expect(fs.existsSync(hostBudgetOverrideLogPath(tmp))).toBe(false);
        });

        it('a launch from inside a worktree is refused as nested before the gate', async () => {
            const wt = path.join(tmp, 'wt');
            const added = spawnSync('git', ['worktree', 'add', '-q', '-b', 'xt/x', wt], { cwd: repo, encoding: 'utf8' });
            expect(added.status).toBe(0);
            process.chdir(wt);
            await expect(launchWorktreeSession({ runtime: 'pi', name: 'demo', overrideHostBudget: 'r' })).rejects.toThrow('exit 1');
            expect(errText()).toContain('nested worktree');
            expect(fs.existsSync(hostBudgetOverrideLogPath(tmp))).toBe(false);
        });

        it('prints one dim line when the config marks a reading not applicable, and none otherwise', () => {
            const written: string[] = [];
            delete process.env.XTRM_HOST_BUDGET_QUIET;
            vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => { written.push(String(chunk)); return true; }) as never);
            useConfig({ notApplicable: ['psi'] });
            gateLaunchOnHostBudget({ runtime: 'pi', structured: false, name: 'demo' });
            expect(written.join('')).toMatch(/host budget: psi not applicable \(config\), not checked\n$/);
            expect(written.filter((line) => line.includes('not applicable'))).toHaveLength(1);
            written.length = 0;
            useConfig({});
            gateLaunchOnHostBudget({ runtime: 'pi', structured: false, name: 'demo' });
            expect(written.join('')).not.toContain('not applicable');
            // XTRM_HOST_BUDGET_QUIET=1 silences the notice and nothing else.
            written.length = 0;
            useConfig({ notApplicable: ['psi'] });
            process.env.XTRM_HOST_BUDGET_QUIET = '1';
            gateLaunchOnHostBudget({ runtime: 'pi', structured: false, name: 'demo' });
            expect(written.join('')).toBe('');
        });

        it('says so on stderr when the gate does not run off Linux', () => {
            const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
            Object.defineProperty(process, 'platform', { value: 'darwin' });
            try {
                gateLaunchOnHostBudget({ runtime: 'pi', structured: false, name: 'demo' });
            } finally {
                Object.defineProperty(process, 'platform', platform);
            }
            expect(errText()).toContain('host budget not enforced: host budget is read from /proc and applies on Linux only');
        });
    });
});
