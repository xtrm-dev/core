import { afterEach, describe, expect, it, vi } from 'vitest';
import { createReviewCommand, runMergeReady, type MergeReadyIo } from '../commands/review.js';
import { DEFAULT_ROLE_MAP } from '../core/identity-roles.js';
import { GitHubAppError } from '../core/github-apps.js';

describe('xt review prepare command', () => {
    const exitBefore = process.exitCode;
    afterEach(() => {
        process.exitCode = exitBefore;
        vi.restoreAllMocks();
    });

    it('registers prepare under review', () => {
        const review = createReviewCommand('1.2.3');
        expect(review.name()).toBe('review');
        const prepare = review.commands.find(c => c.name() === 'prepare');
        expect(prepare).toBeDefined();
        const flags = prepare!.options.map(o => o.long);
        expect(flags).toEqual(expect.arrayContaining(['--repo', '--from', '--to', '--out', '--json']));
    });

    it.each([
        [['prepare'], /give a pull request number/],
        [['prepare', 'abc'], /invalid pull request number/],
        [['prepare', '5', '--from', 'a', '--to', 'b'], /either <pr> or --from\/--to/],
        [['prepare', '--from', 'a'], /--from and --to must be given together/],
    ])('exits 2 with a message for invalid input %j', async (args, message) => {
        const errors: string[] = [];
        vi.spyOn(console, 'error').mockImplementation((...v: unknown[]) => { errors.push(v.map(String).join(' ')); });
        process.exitCode = 0;
        await createReviewCommand().parseAsync(['node', 'xt-review', ...args]);
        expect(process.exitCode).toBe(2);
        expect(errors.join('\n')).toMatch(message);
    });

    it('registers merge-ready under review with the documented flags', () => {
        const review = createReviewCommand('1.2.3');
        const ready = review.commands.find(c => c.name() === 'merge-ready');
        expect(ready).toBeDefined();
        const flags = ready!.options.map(o => o.long);
        expect(flags).toEqual(expect.arrayContaining(['--repo', '--dry-run', '--method', '--classes', '--json']));
    });

    it.each([
        [['merge-ready', 'abc', '--repo', 'o/r'], /invalid pull request number/],
        [['merge-ready', '--method', 'fast-forward', '--repo', 'o/r'], /unknown merge method/],
        [['merge-ready', '--classes', 'low,extreme', '--repo', 'o/r'], /unknown risk class/],
    ])('merge-ready exits 2 with a message for invalid input %j', async (args, message) => {
        const errors: string[] = [];
        vi.spyOn(console, 'error').mockImplementation((...v: unknown[]) => { errors.push(v.map(String).join(' ')); });
        process.exitCode = 0;
        await createReviewCommand().parseAsync(['node', 'xt-review', ...args]);
        expect(process.exitCode).toBe(2);
        expect(errors.join('\n')).toMatch(message);
    });
});

describe('xt review merge-ready role and token refusals (CORE-2916)', () => {
    const opts = { repo: 'xtrm-dev/core', method: 'merge', classes: 'low,standard' };
    const calls: string[][] = [];
    function io(over: Partial<MergeReadyIo> = {}): Partial<MergeReadyIo> {
        calls.length = 0;
        return {
            run: (cmd, args) => {
                calls.push([cmd, ...args]);
                return { status: 1, stdout: '', stderr: 'not reached', error: null, timedOut: false };
            },
            env: { XTRM_MERGE_GUARD: 'on', SUBSTRATE_HOLDER: 'worker' },
            loadMap: () => DEFAULT_ROLE_MAP,
            mintToken: async () => 'ghs_token',
            readMemory: () => ({ psiFullAvg10: 0, memAvailableKb: 16 * 1024 * 1024 }),
            ghBinary: () => 'gh-real',
            ...over,
        };
    }

    it('refuses the reviewer role before any GitHub call', async () => {
        await expect(runMergeReady([], opts, io({ env: { XTRM_MERGE_GUARD: 'on', SUBSTRATE_HOLDER: 'r', XTRM_ROLE: 'reviewer' } })))
            .rejects.toThrow(/reviewer role may not merge/);
        expect(calls).toHaveLength(0);
    });

    it('refuses an unresolved role', async () => {
        await expect(runMergeReady([], opts, io({ env: { XTRM_MERGE_GUARD: 'on', SUBSTRATE_HOLDER: 'x', XTRM_ROLE: 'no-such-role' } })))
            .rejects.toThrow(/unresolved role may not merge/);
        expect(calls).toHaveLength(0);
    });

    it('refuses an invalid role map', async () => {
        await expect(runMergeReady([], opts, io({ loadMap: () => null }))).rejects.toThrow(/role map is invalid/);
        expect(calls).toHaveLength(0);
    });

    it('refuses when the reviewer token cannot be minted (the guard fails closed)', async () => {
        const failing = io({ mintToken: async () => { throw new GitHubAppError('no installation for xtrm-dev'); } });
        await expect(runMergeReady([], opts, failing)).rejects.toThrow(/cannot mint the reviewer token: no installation for xtrm-dev/);
        expect(calls).toHaveLength(0);
    });

    it('does not mint a token or read GitHub when the guard is off: the sweep refuses', async () => {
        let minted = false;
        const result = await runMergeReady([], opts, io({
            env: { SUBSTRATE_HOLDER: 'worker' },
            mintToken: async () => { minted = true; return 't'; },
        }));
        expect(minted).toBe(false);
        expect(result.error).toMatch(/guard is off/);
        expect(calls).toHaveLength(0);
    });
});

