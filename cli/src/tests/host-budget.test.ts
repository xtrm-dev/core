import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    DEFAULT_HOST_BUDGET,
    checkHostBudget,
    countAgentProcesses,
    enforceHostBudget,
    evaluateHostBudget,
    formatHostBudgetRefusal,
    gateLaunchOnHostBudget,
    hostBudgetOverrideLogPath,
    loadHostBudgetThresholds,
    parseLoad1,
    parseMemAvailableGb,
    parsePsiFullAvg10,
    type HostReadings,
} from '../core/host-budget.js';
import { launchWorktreeSession } from '../utils/worktree-session.js';
import { launchCodexWorktreeSession } from '../utils/codex-worktree-session.js';

const GIB_KB = 1024 * 1024;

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
            const verdict = check({ psi: 'full avg10=10.00 avg60=0\n', memAvailableKb: 4 * GIB_KB, load: '15.00 1 1 1/1 1', comms: Array(17).fill('pi') });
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

        it('refuses on load', () => {
            const verdict = check({ load: '15.01 1 1 1/1 1' });
            expect(verdict.failures.map((f) => f.reason)).toEqual(['load']);
            expect(verdict.failures[0]).toMatchObject({ reading: '15.01', threshold: '<= 15' });
        });

        it('refuses when the launch would pass the agent cap, naming the count by process', () => {
            const verdict = check({ comms: [...Array(10).fill('pi'), ...Array(8).fill('claude')] });
            expect(verdict.failures.map((f) => f.reason)).toEqual(['agent_cap']);
            expect(verdict.failures[0].reading).toContain('18 live');
            expect(verdict.failures[0].reading).toContain('pi=10');
        });

        it('lists every failing reading, not the first', () => {
            const verdict = check({ psi: 'full avg10=30 avg60=0\n', memAvailableKb: GIB_KB, load: '40 1 1 1/1 1', comms: Array(20).fill('pi') });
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
            const verdict = check({ load: '22.5 1 1 1/1 1', comms: ['pi'] });
            const text = formatHostBudgetRefusal(verdict, 'xt pi launch demo');
            expect(text).toContain('xt pi launch demo');
            expect(text).toContain('load (load1) is above the limit (reading 22.50, required <= 15)');
            expect(text).toContain('readings: psi_full_avg10=0.14 mem_available_gb=8 load1=22.50 agents=1');
            expect(text).toContain('limits: psi_full_avg10<=10 mem_available>=4GiB load1<=15 agents<18');
            expect(text).toContain('--override-host-budget');
        });

        it('evaluateHostBudget is pure over readings', () => {
            const readings: HostReadings = { psiFullAvg10: 0, memAvailableGb: 100, load1: 0, agentProcesses: 0, agentBreakdown: {} };
            expect(evaluateHostBudget(readings, DEFAULT_HOST_BUDGET)).toEqual([]);
        });
    });

    describe('thresholds config', () => {
        it('holds the doctrine limits by default', () => {
            const { thresholds, warnings } = loadHostBudgetThresholds({ XTRM_HOST_BUDGET_CONFIG: path.join(tmp, 'none.json') }, tmp);
            expect(thresholds).toMatchObject({ psiFullAvg10Max: 10, memAvailableMinGb: 4, load1Max: 15, agentCap: 18 });
            expect(warnings).toEqual([]);
        });

        it('reads overrides from the one config file and ignores a bad entry with a warning', () => {
            const file = path.join(tmp, 'host-budget.json');
            fs.writeFileSync(file, JSON.stringify({ load1Max: 20, agentCap: 'many', agentComms: ['pi'] }));
            const { thresholds, warnings } = loadHostBudgetThresholds({ XTRM_HOST_BUDGET_CONFIG: file }, tmp);
            expect(thresholds.load1Max).toBe(20);
            expect(thresholds.agentCap).toBe(18);
            expect(thresholds.agentComms).toEqual(['pi']);
            expect(warnings).toHaveLength(1);
            expect(warnings[0]).toContain('agentCap');
        });

        it('falls back to the defaults and warns when the file is not JSON', () => {
            const file = path.join(tmp, 'host-budget.json');
            fs.writeFileSync(file, '{nope');
            const { thresholds, warnings } = loadHostBudgetThresholds({ XTRM_HOST_BUDGET_CONFIG: file }, tmp);
            expect(thresholds.load1Max).toBe(15);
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
            expect(decision.message).toContain('load (load1) is above the limit (reading 30, required <= 15)');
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
        const saved = process.env.XTRM_HOST_BUDGET_CONFIG;

        beforeEach(() => {
            const strict = path.join(tmp, 'strict.json');
            fs.writeFileSync(strict, JSON.stringify({ psiFullAvg10Max: 100, memAvailableMinGb: 0, load1Max: 1e9, agentCap: 0 }));
            process.env.XTRM_HOST_BUDGET_CONFIG = strict;
            exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
            stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
            stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
        });
        afterEach(() => {
            process.env.XTRM_HOST_BUDGET_CONFIG = saved;
            vi.restoreAllMocks();
        });

        it('gateLaunchOnHostBudget exits 1 with the readings and emits the JSON refusal', () => {
            expect(() => gateLaunchOnHostBudget({ runtime: 'pi', structured: true, name: 'demo' })).toThrow('exit 1');
            const text = stderr.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
            expect(text).toMatch(/agent cap: live agent processes; one more would pass the cap \(reading \d+ live/);
            expect(text).toContain('limits: ');
            const outcome = JSON.parse(String(stdout.mock.calls[0][0]));
            expect(outcome.reason_code).toBe('host_budget_agent_cap');
            expect(outcome.status).toBe('rejected');
        });

        it.each(['pi', 'claude'] as const)('xt %s launch is refused by the gate', async (runtime) => {
            await expect(launchWorktreeSession({ runtime, name: 'demo' })).rejects.toThrow('exit 1');
            expect(stderr.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')).toContain('Host budget refuses xt ' + runtime + ' launch demo');
            expect(exit).toHaveBeenCalledWith(1);
        });

        it('xt codex launch is refused by the gate', async () => {
            await expect(launchCodexWorktreeSession({ name: 'demo', yolo: true, passthrough: [] })).rejects.toThrow('exit 1');
            expect(stderr.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')).toContain('Host budget refuses xt codex launch demo');
        });
    });
});
