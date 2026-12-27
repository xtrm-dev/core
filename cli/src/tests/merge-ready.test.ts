// CORE-2916: the auto-merge sweep. Every case runs the REAL merge guard against a
// fake GitHub, so the refusals below are the guard's own, not a stub's. The fake
// `gh` records every `pr merge` call: a refused case must show zero of them.

import { describe, expect, it } from 'vitest';

import { mergeReadySweep, evaluateCi, evaluateMemoryGate, parseMemoryReading, type MergeReadyDeps, type MergeReadyOptions, type MemoryReading } from '../core/merge-ready.js';
import { MERGE_READY_CONFIG_PATH, parseMergeReadyConfig, expectedSkipsForBranch, readExpectedSkips } from '../core/merge-ready-config.js';
import type { RunResult, Runner } from '../core/review-prepare/runner.js';

const HEAD = 'abcdef0123456789abcdef0123456789abcdef01';
const OLD = '0123456789abcdef0123456789abcdef01234567';
const REPO = 'xtrm-dev/core';
const ISSUE = 'CORE-9999';
const BOT = 'xtrm-reviewer[bot]';
const GOOD_MEMORY: MemoryReading = { psiFullAvg10: 0.5, memAvailableKb: 12 * 1024 * 1024 };

const ok = (stdout = ''): RunResult => ({ status: 0, stdout, stderr: '', error: null, timedOut: false });
const fail = (stderr: string, status = 1): RunResult => ({ status, stdout: '', stderr, error: null, timedOut: false });

interface Scenario {
    state?: string;
    isDraft?: boolean;
    base?: string;
    defaultBranch?: string;
    /** Raw `.xtrm/config/merge-ready.json` returned for the base branch; undefined = 404. */
    config?: string;
    /** Configs keyed by the ref requested through `gh api .../contents/...?ref=` (for base-vs-head tests). */
    configsByRef?: Record<string, string>;
    head?: string;
    /** Head returned by the second `gh pr view` (the pre-merge re-read). */
    headOnReread?: string;
    labels?: string[];
    body?: string;
    files?: Array<{ path: string; previousPath?: string; additions: number; deletions: number }>;
    /** Body returned to the sweep's `gh pr view`; the guard reads `body`. */
    viewBody?: string;
    reviewDecision?: string;
    latestReviews?: unknown[];
    /** `sb journal append` (the merge receipt) fails. */
    receiptFails?: boolean;
    openPrCount?: number;
    filesFail?: boolean;
    rollup?: unknown[];
    required?: string[] | 'unknown';
    scrutiny?: string;
    /** `gh pr merge` result. */
    mergeResult?: RunResult;
    reviews?: unknown[];
    pullHead?: string;
    issueLookup?: 'verified' | 'missing' | 'absent';
    journal?: unknown[];
    memory?: MemoryReading;
    env?: NodeJS.ProcessEnv;
    openPrs?: number[];
}

const SUCCESS_CHECK = { __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' };

function review(state: string, options: { head?: string; at?: string; id?: number } = {}) {
    const head = options.head ?? HEAD;
    return {
        id: options.id ?? 1,
        state,
        body: [
            `Review by pr-reviewer (some-model) at head ${head.slice(0, 12)}`,
            `Agent xtrm-xt-pi-reviewer-1 · run run1 · Issue ${ISSUE}`,
            `<!-- agent=reviewer-1 run=run1 issue=${ISSUE} -->`,
            '',
            '- Verdict: PASS',
        ].join('\n'),
        commit_id: head,
        submitted_at: options.at ?? '2026-12-13T10:00:00Z',
        html_url: 'https://github.com/xtrm-dev/core/pull/42#pullrequestreview-1',
        user: { login: BOT },
    };
}

function build(s: Scenario = {}) {
    const mergeCalls: string[][] = [];
    const sbCalls: string[][] = [];
    const ghCalls: string[][] = [];
    let viewCount = 0;
    const body = s.body ?? `<!-- xtrm issue=${ISSUE} holder=worker run=run1 -->`;
    const head = s.head ?? HEAD;

    const run: Runner = (cmd, args) => {
        if (cmd === 'gh-real') {
            mergeCalls.push(args);
            return s.mergeResult ?? ok();
        }
        if (cmd === 'sb') {
            sbCalls.push(args);
            if (args[0] === 'issue' && args[1] === 'show') {
                return ok(JSON.stringify({ ok: true, data: { humanRef: args[2], contract: { scrutiny: s.scrutiny ?? 'MEDIUM' } } }));
            }
            return fail('unexpected sb call');
        }
        ghCalls.push(args);
        if (args[0] === 'repo' && args[1] === 'view') return ok(`${s.defaultBranch ?? 'master'}\n`);
        if (args[0] === 'pr' && args[1] === 'list') {
            const numbers = s.openPrCount ? Array.from({ length: s.openPrCount }, (_, i) => i + 1) : (s.openPrs ?? [42]);
            return ok(JSON.stringify(numbers.map((number) => ({ number }))));
        }
        if (args[0] === 'api' && args[2]?.includes('/files')) {
            if (s.filesFail) return fail('rate limited');
            const files = s.files ?? [{ path: 'cli/src/core/thing.ts', additions: 20, deletions: 5 }];
            return ok(files.map((f) => JSON.stringify({ filename: f.path, previous_filename: f.previousPath, additions: f.additions, deletions: f.deletions })).join('\n'));
        }
        if (args[0] === 'api' && args.some((a) => a.includes(`/contents/${MERGE_READY_CONFIG_PATH}`))) {
            const endpoint = args.find((a) => a.includes(`/contents/${MERGE_READY_CONFIG_PATH}`)) ?? '';
            const ref = decodeURIComponent(endpoint.split('?ref=')[1] ?? '');
            const raw = s.configsByRef ? s.configsByRef[ref] : (ref === (s.base ?? s.defaultBranch ?? 'master') ? s.config : undefined);
            if (raw === undefined) return fail('gh: Not Found (HTTP 404)', 1);
            return ok(raw);
        }
        if (args[0] === 'pr' && args[1] === 'checks') {
            if (s.required === 'unknown') return fail('boom');
            return ok(JSON.stringify((s.required ?? ['ci']).map((name) => ({ name }))));
        }
        if (args[0] === 'pr' && args[1] === 'view') {
            viewCount += 1;
            return ok(JSON.stringify({
                number: 42,
                state: s.state ?? 'OPEN',
                isDraft: s.isDraft ?? false,
                baseRefName: s.base ?? s.defaultBranch ?? 'master',
                headRefOid: viewCount > 1 ? (s.headOnReread ?? head) : head,
                labels: (s.labels ?? []).map((name) => ({ name })),
                body: s.viewBody ?? body,
                statusCheckRollup: s.rollup ?? [SUCCESS_CHECK],
                reviewDecision: s.reviewDecision ?? '',
                latestReviews: s.latestReviews ?? [],
            }));
        }
        return fail(`unexpected gh call ${args.join(' ')}`);
    };

    const guardSbCalls: string[][] = [];
    const runSb = (_cmd: string, args: string[]) => {
        guardSbCalls.push(args);
        if (args[0] === 'issue' && args[1] === 'show') {
            const lookup = s.issueLookup ?? 'verified';
            if (lookup === 'absent') return { status: null, stdout: '', stderr: '' };
            if (lookup === 'missing') return { status: 1, stdout: JSON.stringify({ ok: false, error: `unresolvable ref: ${args[2]}` }), stderr: '' };
            return { status: 0, stdout: JSON.stringify({ ok: true, data: { humanRef: args[2] } }), stderr: '' };
        }
        if (args[0] === 'journal' && args[1] === 'show') return { status: 0, stdout: JSON.stringify({ ok: true, data: s.journal ?? [] }), stderr: '' };
        if (args[0] === 'project' && args[1] === 'list') return { status: 0, stdout: JSON.stringify({ ok: true, data: [] }), stderr: '' };
        if (args[0] === 'journal' && args[1] === 'append') {
            return s.receiptFails ? { status: 1, stdout: '', stderr: 'journal locked' } : { status: 0, stdout: '{"ok":true}', stderr: '' };
        }
        return { status: 1, stdout: '', stderr: 'unexpected' };
    };

    const github = async (url: string) => {
        const full = url.replace('https://api.github.com', '');
        if (full.startsWith(`/repos/${REPO}/pulls/42/reviews`)) {
            return { status: 200, json: async () => s.reviews ?? [review('APPROVED')] };
        }
        if (full === `/repos/${REPO}/pulls/42`) {
            return { status: 200, json: async () => ({ head: { sha: s.pullHead ?? head, ref: 'xt/x' }, body }) };
        }
        return { status: 500, json: async () => ({}) };
    };

    const env: NodeJS.ProcessEnv = s.env ?? { XTRM_MERGE_GUARD: 'on' };
    const deps: MergeReadyDeps = {
        run,
        cwd: '/tmp',
        ghBinary: 'gh-real',
        env,
        readMemory: () => s.memory ?? GOOD_MEMORY,
        guard: {
            token: 'ghs_token',
            apiBase: 'https://api.github.com',
            fetch: github as never,
            runSb,
            env,
            cwd: '/tmp',
            roleMap: null,
        },
    };
    return { deps, mergeCalls, sbCalls, guardSbCalls, ghCalls };
}

const OPTIONS: MergeReadyOptions = { repo: REPO, prs: [42], dryRun: false, method: 'merge', classes: ['low', 'standard'] };

async function sweep(s: Scenario = {}, options: Partial<MergeReadyOptions> = {}) {
    const harness = build(s);
    const result = await mergeReadySweep({ ...OPTIONS, ...options }, harness.deps);
    return { ...harness, result, outcome: result.outcomes[0] };
}

describe('merge-ready: the merge path', () => {
    it('merges a standard PR approved at the head with green CI, pinned to the head, and journals it', async () => {
        const { mergeCalls, guardSbCalls, outcome } = await sweep();
        expect(outcome.code).toBe('merged');
        expect(outcome.class).toBe('standard');
        expect(mergeCalls).toEqual([['pr', 'merge', '42', '--repo', REPO, '--merge', '--match-head-commit', HEAD]]);
        const appended = guardSbCalls.find((a) => a[0] === 'journal' && a[1] === 'append');
        expect(appended).toBeDefined();
        expect(appended).toContain(ISSUE);
        expect(appended?.join(' ')).toMatch(/github-merge/);
    });

    it('merges a docs-only PR as low, even under HIGH Issue scrutiny', async () => {
        const { mergeCalls, outcome } = await sweep({
            files: [{ path: 'docs/plans/x/README.md', additions: 30, deletions: 2 }],
            scrutiny: 'HIGH',
        });
        expect(outcome.code).toBe('merged');
        expect(outcome.class).toBe('low');
        expect(mergeCalls).toHaveLength(1);
    });

    it('discovers open PRs when none are named', async () => {
        const { result, mergeCalls } = await sweep({ openPrs: [42] }, { prs: [] });
        expect(result.outcomes.map((o) => o.pr)).toEqual([42]);
        expect(mergeCalls).toHaveLength(1);
    });

    it('--dry-run reports would_merge and merges nothing', async () => {
        const { outcome, mergeCalls, guardSbCalls } = await sweep({}, { dryRun: true });
        expect(outcome.code).toBe('would_merge');
        expect(mergeCalls).toHaveLength(0);
        expect(guardSbCalls.some((a) => a[0] === 'journal' && a[1] === 'append')).toBe(false);
    });

    it('uses the requested merge method', async () => {
        const { mergeCalls } = await sweep({}, { method: 'squash' });
        expect(mergeCalls[0]).toContain('--squash');
    });
});

describe('merge-ready: refusals that never merge', () => {
    it.each([
        ['a high-class PR (guard path)', { files: [{ path: 'cli/src/core/merge-guard.ts', additions: 3, deletions: 1 }] }, 'class_not_allowed'],
        ['a high-class PR (CI workflow)', { files: [{ path: '.github/workflows/ci.yml', additions: 3, deletions: 1 }] }, 'class_not_allowed'],
        ['an executable change under HIGH scrutiny', { scrutiny: 'HIGH' }, 'class_not_allowed'],
        ['an executable change under CRITICAL scrutiny', { scrutiny: 'CRITICAL' }, 'class_not_allowed'],
        ['a PR too large for standard', { files: [{ path: 'cli/src/core/big.ts', additions: 500, deletions: 0 }] }, 'class_not_allowed'],
        ['a PR with no listed files', { files: [] }, 'class_not_allowed'],
        ['a deploy label', { labels: ['deploy'] }, 'manual_label'],
        ['a promotion label', { labels: ['Promotion'] }, 'manual_label'],
        ['a cross-workstream label', { labels: ['cross-workstream'] }, 'manual_label'],
        ['the no-auto-merge label', { labels: ['no-auto-merge'] }, 'manual_label'],
        ['a PR that targets stable, not the default branch', { base: 'stable' }, 'wrong_base'],
        ['a draft PR', { isDraft: true }, 'draft'],
        ['a closed PR', { state: 'CLOSED' }, 'not_open'],
    ] as Array<[string, Scenario, string]>)('refuses %s', async (_name, scenario, code) => {
        const { outcome, mergeCalls } = await sweep(scenario);
        expect(outcome.code).toBe(code);
        expect(outcome.status).not.toBe('merged');
        expect(mergeCalls).toHaveLength(0);
    });

    it('does not merge when the head moved after the approval (the review is at an older head)', async () => {
        const { outcome, mergeCalls } = await sweep({ reviews: [review('APPROVED', { head: OLD })] });
        expect(outcome.code).toBe('guard_refused');
        expect(outcome.detail).toMatch(/not at the current head/);
        expect(mergeCalls).toHaveLength(0);
    });

    it('does not merge when the head moves between the guard and the merge', async () => {
        const { outcome, mergeCalls } = await sweep({ headOnReread: OLD });
        expect(outcome.code).toBe('head_moved');
        expect(mergeCalls).toHaveLength(0);
    });

    it('does not merge when the checks were read at a different head than the guard approved', async () => {
        const { outcome, mergeCalls } = await sweep({ pullHead: OLD, reviews: [review('APPROVED', { head: OLD })] });
        expect(outcome.code).toBe('head_moved');
        expect(mergeCalls).toHaveLength(0);
    });

    it.each([
        ['no review', { reviews: [] }],
        ['changes requested', { reviews: [review('CHANGES_REQUESTED')] }],
        ['a review by someone else', { reviews: [{ ...review('APPROVED'), user: { login: 'someone' } }] }],
    ] as Array<[string, Scenario]>)('refuses on %s (the guard)', async (_name, scenario) => {
        const { outcome, mergeCalls } = await sweep(scenario);
        expect(outcome.code).toBe('guard_refused');
        expect(mergeCalls).toHaveLength(0);
    });

    it('refuses a PR body without an Issue marker (the guard)', async () => {
        const { outcome, mergeCalls } = await sweep({ body: 'no marker here' });
        expect(outcome.code).toBe('guard_refused');
        expect(mergeCalls).toHaveLength(0);
    });

    it('leaves a PARTIAL review accepted by a coordinator decision to a human', async () => {
        const decision = {
            kind: 'decision',
            createdAt: Date.parse('2026-12-13T11:00:00Z'),
            participantId: 'coordinator',
            semantic: { head: HEAD.slice(0, 12), pr: 42 },
        };
        const { outcome, mergeCalls } = await sweep({ reviews: [review('COMMENTED')], journal: [decision] });
        expect(outcome.code).toBe('not_approved');
        expect(mergeCalls).toHaveLength(0);
    });

    it('refuses an Issue that Substrate cannot confirm at the sweep gate (the guard only warns)', async () => {
        const { outcome, mergeCalls } = await sweep({ issueLookup: 'absent' });
        expect(outcome.code).toBe('issue_unverified');
        expect(mergeCalls).toHaveLength(0);
    });

    it('refuses an Issue that does not exist at the guard', async () => {
        const { outcome, mergeCalls } = await sweep({ issueLookup: 'missing' });
        expect(outcome.code).toBe('guard_refused');
        expect(mergeCalls).toHaveLength(0);
    });

    it.each([
        ['a failing check', [SUCCESS_CHECK, { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE' }]],
        ['a pending check', [SUCCESS_CHECK, { __typename: 'CheckRun', name: 'lint', status: 'IN_PROGRESS', conclusion: '' }]],
        ['no checks at all', []],
        ['only skipped checks', [{ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SKIPPED' }]],
        ['a failing status context', [SUCCESS_CHECK, { __typename: 'StatusContext', context: 'legacy', state: 'FAILURE' }]],
    ] as Array<[string, unknown[]]>)('refuses on %s', async (_name, rollup) => {
        const { outcome, mergeCalls } = await sweep({ rollup });
        expect(outcome.code).toBe('ci_not_green');
        expect(mergeCalls).toHaveLength(0);
    });

    it('refuses when a required check has no success', async () => {
        const { outcome, mergeCalls } = await sweep({ required: ['ci', 'pr-review-gate'] });
        expect(outcome.code).toBe('ci_not_green');
        expect(outcome.detail).toMatch(/pr-review-gate/);
        expect(mergeCalls).toHaveLength(0);
    });

    it('refuses when the required checks cannot be read (a missing required job would go unseen)', async () => {
        const { outcome, mergeCalls } = await sweep({ required: 'unknown' });
        expect(outcome.code).toBe('ci_not_green');
        expect(outcome.detail).toMatch(/could not be read/);
        expect(mergeCalls).toHaveLength(0);
    });

    it('refuses a skipped check even when another check succeeded and nothing is required', async () => {
        const { outcome, mergeCalls } = await sweep({
            required: [],
            rollup: [
                { __typename: 'CheckRun', name: 'test (24.x, 3.11)', status: 'COMPLETED', conclusion: 'SKIPPED' },
                { __typename: 'CheckRun', name: 'Semgrep scan', status: 'COMPLETED', conclusion: 'SUCCESS' },
            ],
        });
        expect(outcome.code).toBe('ci_not_green');
        expect(outcome.detail).toMatch(/test \(24\.x, 3\.11\) skipped/);
        expect(mergeCalls).toHaveLength(0);
    });

    it('accepts a skipped check that is not required and declared as an expected skip for the PR base branch', async () => {
        const { outcome, mergeCalls } = await sweep({
            defaultBranch: 'main',
            base: 'main',
            required: ['ci'],
            config: JSON.stringify({
                expectedSkips: {
                    main: ['Heavy build, bundle scan & database', 'Preview release-notes fragment'],
                },
            }),
            rollup: [
                SUCCESS_CHECK,
                { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' },
                { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' },
                { __typename: 'CheckRun', name: 'Heavy build, bundle scan & database', status: 'COMPLETED', conclusion: 'SKIPPED' },
                { __typename: 'CheckRun', name: 'Preview release-notes fragment', status: 'COMPLETED', conclusion: 'SKIPPED' },
            ],
        }, { dryRun: true });
        expect(outcome.code).toBe('would_merge');
        expect(outcome.status).toBe('would_merge');
        expect(mergeCalls).toHaveLength(0);
    });

    it('refuses a skipped check that is not listed as an expected skip, naming it', async () => {
        const { outcome, mergeCalls } = await sweep({
            required: ['ci'],
            config: JSON.stringify({ expectedSkips: { master: ['other check'] } }),
            rollup: [
                SUCCESS_CHECK,
                { __typename: 'CheckRun', name: 'Heavy build, bundle scan & database', status: 'COMPLETED', conclusion: 'SKIPPED' },
            ],
        });
        expect(outcome.code).toBe('ci_not_green');
        expect(outcome.detail).toMatch(/Heavy build, bundle scan & database skipped/);
        expect(mergeCalls).toHaveLength(0);
    });

    it('refuses a skipped check listed as an expected skip when the branch requires it', async () => {
        const { outcome, mergeCalls } = await sweep({
            required: ['ci', 'Heavy build, bundle scan & database'],
            config: JSON.stringify({ expectedSkips: { master: ['Heavy build, bundle scan & database'] } }),
            rollup: [
                SUCCESS_CHECK,
                { __typename: 'CheckRun', name: 'Heavy build, bundle scan & database', status: 'COMPLETED', conclusion: 'SKIPPED' },
            ],
        });
        expect(outcome.code).toBe('ci_not_green');
        expect(outcome.detail).toMatch(/Heavy build, bundle scan & database skipped/);
        expect(mergeCalls).toHaveLength(0);
    });

    it.each([
        ['missing', undefined],
        ['invalid JSON', '{not json'],
        ['invalid shape', JSON.stringify({ expectedSkips: { master: 'not an array' } })],
        ['non-object root', JSON.stringify(['expected'] )],
    ] as Array<[string, string | undefined]>)('refuses a skipped check when the config is %s (fail closed)', async (_name, config) => {
        const { outcome, mergeCalls } = await sweep({
            required: ['ci'],
            config,
            rollup: [
                SUCCESS_CHECK,
                { __typename: 'CheckRun', name: 'expected job', status: 'COMPLETED', conclusion: 'SKIPPED' },
            ],
        });
        expect(outcome.code).toBe('ci_not_green');
        expect(outcome.detail).toMatch(/expected job skipped/);
        expect(mergeCalls).toHaveLength(0);
    });

    it('still refuses pending and failing checks even when their names are listed as expected skips', async () => {
        const config = JSON.stringify({ expectedSkips: { master: ['lint', 'pending job'] } });
        const pending = await sweep({
            config,
            rollup: [
                SUCCESS_CHECK,
                { __typename: 'CheckRun', name: 'pending job', status: 'IN_PROGRESS', conclusion: '' },
            ],
        });
        expect(pending.outcome.code).toBe('ci_not_green');
        expect(pending.outcome.detail).toMatch(/pending job pending/);
        expect(pending.mergeCalls).toHaveLength(0);
        const failing = await sweep({
            config,
            rollup: [
                SUCCESS_CHECK,
                { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE' },
            ],
        });
        expect(failing.outcome.code).toBe('ci_not_green');
        expect(failing.outcome.detail).toMatch(/lint failure/);
        expect(failing.mergeCalls).toHaveLength(0);
    });

    it('reads the expected-skip config from the PR base branch, never the PR head', async () => {
        const baseConfig = JSON.stringify({ expectedSkips: { main: ['expected on main'] } });
        const headConfig = JSON.stringify({ expectedSkips: { main: ['expected on main', 'only on head'] } });
        const { outcome, ghCalls, mergeCalls } = await sweep({
            defaultBranch: 'main',
            base: 'main',
            configsByRef: { main: baseConfig, [HEAD]: headConfig },
            rollup: [
                SUCCESS_CHECK,
                { __typename: 'CheckRun', name: 'expected on main', status: 'COMPLETED', conclusion: 'SKIPPED' },
            ],
        }, { dryRun: true });
        expect(outcome.code).toBe('would_merge');
        expect(mergeCalls).toHaveLength(0);
        const configCalls = ghCalls.filter((a) => a.some((arg) => arg.includes('/contents/.xtrm/config/merge-ready.json')));
        expect(configCalls).toHaveLength(1);
        expect(configCalls[0].some((arg) => arg.endsWith('?ref=main'))).toBe(true);
        expect(configCalls[0].some((arg) => arg.includes(HEAD))).toBe(false);
    });

    it('does not accept a skip that only the PR head config declares', async () => {
        const headConfig = JSON.stringify({ expectedSkips: { main: ['only on head'] } });
        const { outcome, mergeCalls } = await sweep({
            defaultBranch: 'main',
            base: 'main',
            configsByRef: { [HEAD]: headConfig },
            rollup: [
                SUCCESS_CHECK,
                { __typename: 'CheckRun', name: 'only on head', status: 'COMPLETED', conclusion: 'SKIPPED' },
            ],
        });
        expect(outcome.code).toBe('ci_not_green');
        expect(outcome.detail).toMatch(/only on head skipped/);
        expect(mergeCalls).toHaveLength(0);
    });

    it.each([
        ['a human CHANGES_REQUESTED at the head', { latestReviews: [{ author: { login: 'operator' }, state: 'CHANGES_REQUESTED' }] }],
        ['a CHANGES_REQUESTED review decision', { reviewDecision: 'CHANGES_REQUESTED' }],
    ] as Array<[string, Scenario]>)('refuses on %s that the bot-only guard cannot see', async (_name, scenario) => {
        const { outcome, mergeCalls } = await sweep(scenario);
        expect(outcome.code).toBe('changes_requested');
        expect(mergeCalls).toHaveLength(0);
    });

    it('merges when other reviewers only approved or commented', async () => {
        const { outcome } = await sweep({ latestReviews: [{ author: { login: 'operator' }, state: 'APPROVED' }, { author: { login: 'x' }, state: 'COMMENTED' }], reviewDecision: 'APPROVED' });
        expect(outcome.code).toBe('merged');
    });

    it('classifies a rename by its old path: moving hooks/x.mjs to lib/x.mjs is high and does not merge', async () => {
        const { outcome, mergeCalls } = await sweep({ files: [{ path: 'lib/x.mjs', previousPath: 'hooks/x.mjs', additions: 3, deletions: 1 }] });
        expect(outcome.code).toBe('class_not_allowed');
        expect(outcome.class).toBe('high');
        expect(mergeCalls).toHaveLength(0);
    });

    it('does not merge when the file list cannot be read', async () => {
        const { outcome, mergeCalls } = await sweep({ filesFail: true });
        expect(outcome.code).toBe('view_failed');
        expect(mergeCalls).toHaveLength(0);
    });

    it('does not merge a PR that changes the auto-merge sweep itself, under a MEDIUM Issue', async () => {
        const { outcome, mergeCalls } = await sweep({ files: [{ path: 'cli/src/core/merge-ready.ts', additions: 3, deletions: 1 }], scrutiny: 'MEDIUM' });
        expect(outcome.code).toBe('class_not_allowed');
        expect(mergeCalls).toHaveLength(0);
    });

    it('does not merge when the body marker names a different Issue than the guard resolved', async () => {
        const { outcome, mergeCalls } = await sweep({ viewBody: '<!-- xtrm issue=CORE-1111 holder=w run=r -->' });
        expect(outcome.code).toBe('issue_unverified');
        expect(outcome.detail).toMatch(/CORE-1111 but the guard resolved CORE-9999/);
        expect(mergeCalls).toHaveLength(0);
    });

    it('reports a merged PR whose Journal receipt failed, without hiding the merge', async () => {
        const { outcome, mergeCalls } = await sweep({ receiptFails: true });
        expect(outcome.code).toBe('merged');
        expect(outcome.receiptError).toMatch(/journal locked/);
        expect(mergeCalls).toHaveLength(1);
    });

    it('the pre-merge re-read does not list the files again', async () => {
        const { ghCalls } = await sweep();
        expect(ghCalls.filter((a) => a[0] === 'api' && a[2]?.includes('/files'))).toHaveLength(1);
    });

    it('says so when more open PRs exist than one sweep lists', async () => {
        const { result } = await sweep({ openPrCount: 101 }, { prs: [] });
        expect(result.warnings.join(' ')).toMatch(/more than 100 open pull requests/);
        expect(result.outcomes).toHaveLength(100);
    });

    it.each([
        ['PSI above 10', { psiFullAvg10: 11, memAvailableKb: 12 * 1024 * 1024 }],
        ['MemAvailable under 4 GB', { psiFullAvg10: 0, memAvailableKb: 3 * 1024 * 1024 }],
        ['an unreadable PSI', { psiFullAvg10: null, memAvailableKb: 12 * 1024 * 1024 }],
        ['an unreadable MemAvailable', { psiFullAvg10: 0, memAvailableKb: null }],
    ] as Array<[string, MemoryReading]>)('refuses on %s (memory gate)', async (_name, memory) => {
        const { outcome, mergeCalls, ghCalls } = await sweep({ memory });
        expect(outcome.code).toBe('memory_gate');
        expect(mergeCalls).toHaveLength(0);
        // The gate runs before any call that costs a GitHub request per PR beyond the view.
        expect(ghCalls.some((a) => a[1] === 'checks')).toBe(false);
    });

    it('refuses the whole sweep when the merge guard is off', async () => {
        const { result, mergeCalls, ghCalls } = await sweep({ env: {} });
        expect(result.error).toMatch(/guard is off/);
        expect(result.outcomes).toHaveLength(0);
        expect(mergeCalls).toHaveLength(0);
        expect(ghCalls).toHaveLength(0);
    });

    it('never ignores the guard through the override variable', async () => {
        const { outcome, mergeCalls } = await sweep({
            reviews: [],
            env: { XTRM_MERGE_GUARD: 'on', XTRM_MERGE_GUARD_OVERRIDE: 'because' },
        });
        expect(outcome.code).toBe('guard_refused');
        expect(mergeCalls).toHaveLength(0);
    });

    it('refuses --classes that include high', async () => {
        const { result, mergeCalls } = await sweep({}, { classes: ['standard', 'high'] });
        expect(result.error).toMatch(/never auto-merges/);
        expect(mergeCalls).toHaveLength(0);
    });

    it('refuses a repository slug that is not owner/name', async () => {
        const { result, ghCalls } = await sweep({}, { repo: '--repo=evil' });
        expect(result.error).toMatch(/not an owner\/name/);
        expect(ghCalls).toHaveLength(0);
    });

    it('reports a failed merge as an error with no Journal receipt', async () => {
        const { outcome, guardSbCalls } = await sweep({ mergeResult: fail('head branch was modified') });
        expect(outcome.code).toBe('merge_failed');
        expect(outcome.status).toBe('error');
        expect(guardSbCalls.some((a) => a[0] === 'journal' && a[1] === 'append')).toBe(false);
    });

    it('refuses everything when the default branch cannot be read', async () => {
        const harness = build();
        const inner = harness.deps.run;
        harness.deps.run = (cmd, args, opts) => (args[0] === 'repo' && args[1] === 'view' ? fail('no') : inner(cmd, args, opts));
        const result = await mergeReadySweep(OPTIONS, harness.deps);
        expect(result.error).toMatch(/default branch/);
        expect(harness.mergeCalls).toHaveLength(0);
    });

    it('a failure on one PR does not stop the sweep', async () => {
        const harness = build({ openPrs: [41, 42] });
        const inner = harness.deps.run;
        harness.deps.run = (cmd, args, opts) => (args[0] === 'pr' && args[1] === 'view' && args[2] === '41' ? fail('gone') : inner(cmd, args, opts));
        const result = await mergeReadySweep({ ...OPTIONS, prs: [41, 42] }, harness.deps);
        expect(result.outcomes.map((o) => o.code)).toEqual(['view_failed', 'merged']);
    });
});

describe('merge-ready: pure checks', () => {
    it('evaluateMemoryGate holds only inside both thresholds', () => {
        expect(evaluateMemoryGate({ psiFullAvg10: 10, memAvailableKb: 4 * 1024 * 1024 }).holds).toBe(true);
        expect(evaluateMemoryGate({ psiFullAvg10: 10.01, memAvailableKb: 4 * 1024 * 1024 }).holds).toBe(false);
        expect(evaluateMemoryGate({ psiFullAvg10: 0, memAvailableKb: 4 * 1024 * 1024 - 1 }).holds).toBe(false);
    });

    it('parseMemoryReading reads /proc formats and fails closed on junk', () => {
        const psi = 'some avg10=1.20 avg60=0.5 avg300=0.1 total=1\nfull avg10=3.40 avg60=0.2 avg300=0.0 total=2\n';
        const meminfo = 'MemTotal: 32000000 kB\nMemAvailable:   8000000 kB\n';
        expect(parseMemoryReading(psi, meminfo)).toEqual({ psiFullAvg10: 3.4, memAvailableKb: 8000000 });
        expect(evaluateMemoryGate(parseMemoryReading(null, null)).holds).toBe(false);
        expect(evaluateMemoryGate(parseMemoryReading('garbage', 'garbage')).holds).toBe(false);
    });

    it('evaluateCi accepts a neutral extra next to a success and refuses a skipped one', () => {
        const neutral = { __typename: 'CheckRun', name: 'x', status: 'COMPLETED', conclusion: 'NEUTRAL' };
        const skipped = { __typename: 'CheckRun', name: 'y', status: 'COMPLETED', conclusion: 'SKIPPED' };
        expect(evaluateCi([SUCCESS_CHECK, neutral], new Set(['ci'])).green).toBe(true);
        expect(evaluateCi([SUCCESS_CHECK, skipped], new Set(['ci'])).green).toBe(false);
        expect(evaluateCi([SUCCESS_CHECK], null).green).toBe(false);
    });

    it('evaluateCi accepts an expected skip only when it is not required and is listed', () => {
        const skipped = { __typename: 'CheckRun', name: 'y', status: 'COMPLETED', conclusion: 'SKIPPED' };
        expect(evaluateCi([SUCCESS_CHECK, skipped], new Set(['ci']), new Set(['y'])).green).toBe(true);
        expect(evaluateCi([SUCCESS_CHECK, skipped], new Set(['ci']), new Set(['other'])).green).toBe(false);
        const requiredSkipped = evaluateCi([SUCCESS_CHECK, skipped], new Set(['ci', 'y']), new Set(['y']));
        expect(requiredSkipped.green).toBe(false);
        expect(requiredSkipped.detail).toMatch(/y skipped/);
    });

    it('parseMergeReadyConfig fails closed on invalid JSON or shapes', () => {
        expect(parseMergeReadyConfig('{not json')).toBeNull();
        expect(parseMergeReadyConfig('[]')).toBeNull();
        expect(parseMergeReadyConfig(JSON.stringify({ expectedSkips: [] }))).toBeNull();
        expect(parseMergeReadyConfig(JSON.stringify({ expectedSkips: { main: [1] } }))).toBeNull();
        expect(parseMergeReadyConfig(JSON.stringify({ expectedSkips: { main: [''] } }))).toBeNull();
        const parsed = parseMergeReadyConfig(JSON.stringify({ expectedSkips: { main: ['a job'] } }));
        expect([...expectedSkipsForBranch(parsed, 'main')]).toEqual(['a job']);
        expect(expectedSkipsForBranch(parsed, 'stable').size).toBe(0);
    });

    it('expectedSkipsForBranch never throws for prototype-named branches (CORE-2990)', () => {
        // A plain-object lookup returns Object.prototype members for these
        // names, and `new Set(<function>)` throws — breaking never-throws.
        const parsed = parseMergeReadyConfig(JSON.stringify({ expectedSkips: { main: ['a job'] } }));
        for (const branch of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
            expect(() => expectedSkipsForBranch(parsed, branch)).not.toThrow();
            expect(expectedSkipsForBranch(parsed, branch).size).toBe(0);
        }
        // A branch actually declared under a prototype name keeps its skips:
        // parse must store it as an own key, not through the __proto__ setter.
        const declared = parseMergeReadyConfig('{"expectedSkips":{"constructor":["c job"],"__proto__":["p job"]}}');
        expect([...expectedSkipsForBranch(declared, 'constructor')]).toEqual(['c job']);
        expect([...expectedSkipsForBranch(declared, '__proto__')]).toEqual(['p job']);
        // A hand-built plain-object config gets the same own-key lookup.
        const handBuilt = { expectedSkips: { main: ['a job'] } };
        expect(expectedSkipsForBranch(handBuilt, 'toString').size).toBe(0);
        expect(expectedSkipsForBranch(null, 'constructor').size).toBe(0);
    });

    it('readExpectedSkips encodes a slash base in the ref and does not decode it (CORE-2990)', () => {
        const seen: string[] = [];
        const run: Runner = (_cmd, args) => {
            seen.push(...args);
            return ok(JSON.stringify({ expectedSkips: { 'release/1.0': ['nightly job'] } }));
        };
        const skips = readExpectedSkips(run, '.', REPO, 'release/1.0', 1000);
        const endpoint = seen.find((a) => a.includes(`/contents/${MERGE_READY_CONFIG_PATH}`)) ?? '';
        // The mock records the raw argv: a decoded slash would split the ref.
        expect(endpoint).toContain('?ref=release%2F1.0');
        expect(endpoint).not.toContain('?ref=release/1.0');
        expect([...skips]).toEqual(['nightly job']);
    });
});

// CORE-3017: the draft run's rows stay on the head after `gh pr ready`.
describe('evaluateCi after a draft became ready', () => {
    const row = (name: string, conclusion: string, startedAt: string, status = 'COMPLETED', workflowName = 'CI') =>
        ({ __typename: 'CheckRun', name, workflowName, status, conclusion, startedAt });
    const DRAFT = '2026-12-27T16:00:00Z';
    const READY = '2026-12-27T16:30:00Z';
    const draftRun = [row('test', 'SKIPPED', DRAFT), row('ci/gate', 'FAILURE', DRAFT)];
    const green = (rows: ReturnType<typeof row>[]) => evaluateCi(rows, new Set(['ci/gate'])).green;

    it('accepts the head once every draft row has a later success', () => {
        expect(green([...draftRun, row('test', 'SUCCESS', READY), row('ci/gate', 'SUCCESS', READY)])).toBe(true);
    });

    it.each([
        ['the new run has not reported', draftRun],
        ['a job is still pending', [...draftRun, row('ci/gate', 'SUCCESS', READY), row('test', '', READY, 'QUEUED')]],
        ['only another workflow passed the name', [...draftRun, row('ci/gate', 'SUCCESS', READY), row('test', 'SUCCESS', READY, 'COMPLETED', 'Other')]],
        ['the failure is newer than the success', [row('ci/gate', 'SUCCESS', DRAFT), row('ci/gate', 'FAILURE', READY)]],
    ])('still blocks when %s', (_name, rows) => {
        expect(green(rows)).toBe(false);
    });
});
