import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createBudgetCommand } from '../commands/budget.js';

/**
 * CORE-2920 review: `xt budget check --json` is the cross-repo contract the specialists dispatch
 * parses (`xtrm.host-budget.v1`). These tests run the real command and pin the answer: the schema,
 * the `action` and `failures[]` fields, the exit code and a stdout that holds the JSON object only.
 */
describe('xt budget check', () => {
    let tmp: string;
    const saved = { config: process.env.XTRM_HOST_BUDGET_CONFIG, home: process.env.HOME, exitCode: process.exitCode };

    beforeEach(() => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-cmd-'));
        process.env.HOME = tmp;
        process.exitCode = undefined;
    });
    afterEach(() => {
        process.env.XTRM_HOST_BUDGET_CONFIG = saved.config;
        process.env.HOME = saved.home;
        process.exitCode = saved.exitCode;
        vi.restoreAllMocks();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    const run = async (config: Record<string, unknown>, args: string[]): Promise<{ stdout: string; stderr: string; code: number | undefined }> => {
        const file = path.join(tmp, 'budget.json');
        fs.writeFileSync(file, JSON.stringify(config));
        process.env.XTRM_HOST_BUDGET_CONFIG = file;
        let stdout = '';
        let stderr = '';
        vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { stdout += `${a.join(' ')}\n`; });
        vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { stderr += `${a.join(' ')}\n`; });
        await createBudgetCommand().parseAsync(['check', ...args], { from: 'user' });
        const code = typeof process.exitCode === 'number' ? process.exitCode : undefined;
        process.exitCode = undefined;
        return { stdout, stderr, code };
    };
    const open = { psiFullAvg10Max: 100, memAvailableMinGb: 0, load1Max: 1e9, agentCap: 1e9, notApplicable: ['psi'] };

    it('an open gate answers one JSON object on stdout and exits 0', async () => {
        const { stdout, stderr, code } = await run(open, ['--json', '--subject', 'specialist_dispatch worker']);
        expect(code ?? 0).toBe(0);
        expect(stderr).toBe('');
        const answer = JSON.parse(stdout);
        expect(answer).toMatchObject({ schema: 'xtrm.host-budget.v1', ok: true, action: 'proceed', overridden: false, subject: 'specialist_dispatch worker', failures: [] });
        expect(answer.readings.notApplicable).toEqual(['psi']);
        expect(answer.thresholds.agentCap).toBe(1e9);
        expect(typeof answer.config).toBe('string');
    });

    it('a refusing gate answers the failures with reading, threshold and message, and exits 1', async () => {
        const { stdout, code } = await run({ ...open, agentCap: 0 }, ['--json']);
        expect(code).toBe(1);
        const answer = JSON.parse(stdout);
        expect(answer).toMatchObject({ schema: 'xtrm.host-budget.v1', ok: false, action: 'refuse' });
        expect(answer.failures).toHaveLength(1);
        expect(answer.failures[0]).toEqual({
            reason: 'agent_cap',
            reading: expect.stringMatching(/^\d+ live/),
            threshold: '< 0 before a launch',
            message: expect.stringContaining('agent cap'),
        });
    });

    it('an override proceeds, answers overridden:true with the record, and exits 0', async () => {
        const { stdout, code } = await run({ ...open, agentCap: 0 }, ['--json', '--override', 'operator ruled', '--subject', 'x']);
        expect(code ?? 0).toBe(0);
        const answer = JSON.parse(stdout);
        expect(answer).toMatchObject({ ok: true, action: 'proceed', overridden: true, override: { logged: true } });
        expect(answer.failures).toHaveLength(1);
        expect(fs.readFileSync(path.join(tmp, '.xtrm', 'state', 'host-budget-overrides.jsonl'), 'utf8')).toContain('operator ruled');
    });

    it('prints the readings and exits 1 in text mode', async () => {
        const { stderr, stdout, code } = await run({ ...open, agentCap: 0 }, ['--subject', 'a launch']);
        expect(code).toBe(1);
        expect(stdout).toBe('');
        expect(stderr).toContain('Host budget refuses a launch');
        expect(stderr).toContain('readings: ');
    });
});
