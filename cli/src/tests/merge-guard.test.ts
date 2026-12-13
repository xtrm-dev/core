// CORE-2528: the merge guard. Every case runs against a fake GitHub and an
// injected `sb`, so the fail-closed paths are proven rather than assumed.

import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    OFFLINE_ENV_VAR,
    OVERRIDE_ENV_VAR,
    checkStateDir,
    applyOverride,
    findValidDecision,
    journalEntries,
    mergeCheck,
    recordMerge,
    refusalMessage,
    type MergeGuardDeps,
} from '../core/merge-guard.js';
import { DEFAULT_ROLE_MAP } from '../core/identity-roles.js';

const HEAD = 'abcdef0123456789abcdef0123456789abcdef01';
const OLD = '0123456789abcdef0123456789abcdef01234567';
const ISSUE = 'CORE-2528';
const BOT = 'xtrm-reviewer[bot]';
/** The guard is flag-gated and OFF by default; every case here turns it on. */
const GUARD_ON = { XTRM_MERGE_GUARD: 'on' };

type Call = { method: string; path: string };

function fakeGitHub(routes: Record<string, { status: number; data: unknown }>) {
    const calls: Call[] = [];
    const fetch = async (url: string, init?: { method?: string }) => {
        const full = url.replace('https://api.github.com', '');
        const call = { method: init?.method ?? 'GET', path: full.split('?')[0] };
        calls.push(call);
        // Routes may be keyed with the query (pagination) or without it.
        const route = routes[`${call.method} ${full}`] ?? routes[`${call.method} ${call.path}`];
        if (!route) return { status: 500, json: async () => ({ message: `no route ${call.method} ${call.path}` }) };
        return { status: route.status, json: async () => route.data };
    };
    return { calls, fetch };
}

function pull(head = HEAD, body = `<!-- xtrm issue=${ISSUE} holder=core-2528-worker run=run1 -->`): { status: number; data: unknown } {
    return { status: 200, data: { head: { sha: head, ref: 'xt/some-branch' }, body } };
}

/**
 * A review as the shim actually posts it (CORE-2755): line 1 names the head it
 * reviewed, line 2 is the visible attribution, line 3 the marker carrying the
 * seat. The guard now reads all three, so a fixture without them models a body
 * that never exists in the wild.
 */
function review(
    state: string,
    options: { head?: string; at?: string; id?: number; body?: string; seat?: string; run?: string } = {},
) {
    const head = options.head ?? HEAD;
    const seat = options.seat ?? 'reviewer-466';
    const body = options.body ?? [
        `Review by pr-reviewer (some-model) at head ${head.slice(0, 12)}`,
        `Agent xtrm-xt-pi-${seat} · run ${options.run ?? 'run1'} · Issue ${ISSUE}`,
        `<!-- agent=${seat} run=${options.run ?? 'run1'} issue=${ISSUE} -->`,
        '',
        '- Verdict: PASS',
    ].join('\n');
    return {
        id: options.id ?? 1,
        state,
        body,
        commit_id: head,
        submitted_at: options.at ?? '2026-11-08T10:00:00Z',
        html_url: 'https://github.com/xtrm-dev/core/pull/42#pullrequestreview-1',
        user: { login: BOT },
    };
}

function sbReturning(entries: unknown[]) {
    const calls: string[][] = [];
    const runSb = (_cmd: string, args: string[]) => {
        calls.push(args);
        return { status: 0, stdout: JSON.stringify({ data: entries, ok: true }), stderr: '' };
    };
    return { calls, runSb };
}

type SbCall = { cmd: string; args: string[]; opts: { input?: string; timeout?: number; cwd?: string } };

/** A fake `sb` for the Issue-existence check, one state per case (CORE-2590). */
function sbIssue(state: 'verified' | 'missing' | 'absent' | 'timeout' | 'garbage' | 'failed', ref = ISSUE) {
    const calls: SbCall[] = [];
    const runSb = (cmd: string, args: string[], opts: SbCall['opts']) => {
        calls.push({ cmd, args, opts });
        switch (state) {
            case 'verified':
                // The contract text stands in for the Issue body: it must not leak.
                return { status: 0, stdout: JSON.stringify({ ok: true, data: { humanRef: ref, contract: { problem: 'the Issue body must never reach the decision' } } }), stderr: '' };
            case 'missing':
                return { status: 1, stdout: JSON.stringify({ ok: false, error: `unresolvable ref: ${ref}` }), stderr: '' };
            case 'absent':
                return { status: null, stdout: '', stderr: '' };
            case 'timeout':
                return { status: null, stdout: '', stderr: 'ETIMEDOUT' };
            case 'garbage':
                return { status: 0, stdout: 'substrate-cli/v1	not json', stderr: '' };
            case 'failed':
                return { status: 3, stdout: JSON.stringify({ ok: false, error: 'the substrate store is locked' }), stderr: '' };
            default:
                throw new Error(`unreachable ${state}`);
        }
    };
    return { calls, runSb };
}

function deps(github: ReturnType<typeof fakeGitHub>, extra: Partial<MergeGuardDeps> = {}): MergeGuardDeps {
    return {
        token: 'ghs_token',
        apiBase: 'https://api.github.com',
        fetch: github.fetch,
        roleMap: DEFAULT_ROLE_MAP,
        env: { SUBSTRATE_HOLDER: 'core-2528-worker', ...GUARD_ON },
        now: () => Date.parse('2026-11-08T12:00:00Z'),
        // Every APPROVED case now asks Substrate whether the marker's ref exists.
        runSb: sbIssue('verified').runSb,
        ...extra,
    };
}

let stateHome = '';
beforeEach(() => {
    stateHome = fs.mkdtempSync(path.join(os.tmpdir(), 'xtrm-merge-state-'));
});
afterEach(() => {
    fs.removeSync(stateHome);
});

describe('Journal receipts use only bounded result fields (live finding)', () => {
    it('records a merge with summary/outcome/artifactRefs, never head/pr in --result', () => {
        const calls: string[][] = [];
        const runSb = (command: string, args: string[]) => {
            calls.push([command, ...args]);
            return { status: 0, stdout: '{}', stderr: '' };
        };
        const result = recordMerge({ repo: 'o/r', pr: 7, head: 'a'.repeat(40), issueRef: 'CORE-1' }, { token: '', runSb });
        expect(result.ok).toBe(true);
        const args = calls.find((call) => call.includes('journal')) ?? [];
        expect(args).toContain('journal');
        const payload = JSON.parse(args[args.indexOf('--result') + 1]);
        expect(Object.keys(payload).sort()).toEqual(['artifactRefs', 'findings', 'outcome', 'summary']);
    });

    // CORE-2611: the merge receipt names its project, like the review receipt.
    it('passes --project resolved from the Issue ref', () => {
        const calls: string[][] = [];
        const runSb = (command: string, args: string[]) => {
            calls.push([command, ...args]);
            if (args[0] === 'project') {
                return {
                    status: 0,
                    stdout: JSON.stringify({
                        ok: true,
                        data: [
                            { id: 'prj_core', prefix: 'CORE', name: 'core' },
                            { id: 'prj_xtrm', prefix: 'XTRM', name: 'xtrm' },
                        ],
                    }),
                    stderr: '',
                };
            }
            return { status: 0, stdout: '{}', stderr: '' };
        };
        const result = recordMerge({ repo: 'xtrm-dev/xtrm', pr: 345, head: HEAD, issueRef: 'XTRM-728' }, { token: '', runSb });
        expect(result.ok).toBe(true);
        const journal = calls.find((call) => call.includes('journal')) ?? [];
        expect(journal.slice(-2)).toEqual(['--project', 'prj_xtrm']);
    });

    it('leaves the argv unchanged when no project resolves', () => {
        const calls: string[][] = [];
        const runSb = (command: string, args: string[]) => {
            calls.push([command, ...args]);
            return args[0] === 'project'
                ? { status: 1, stdout: '', stderr: 'sb: no database' }
                : { status: 0, stdout: '{}', stderr: '' };
        };
        const result = recordMerge({ repo: 'acme/unknown', pr: 7, head: HEAD, issueRef: 'NOPE-1' }, { token: '', runSb });
        expect(result.ok).toBe(true);
        const journal = calls.find((call) => call.includes('journal')) ?? [];
        expect(journal).not.toContain('--project');
    });
});

describe('mergeCheck', () => {
    it('refuses when no reviewer-App review exists', async () => {
        const github = fakeGitHub({
            'GET /repos/xtrm-dev/core/pulls/42': pull(),
            'GET /repos/xtrm-dev/core/pulls/42/reviews': { status: 200, data: [{ id: 2, state: 'APPROVED', user: { login: 'a-human' } }] },
        });
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, deps(github));
        expect(decision.allow).toBe(false);
        expect(decision.reason).toMatch(/no review by xtrm-reviewer\[bot\]/);
        expect(decision.message).toContain('xt claude --role pr-reviewer');
        expect(decision.message).toContain(`${OVERRIDE_ENV_VAR}=<reason>`);
    });

    it('refuses a stale approval at an older head', async () => {
        const github = fakeGitHub({
            'GET /repos/xtrm-dev/core/pulls/42': pull(HEAD),
            'GET /repos/xtrm-dev/core/pulls/42/reviews': { status: 200, data: [review('APPROVED', { head: OLD })] },
        });
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, deps(github));
        expect(decision.allow).toBe(false);
        expect(decision.reason).toMatch(/not at the current head/);
        expect(decision.reviewHead).toBe(OLD);
    });

    it('refuses changes requested at the current head', async () => {
        const github = fakeGitHub({
            'GET /repos/xtrm-dev/core/pulls/42': pull(),
            'GET /repos/xtrm-dev/core/pulls/42/reviews': { status: 200, data: [review('CHANGES_REQUESTED')] },
        });
        expect((await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, deps(github))).allow).toBe(false);
    });

    it('refuses an approval at the head when the PR has no resolvable Issue (test first)', async () => {
        // CORE-2528/CORE-2530: the guard ALWAYS refuses without an Issue, even for
        // an APPROVED review at the current head. A branch named like a ref no
        // longer counts (CORE-2590).
        const github = fakeGitHub({
            'GET /repos/xtrm-dev/core/pulls/42': pull(HEAD, 'a PR body with no marker'),
            'GET /repos/xtrm-dev/core/pulls/42/reviews': { status: 200, data: [review('APPROVED')] },
        });
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, deps(github));
        expect(decision.allow).toBe(false);
        expect(decision.reason).toMatch(/no [Rr]esolvable|no Substrate Issue/i);
        expect(decision.message).toMatch(/xtrm issue=/);
    });

    it('allows an approval at the current head', async () => {
        const github = fakeGitHub({
            'GET /repos/xtrm-dev/core/pulls/42': pull(),
            'GET /repos/xtrm-dev/core/pulls/42/reviews': { status: 200, data: [review('APPROVED')] },
        });
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, deps(github));
        expect(decision.allow).toBe(true);
        expect(decision.reason).toMatch(/approved the current head/);
        expect(decision.issueRef).toBe(ISSUE);
        expect(decision.issueLookup).toBe('verified');
    });

    it('uses the latest review by the bot and ignores a dismissed one', async () => {
        const github = fakeGitHub({
            'GET /repos/xtrm-dev/core/pulls/42': pull(),
            'GET /repos/xtrm-dev/core/pulls/42/reviews': {
                status: 200,
                data: [
                    review('CHANGES_REQUESTED', { at: '2026-11-08T09:00:00Z', id: 1 }),
                    review('DISMISSED', { at: '2026-11-08T09:30:00Z', id: 2 }),
                    review('APPROVED', { at: '2026-11-08T11:00:00Z', id: 3 }),
                ],
            },
        });
        expect((await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, deps(github))).allow).toBe(true);
    });

    it('refuses a PR whose marker names a non-Substrate ref (no Journal read or write)', async () => {
        const github = fakeGitHub({
            'GET /repos/xtrm-dev/core/pulls/42': {
                status: 200,
                data: { head: { sha: HEAD, ref: 'main' }, body: '<!-- xtrm issue=--actor=evil holder=h run=r -->' },
            },
            'GET /repos/xtrm-dev/core/pulls/42/reviews': { status: 200, data: [review('COMMENTED')] },
        });
        const sb = sbReturning([]);
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, deps(github, { runSb: sb.runSb }));
        expect(decision.allow).toBe(false);
        expect(decision.reason).toMatch(/not a Substrate ref/);
        expect(sb.calls).toHaveLength(0);
    });

    it('refuses a PARTIAL review without a coordinator decision', async () => {
        const github = fakeGitHub({
            'GET /repos/xtrm-dev/core/pulls/42': pull(),
            'GET /repos/xtrm-dev/core/pulls/42/reviews': { status: 200, data: [review('COMMENTED')] },
        });
        const sb = sbReturning([]);
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, deps(github, { runSb: sb.runSb }));
        expect(decision.allow).toBe(false);
        expect(decision.reason).toMatch(/no coordinator decision for this head/);
        expect(sb.calls[0]).toEqual(['journal', 'show', ISSUE, '--json']);
    });

    it('allows a PARTIAL review with a later coordinator decision for the same head', async () => {
        const github = fakeGitHub({
            'GET /repos/xtrm-dev/core/pulls/42': pull(),
            'GET /repos/xtrm-dev/core/pulls/42/reviews': { status: 200, data: [review('COMMENTED', { at: '2026-11-08T10:00:00Z' })] },
        });
        const sb = sbReturning([
            { kind: 'decision', createdAt: Date.parse('2026-11-08T11:00:00Z'), participantId: 'core-85', semantic: { head: HEAD, pr: 42 } },
        ]);
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, deps(github, { runSb: sb.runSb }));
        expect(decision.allow).toBe(true);
        expect(decision.reason).toMatch(/PARTIAL/);
    });

    it('refuses a decision written by the PR worker or before the review', async () => {
        const github = fakeGitHub({
            'GET /repos/xtrm-dev/core/pulls/42': pull(),
            'GET /repos/xtrm-dev/core/pulls/42/reviews': { status: 200, data: [review('COMMENTED', { at: '2026-11-08T10:00:00Z' })] },
        });
        const byWorker = sbReturning([
            { kind: 'decision', createdAt: Date.parse('2026-11-08T11:00:00Z'), participantId: 'core-2528-worker', semantic: { head: HEAD, pr: 42 } },
        ]);
        expect((await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, deps(github, { runSb: byWorker.runSb }))).allow).toBe(false);

        const tooEarly = sbReturning([
            { kind: 'decision', createdAt: Date.parse('2026-11-08T09:00:00Z'), participantId: 'core-85', semantic: { head: HEAD, pr: 42 } },
        ]);
        expect((await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, deps(github, { runSb: tooEarly.runSb }))).allow).toBe(false);
    });

    it('is off unless XTRM_MERGE_GUARD is set, and then allows without reading GitHub', async () => {
        const github = fakeGitHub({});
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, deps(github, { env: { SUBSTRATE_HOLDER: 'core-2528-worker' } }));
        expect(decision.allow).toBe(true);
        expect(decision.reason).toMatch(/merge guard is off/);
        expect(github.calls).toHaveLength(0);
    });

    it('ignores PENDING reviews, which carry no submitted_at', async () => {
        const github = fakeGitHub({
            'GET /repos/xtrm-dev/core/pulls/42': pull(),
            'GET /repos/xtrm-dev/core/pulls/42/reviews': {
                status: 200,
                data: [
                    review('APPROVED', { at: '2026-11-08T09:00:00Z' }),
                    { id: 9, state: 'PENDING', commit_id: HEAD, user: { login: BOT } },
                ],
            },
        });
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, deps(github));
        expect(decision.reviewState).toBe('APPROVED');
        expect(decision.allow).toBe(true);
    });

    it('reads every page of reviews, so a later page can carry the decision', async () => {
        const github = fakeGitHub({
            'GET /repos/xtrm-dev/core/pulls/42': pull(),
            'GET /repos/xtrm-dev/core/pulls/42/reviews': { status: 404, data: {} },
            'GET /repos/xtrm-dev/core/pulls/42/reviews?per_page=100&page=1': {
                status: 200,
                data: Array.from({ length: 100 }, (_, index) => review('COMMENTED', { id: index + 1, at: '2026-11-08T09:00:00Z' })),
            },
            'GET /repos/xtrm-dev/core/pulls/42/reviews?per_page=100&page=2': {
                status: 200,
                data: [review('APPROVED', { id: 500, at: '2026-11-08T11:00:00Z' })],
            },
        });
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, deps(github));
        expect(decision.allow).toBe(true);
        expect(decision.reviewState).toBe('APPROVED');
    });

    it('refuses a CHANGES_REQUESTED at the head (removing that branch turns this red)', async () => {
        const github = fakeGitHub({
            'GET /repos/xtrm-dev/core/pulls/42': pull(),
            'GET /repos/xtrm-dev/core/pulls/42/reviews': { status: 200, data: [review('CHANGES_REQUESTED')] },
        });
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, deps(github));
        expect(decision.allow).toBe(false);
        expect(decision.reason).toMatch(/requested changes/);
    });

    it('accepts the real REST state COMMENTED for a PARTIAL review with a decision', async () => {
        const sb = sbReturning([{ id: 1, kind: 'decision', createdAt: Date.parse('2026-11-08T11:00:00Z'), participantId: 'core-85', semantic: { head: 'abcdef012345', pr: 42 } }]);
        const github = fakeGitHub({
            'GET /repos/xtrm-dev/core/pulls/42': pull(),
            'GET /repos/xtrm-dev/core/pulls/42/reviews': { status: 200, data: [review('COMMENTED')] },
        });
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, deps(github, { runSb: sb.runSb }));
        expect(decision.allow).toBe(true);
    });

    it('fails closed when GitHub or the Journal cannot be read', async () => {
        const down = fakeGitHub({ 'GET /repos/xtrm-dev/core/pulls/42': { status: 502, data: {} } });
        const unreachable = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, deps(down));
        expect(unreachable.allow).toBe(false);
        expect(unreachable.unreachable).toBe(true);

        const throwing = deps(down, { fetch: async () => { throw new Error('ECONNRESET'); } });
        const failed = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, throwing);
        expect(failed.allow).toBe(false);
        expect(failed.message).toMatch(/fails closed/);

        const partial = fakeGitHub({
            'GET /repos/xtrm-dev/core/pulls/42': pull(),
            'GET /repos/xtrm-dev/core/pulls/42/reviews': { status: 200, data: [review('COMMENTED')] },
        });
        const sbDown = deps(partial, { runSb: () => ({ status: 3, stdout: '', stderr: 'sb exploded' }) });
        expect((await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, sbDown)).allow).toBe(false);
    });
});

describe('Issue existence check (CORE-2590)', () => {
    function approved(options: { body?: string; ref?: string } = {}) {
        return fakeGitHub({
            'GET /repos/xtrm-dev/core/pulls/42': {
                status: 200,
                data: {
                    head: { sha: HEAD, ref: options.ref ?? 'xt/some-branch' },
                    body: options.body ?? `<!-- xtrm issue=${ISSUE} holder=core-2528-worker run=run1 -->`,
                },
            },
            'GET /repos/xtrm-dev/core/pulls/42/reviews': { status: 200, data: [review('APPROVED')] },
        });
    }

    it('verifies the marker through one hermetic sb call and allows', async () => {
        const sb = sbIssue('verified');
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 },
            deps(approved(), { runSb: sb.runSb, cwd: '/repo/cwd' }));
        expect(decision.allow).toBe(true);
        expect(decision.issueLookup).toBe('verified');
        // One call, declared argv, no stdin, explicit cwd, 5 s budget.
        expect(sb.calls).toHaveLength(1);
        expect(sb.calls[0].cmd).toBe('sb');
        expect(sb.calls[0].args).toEqual(['issue', 'show', ISSUE, '--json']);
        expect(sb.calls[0].opts).toEqual({ input: '', timeout: 5000, cwd: '/repo/cwd' });
        // The Issue body never reaches the decision (or, by extension, a log).
        expect(JSON.stringify(decision)).not.toContain('must never reach the decision');
    });

    it('denies an explicit not-found, names the ref and says to fix the marker', async () => {
        const ref = 'CORE-0';
        const sb = sbIssue('missing', ref);
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 },
            deps(approved({ body: `<!-- xtrm issue=${ref} holder=w run=r -->` }), { runSb: sb.runSb }));
        // Removing the existence check turns this red: it would be allowed.
        expect(decision.allow).toBe(false);
        expect(decision.issueLookup).toBe('missing');
        expect(decision.reason).toContain(ref);
        expect(decision.reason).toMatch(/fix the marker/);
        expect(decision.message).toContain(`sb issue show ${ref} --json`);
        expect(sb.calls).toHaveLength(1);
    });

    it('allows with a warning when sb is absent (ENOENT)', async () => {
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 },
            deps(approved(), { runSb: sbIssue('absent').runSb }));
        expect(decision.allow).toBe(true);
        expect(decision.issueLookup).toBe('unknown');
        expect(decision.message).toMatch(/could not be verified/);
        expect(decision.issueLookupDetail).toMatch(/absent/);
    });

    it('allows with a warning when sb times out', async () => {
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 },
            deps(approved(), { runSb: sbIssue('timeout').runSb }));
        expect(decision.allow).toBe(true);
        expect(decision.issueLookup).toBe('unknown');
    });

    it('allows with a warning when sb exits non-zero for a reason other than not-found', async () => {
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 },
            deps(approved(), { runSb: sbIssue('failed').runSb }));
        expect(decision.allow).toBe(true);
        expect(decision.issueLookup).toBe('unknown');
        expect(decision.issueLookupDetail).toMatch(/without an explicit not-found/);
    });

    it('allows with a warning when sb returns unparseable output', async () => {
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 },
            deps(approved(), { runSb: sbIssue('garbage').runSb }));
        expect(decision.allow).toBe(true);
        expect(decision.issueLookup).toBe('unknown');
        expect(decision.issueLookupDetail).toMatch(/cannot parse/);
    });

    it('allows with a warning and calls no sb when XTRM_MERGE_GUARD_OFFLINE=1', async () => {
        const sb = sbIssue('missing');
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 },
            deps(approved(), { runSb: sb.runSb, env: { SUBSTRATE_HOLDER: 'core-2528-worker', ...GUARD_ON, [OFFLINE_ENV_VAR]: '1' } }));
        // Treating unknown as missing turns this red: offline must not block work.
        expect(decision.allow).toBe(true);
        expect(decision.issueLookup).toBe('unknown');
        expect(decision.message).toMatch(/could not be verified/);
        expect(sb.calls).toHaveLength(0);
    });

    it('does not check existence when the review does not otherwise allow', async () => {
        const sb = sbIssue('verified');
        const github = fakeGitHub({
            'GET /repos/xtrm-dev/core/pulls/42': pull(),
            'GET /repos/xtrm-dev/core/pulls/42/reviews': { status: 200, data: [review('CHANGES_REQUESTED')] },
        });
        expect((await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, deps(github, { runSb: sb.runSb }))).allow).toBe(false);
        expect(sb.calls).toHaveLength(0);
    });
});

describe('marker selection (CORE-2590)', () => {
    function withBody(body: string, ref = 'xt/some-branch') {
        return fakeGitHub({
            'GET /repos/xtrm-dev/core/pulls/42': { status: 200, data: { head: { sha: HEAD, ref }, body } },
            'GET /repos/xtrm-dev/core/pulls/42/reviews': { status: 200, data: [review('APPROVED')] },
        });
    }

    it('ignores a marker inside a fenced code block', async () => {
        const sb = sbIssue('verified');
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, deps(withBody(
            `Example marker:\n\n\`\`\`\n<!-- xtrm issue=${ISSUE} holder=w run=r -->\n\`\`\`\n`,
        ), { runSb: sb.runSb }));
        expect(decision.allow).toBe(false);
        expect(decision.reason).toMatch(/no Substrate Issue/);
        // The no-marker case is the one that tells the agent what to add.
        expect(decision.message).toContain('<!-- xtrm issue=<REF> holder=<holder> run=<id> -->');
        expect(decision.message).toContain('or contact the operator');
        // CORE-2907: the only `sb` read is the Substrate link lookup, and it names no Issue.
        expect(sb.calls.map((call) => call.args.slice(0, 2).join(' '))).toEqual(['provenance pr']);
    });

    it('ignores a marker on a > quote line', async () => {
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, deps(withBody(
            `> <!-- xtrm issue=${ISSUE} holder=w run=r -->\n`,
        )));
        expect(decision.allow).toBe(false);
        expect(decision.reason).toMatch(/no Substrate Issue/);
    });

    it('refuses two markers naming different Issues as ambiguous', async () => {
        const sb = sbIssue('verified');
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, deps(withBody(
            `<!-- xtrm issue=ZZZ-999999 holder=w run=r -->\n<!-- xtrm issue=${ISSUE} holder=w run=r -->\n`,
        ), { runSb: sb.runSb }));
        expect(decision.allow).toBe(false);
        expect(decision.reason).toMatch(/different Issues/);
        expect(decision.reason).toContain('ZZZ-999999');
        expect(decision.reason).toContain(ISSUE);
        expect(sb.calls).toHaveLength(0);
    });

    it('ignores a holder-only comment appended after the real marker (CORE-2590 review 3)', async () => {
        const sb = sbIssue('verified');
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, deps(withBody(
            `<!-- xtrm issue=${ISSUE} holder=w run=r -->\n<!-- xtrm holder=other run=2 -->\n`,
        ), { runSb: sb.runSb }));
        expect(decision.allow).toBe(true);
        expect(decision.issueRef).toBe(ISSUE);
        expect(decision.issueLookup).toBe('verified');
        expect(sb.calls).toHaveLength(1);
    });

    it('ignores an xtrm-looking comment that does not start with xtrm (CORE-2590 review 3)', async () => {
        const sb = sbIssue('verified');
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, deps(withBody(
            `<!-- xtrm issue=${ISSUE} holder=w run=r -->\n<!-- see xtrm-tools run=9 -->\n`,
        ), { runSb: sb.runSb }));
        expect(decision.allow).toBe(true);
        expect(decision.issueRef).toBe(ISSUE);
        expect(decision.issueLookup).toBe('verified');
        expect(decision.reason).not.toMatch(/no Substrate Issue/);
    });

    it('ignores a marker inside a 4-backtick fence that contains a 3-backtick line (CORE-2590 review 2)', async () => {
        const sb = sbIssue('verified');
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, deps(withBody(
            '````\n```\n<!-- xtrm issue=ZZZ-999999 holder=w run=r -->\n```\n````\n'
            + `<!-- xtrm issue=${ISSUE} holder=w run=r -->\n`,
        ), { runSb: sb.runSb }));
        expect(decision.allow).toBe(true);
        expect(decision.issueRef).toBe(ISSUE);
        expect(decision.reason).not.toMatch(/different Issues/);
        expect(sb.calls).toHaveLength(1);
    });

    it('does not derive an Issue from a branch named like a ref', async () => {
        for (const ref of ['fix/UTF-8-parser', 'fix/CORE-2590-parser']) {
            const sb = sbIssue('verified');
            const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 },
                deps(withBody('no marker', ref), { runSb: sb.runSb }));
            expect(decision.allow, ref).toBe(false);
            expect(decision.reason, ref).toMatch(/no Substrate Issue/);
            // The branch is not an Issue source; only the link lookup ran.
            expect(sb.calls.map((call) => call.args.slice(0, 2).join(' ')), ref).toEqual(['provenance pr']);
        }
    });
});

// CORE-2907: a PR whose body carries no marker is attributed from the Substrate PR
// link `gh pr create` writes, and refused only when that link names no single Issue.
describe('a PR with no marker is read from the Substrate PR link (CORE-2907)', () => {
    const MACHINE = 'iss_01a25146-0f4e-77bf-b0fd-42d533b30a30';

    /** A fake `sb` that answers the link lookup, the Issue read and the existence check. */
    function sbLinked(options: { issueIds?: string[]; actor?: string | null; claim?: { holder: string; releasedAt: number | null } | null; journal?: unknown[] } = {}) {
        const calls: SbCall[] = [];
        const ids = options.issueIds ?? [MACHINE];
        const runSb = (cmd: string, args: string[], opts: SbCall['opts']) => {
            calls.push({ cmd, args, opts });
            const out = (data: unknown) => ({ status: 0, stdout: JSON.stringify({ ok: true, data }), stderr: '' });
            if (args[0] === 'provenance' && args[1] === 'pr') return out(ids.map((issueId) => ({ receipt: 'rcp_1', issueId })));
            if (args[0] === 'issue' && args[1] === 'show' && args[2]?.startsWith('iss_')) {
                return out({
                    humanRef: ISSUE,
                    locator: ISSUE,
                    claim: options.claim ?? null,
                    pullRequests: [{ repository: 'xtrm-dev/core', number: 42, relation: 'created_from', actor: options.actor === undefined ? 'core-2528-worker' : options.actor }],
                });
            }
            if (args[0] === 'issue' && args[1] === 'show') return out({ humanRef: args[2] });
            if (args[0] === 'journal' && args[1] === 'show') return out(options.journal ?? []);
            return { status: 1, stdout: '', stderr: `unexpected ${args.join(' ')}` };
        };
        return { calls, runSb };
    }

    function unmarked(review = review_('APPROVED')) {
        return fakeGitHub({
            'GET /repos/xtrm-dev/core/pulls/42': { status: 200, data: { head: { sha: HEAD, ref: 'xt/some-branch' }, body: 'created with --body-file, no marker' } },
            'GET /repos/xtrm-dev/core/pulls/42/reviews': { status: 200, data: [review] },
        });
    }
    const review_ = (state: string) => review(state);

    it('allows an approved head when the link names exactly one Issue', async () => {
        const sb = sbLinked();
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, deps(unmarked(), { runSb: sb.runSb }));
        expect(decision.allow).toBe(true);
        expect(decision.issueRef).toBe(ISSUE);
        expect(decision.issueLookup).toBe('verified');
        expect(sb.calls.map((call) => call.args.slice(0, 3).join(' '))).toEqual([
            'provenance pr xtrm-dev/core#42', `issue show ${MACHINE}`, `issue show ${ISSUE}`,
        ]);
    });

    it.each([
        ['no link at all', { issueIds: [] as string[] }, /no Substrate Issue is linked/],
        ['two linked Issues', { issueIds: [MACHINE, 'iss_other'] }, /2 Substrate Issues/],
        ['a link that names no opener', { actor: null }, /neither the link nor a live claim names who opened it/],
    ])('refuses %s, and says why', async (_name, options, reason) => {
        const sb = sbLinked(options);
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, deps(unmarked(), { runSb: sb.runSb }));
        expect(decision.allow).toBe(false);
        expect(decision.reason).toMatch(/no Substrate Issue/);
        expect(decision.reason).toMatch(reason);
    });

    it('refuses when sb cannot answer, never reading that as a link', async () => {
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 },
            deps(unmarked(), { runSb: () => ({ status: null, stdout: '', stderr: '' }) }));
        expect(decision.allow).toBe(false);
        expect(decision.reason).toMatch(/Substrate link does not resolve one/);
    });

    it('does not read the link when XTRM_MERGE_GUARD_OFFLINE is set', async () => {
        const sb = sbLinked();
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 },
            deps(unmarked(), { runSb: sb.runSb, env: { SUBSTRATE_HOLDER: 'x', ...GUARD_ON, [OFFLINE_ENV_VAR]: '1' } }));
        expect(decision.allow).toBe(false);
        expect(sb.calls).toHaveLength(0);
    });

    it('lets a body marker win over the link, and never reads the link then', async () => {
        const sb = sbLinked({ issueIds: [] });
        const github = fakeGitHub({
            'GET /repos/xtrm-dev/core/pulls/42': pull(),
            'GET /repos/xtrm-dev/core/pulls/42/reviews': { status: 200, data: [review('APPROVED')] },
        });
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, deps(github, { runSb: sb.runSb }));
        expect(decision.allow).toBe(true);
        expect(sb.calls.map((call) => call.args.slice(0, 2).join(' '))).toEqual(['issue show']);
    });
});

describe('findValidDecision', () => {
    it('matches on semantic.head and semantic.pr only', () => {
        const entries = [
            { kind: 'decision', createdAt: 2000, participantId: 'core-85', semantic: { summary: 'head abc, pr 42', head: HEAD, pr: 42 } },
            { kind: 'decision', createdAt: 2000, participantId: 'core-85', semantic: { head: OLD, pr: 42 } },
            { kind: 'decision', createdAt: 2000, participantId: 'core-85', semantic: { head: HEAD, pr: 41 } },
            { kind: 'note', createdAt: 2000, participantId: 'core-85', semantic: { head: HEAD, pr: 42 } },
        ];
        expect(findValidDecision(entries, { head: HEAD, pr: 42, reviewAt: 1000 })).toBe(entries[0]);
        expect(findValidDecision([entries[1], entries[2], entries[3]], { head: HEAD, pr: 42, reviewAt: 1000 })).toBeNull();
    });

    // CORE-2907: the link names the opener twice (the link actor and the claim holder);
    // a decision by either is the worker accepting its own PR and does not count.
    it('excludes every name the Substrate link gives for the opener', () => {
        const entry = (participantId: string) => ({ kind: 'decision', createdAt: 2000, participantId, semantic: { head: HEAD, pr: 42 } });
        const input = { head: HEAD, pr: 42, reviewAt: 1000, prWorkers: ['link-actor', 'claim-holder'] };
        expect(findValidDecision([entry('link-actor'), entry('claim-holder')], input)).toBeNull();
        const coordinator = entry('coordinator');
        expect(findValidDecision([entry('link-actor'), coordinator], input)).toBe(coordinator);
    });
});

describe('applyOverride role gating (delta review #3, M9)', () => {
    function refusal(): Parameters<typeof applyOverride>[0] {
        return {
            allow: false, reason: 'no review', repo: 'xtrm-dev/core', pr: 42,
            head: HEAD, issueRef: null, message: 'merge refused for xtrm-dev/core#42: no review',
        };
    }

    it('refuses an unknown hand-set role even with the override variable', async () => {
        for (const role of ['bogus', 'executor']) {
            const decision = await applyOverride(refusal(), deps(fakeGitHub({}), {
                env: { SUBSTRATE_HOLDER: 'h', XTRM_ROLE: role, XTRM_MERGE_GUARD_OVERRIDE: 'because', ...GUARD_ON },
                stateHome,
            }));
            expect(decision.allow, role).toBe(false);
            expect(decision.reason, role).toMatch(/override refused/);
            expect(decision.reason, role).toMatch(/not a role or a mapped specialist/);
        }
    });

    it('allows the coordinator and records the true role in the log', async () => {
        const decision = await applyOverride(refusal(), deps(fakeGitHub({}), {
            env: { SUBSTRATE_HOLDER: 'h', XTRM_ROLE: 'coordinator', XTRM_MERGE_GUARD_OVERRIDE: 'because', ...GUARD_ON },
            stateHome,
        }));
        expect(decision.allow).toBe(true);
        const log = fs.readFileSync(path.join(stateHome, 'xtrm', 'merge-guard-override.log'), 'utf8');
        expect(log).toContain('"role":"coordinator"');
    });
});

describe('refusalMessage', () => {
    it('names the ways forward and no repository other than the one being merged', () => {
        const text = refusalMessage({ repo: 'xtrm-dev/core', pr: 42, head: HEAD, reason: 'stale' });
        expect(text).toContain('merge refused for xtrm-dev/core#42');
        expect(text).toContain('reviewer subagent in PR mode');
        expect(text).toContain('HIGH or critical scrutiny');
        expect(text.toLowerCase()).not.toContain('mercury');
    });
});

describe('applyOverride', () => {
    const refusal = {
        allow: false, reason: 'no review', repo: 'xtrm-dev/core', pr: 42, head: HEAD, issueRef: ISSUE,
        message: 'refused',
    };

    it('changes nothing without the variable or for a worker', async () => {
        const github = fakeGitHub({});
        expect((await applyOverride(refusal, deps(github))).allow).toBe(false);
        const worker = deps(github, { env: { SUBSTRATE_HOLDER: 'w', [OVERRIDE_ENV_VAR]: 'shipping' } });
        const refused = await applyOverride(refusal, worker);
        expect(refused.allow).toBe(false);
        expect(refused.reason).toMatch(/may not override/);
    });

    it('allows for the coordinator, logs the line and journals the decision', async () => {
        const github = fakeGitHub({});
        const sb = sbReturning([]);
        const coordinator = deps(github, {
            env: { SUBSTRATE_HOLDER: 'core-85', XTRM_ROLE: 'coordinator', [OVERRIDE_ENV_VAR]: 'sonnet unavailable' },
            runSb: sb.runSb,
            stateHome,
        });
        const allowed = await applyOverride(refusal, coordinator);
        expect(allowed.allow).toBe(true);
        expect(allowed.override).toMatchObject({ journaled: true, logged: true });
        const journal = sb.calls.find((call) => call[0] === 'journal') ?? [];
        expect(journal[0]).toBe('journal');
        expect(journal.join(' ')).toContain('semantic');
        const log = fs.readFileSync(path.join(stateHome, 'xtrm', 'merge-guard-override.log'), 'utf8');
        expect(log).toContain('sonnet unavailable');
    });

    // CORE-2611: an override decision is a receipt, so it names its project. A
    // cross-repo override from another project's cwd was refused by sb.
    it('passes --project resolved from the Issue ref on the decision entry', async () => {
        const github = fakeGitHub({});
        const calls: string[][] = [];
        const runSb = (_cmd: string, args: string[]) => {
            calls.push(args);
            if (args[0] === 'project') {
                return {
                    status: 0,
                    stdout: JSON.stringify({
                        ok: true,
                        data: [
                            { id: 'prj_core', prefix: 'CORE', name: 'core' },
                            { id: 'prj_xtrm', prefix: 'XTRM', name: 'xtrm' },
                        ],
                    }),
                    stderr: '',
                };
            }
            return { status: 0, stdout: JSON.stringify({ ok: true, data: [] }), stderr: '' };
        };
        const allowed = await applyOverride(
            { ...refusal, repo: 'xtrm-dev/xtrm', issueRef: 'XTRM-728', message: 'refused' },
            deps(github, {
                env: { SUBSTRATE_HOLDER: 'core-85', XTRM_ROLE: 'coordinator', [OVERRIDE_ENV_VAR]: 'sonnet unavailable' },
                runSb,
                stateHome,
            }),
        );
        expect(allowed.allow).toBe(true);
        expect(allowed.override).toMatchObject({ journaled: true });
        const journal = calls.find((call) => call[0] === 'journal') ?? [];
        expect(journal.slice(-2)).toEqual(['--project', 'prj_xtrm']);
        expect(journal.join(' ')).toContain('semantic');
    });

    it('allows for the operator (no holder, no role)', async () => {
        const github = fakeGitHub({});
        const sb = sbReturning([]);
        const allowed = await applyOverride(refusal, deps(github, {
            env: { [OVERRIDE_ENV_VAR]: 'manual check done' },
            runSb: sb.runSb,
            stateHome,
        }));
        expect(allowed.allow).toBe(true);
        expect(allowed.reason).toMatch(/operator/);
    });
});

describe('recordMerge', () => {
    it('appends a github-merge ref and fails loudly when sb fails', () => {
        const ok = recordMerge({ repo: 'xtrm-dev/core', pr: 42, head: HEAD, issueRef: ISSUE }, {
            token: '', env: { SUBSTRATE_HOLDER: 'core-2528-worker' },
            runSb: (_cmd, args) => ({ status: args.includes('--refs') ? 0 : 1, stdout: '', stderr: '' }),
        });
        expect(ok.ok).toBe(true);
        const failed = recordMerge({ repo: 'xtrm-dev/core', pr: 42, head: HEAD, issueRef: ISSUE }, {
            token: '', sbBinary: '/opt/sb', runSb: () => ({ status: 2, stdout: '', stderr: 'issue closed' }),
        });
        expect(failed).toEqual({ ok: false, error: 'sb (/opt/sb) exited 2: issue closed' });
    });

    // CORE-2606: `sb --json` reports its refusal on STDOUT with empty stderr, so a
    // stderr-only message loses the reason (the live "sb exited 1" warning).
    it('names the binary and the stdout JSON reason when stderr is empty', () => {
        const failed = recordMerge({ repo: 'xtrm-dev/core', pr: 42, head: HEAD, issueRef: ISSUE }, {
            token: '',
            sbBinary: '/opt/sb',
            runSb: () => ({
                status: 1,
                stdout: '{"ok":false,"error":"invalid result payload: result.verdict is not a bounded result field"}',
                stderr: '',
            }),
        });
        expect(failed.ok).toBe(false);
        expect(String(failed.error)).toBe('sb (/opt/sb) exited 1: (stdout) invalid result payload: result.verdict is not a bounded result field');
    });
});

describe('checkStateDir (a pathological state dir fails fast)', () => {
    it('rejects a file as an ancestor, a relative path and a read-only directory', () => {
        const file = path.join(stateHome, 'not-a-dir');
        fs.writeFileSync(file, 'x');
        expect(checkStateDir(path.join(file, 'state'))).toMatch(/not a directory/);
        expect(checkStateDir('relative/state')).toMatch(/absolute/);
        const ro = path.join(stateHome, 'ro');
        fs.mkdirSync(ro, { recursive: true, mode: 0o500 });
        fs.chmodSync(ro, 0o500);
        try {
            // Root ignores modes; only assert the message when the mode is honoured.
            const verdict = checkStateDir(path.join(ro, 'state'));
            if (process.getuid?.() !== 0) expect(verdict).toMatch(/not writable/);
        } finally {
            fs.chmodSync(ro, 0o700);
        }
    }, 5000);

    it('accepts a normal absolute path under an existing directory', () => {
        expect(checkStateDir(path.join(stateHome, 'xtrm', 'state'))).toBeNull();
    });
});

// CORE-2755: the head's verdict must come from a review that could have informed
// the merge, from a seat the body names, in a body that is a review at all.
// Every case here fails against the pre-fix guard, which sorted by recency,
// trusted user.login and never read line 1.
describe('review ordering, seat and shape (CORE-2755)', () => {
    const APPROVED_AT = '2026-11-22T09:08:18Z';
    const MERGED_AT = '2026-11-22T09:08:54Z';
    const LATE_AT = '2026-11-22T10:23:40Z';

    function world(options: { mergedAt?: string | null; reviews: unknown[]; body?: string }) {
        return fakeGitHub({
            'GET /repos/xtrm-dev/core/pulls/42': {
                status: 200,
                data: {
                    head: { sha: HEAD, ref: 'xt/some-branch' },
                    body: options.body ?? `<!-- xtrm issue=${ISSUE} holder=w run=r -->`,
                    ...(options.mergedAt === undefined ? {} : { merged_at: options.mergedAt }),
                },
            },
            'GET /repos/xtrm-dev/core/pulls/42/reviews': { status: 200, data: options.reviews },
        });
    }

    /** The xtrm-dev/xtrm#480 shape: APPROVED, merged 36 s later, COMMENTed 75 min after that. */
    const mergedThenCommented = () => world({
        mergedAt: MERGED_AT,
        reviews: [
            review('APPROVED', { at: APPROVED_AT, id: 6011432602 }),
            review('COMMENTED', { at: LATE_AT, id: 6011697411, seat: 'console-github' }),
        ],
    });

    it('a review submitted after the merge cannot become the head\'s verdict', async () => {
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, deps(mergedThenCommented()));
        expect(decision.allow).toBe(false);
        expect(decision.reason).toMatch(/after the merge/);
        // Both halves of the claim, because either alone is a different bug: the
        // timestamp says when, the id says which review was ignored.
        expect(decision.reason).toContain(MERGED_AT);
        expect(decision.reason).toContain('6011697411');
        expect(decision.reason).not.toMatch(/no coordinator decision/);
    });

    it('an open PR keeps the unmodified ordering (merged_at is null)', async () => {
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 },
            deps(world({
                mergedAt: null,
                reviews: [
                    review('COMMENTED', { at: APPROVED_AT, id: 6011432602 }),
                    review('COMMENTED', { at: LATE_AT, id: 6011697411 }),
                ],
            }), { runSb: sbReturning([]).runSb }));
        // A null merged_at must never make a review look late, must not throw, and
        // must leave the latest-wins path exactly as it was.
        expect(decision.reason).not.toMatch(/after the merge/);
        expect(decision.reason).toMatch(/no coordinator decision/);
    });

    it('a review in the same second as the merge still participates', async () => {
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 },
            deps(world({ mergedAt: APPROVED_AT, reviews: [review('APPROVED', { at: APPROVED_AT })] }),
                { runSb: sbIssue('verified').runSb }));
        expect(decision.allow).toBe(true);
    });

    it('refuses a body whose line 1 is not the reviewer contract', async () => {
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 },
            deps(world({
                reviews: [review('APPROVED', {
                    body: `Review by reviewer (some-model) at head ${HEAD.slice(0, 12)}\n<!-- agent=console-github run=r -->`,
                })],
            })));
        expect(decision.allow).toBe(false);
        expect(decision.reason).toMatch(/not a review in the reviewer contract/);
    });

    it('refuses a header sha that disagrees with the recorded commit_id', async () => {
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 },
            deps(world({
                reviews: [review('APPROVED', {
                    body: `Review by pr-reviewer (some-model) at head ${OLD.slice(0, 12)}\n<!-- agent=reviewer-466 run=r -->`,
                })],
            })));
        expect(decision.allow).toBe(false);
        expect(decision.reason).toContain(OLD.slice(0, 12));
        expect(decision.reason).toMatch(/payload is authoritative/);
    });

    it('treats the model in line 1 as opaque, never as something to verify', async () => {
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 },
            deps(world({
                reviews: [review('APPROVED', {
                    body: `Review by pr-reviewer (some-future-model) at head ${HEAD.slice(0, 12)}\n<!-- agent=reviewer-466 run=r -->\n\n- Verdict: PASS`,
                })],
            }), {
                // The environment names a DIFFERENT model on purpose: a guard that
                // compared line 1 to PI_MODEL would refuse this and pass everything
                // else, because real history carries strings no environment repeats.
                env: { SUBSTRATE_HOLDER: 'core-2528-worker', ...GUARD_ON, PI_MODEL: 'claude-sonnet-5-5' },
                runSb: sbIssue('verified').runSb,
            }));
        // The guard has no way to check weights; a shape check that became a model
        // check would pass every other case here and fail only on real history.
        expect(decision.allow).toBe(true);
    });

    it('refuses two seats that disagree at one head, naming both', async () => {
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 },
            deps(world({
                reviews: [
                    review('APPROVED', { at: APPROVED_AT, id: 1, seat: 'reviewer-466' }),
                    review('COMMENTED', { at: LATE_AT, id: 2, seat: 'reviewer-472' }),
                ],
            })));
        expect(decision.allow).toBe(false);
        expect(decision.reason).toMatch(/two review seats disagree/);
        expect(decision.reason).toContain('reviewer-466');
        expect(decision.reason).toContain('reviewer-472');
    });

    it('a resumed seat is one seat, not a conflict (run= is provenance)', async () => {
        // One agent, two runs, approval then comment. A run-keyed seat reads this as
        // two seats disagreeing; the correct read is one seat downgrading itself. The
        // two produce different texts, so the assertion names the discrimination.
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 },
            deps(world({
                reviews: [
                    review('APPROVED', { at: APPROVED_AT, id: 1, seat: 'reviewer-466', run: '7a425f' }),
                    review('COMMENTED', { at: LATE_AT, id: 2, seat: 'reviewer-466', run: '393f0d' }),
                ],
            }), { runSb: sbReturning([]).runSb }));
        expect(decision.reason).toMatch(/approved head .* then commented/);
        expect(decision.reason).not.toMatch(/two review seats disagree/);
        expect(decision.reason).not.toMatch(/7a425f|393f0d/);
    });

    it('two runs of one seat approving twice is still one seat and one approval', async () => {
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 },
            deps(world({
                reviews: [
                    review('APPROVED', { at: APPROVED_AT, id: 1, seat: 'reviewer-466', run: '7a425f' }),
                    review('APPROVED', { at: LATE_AT, id: 2, seat: 'reviewer-466', run: '393f0d' }),
                ],
            }), { runSb: sbIssue('verified').runSb }));
        expect(decision.allow).toBe(true);
    });

    it('one seat downgrading its own approval is a downgrade, not a seat conflict', async () => {
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 },
            deps(world({
                reviews: [
                    review('APPROVED', { at: APPROVED_AT, id: 1, seat: 'reviewer-466' }),
                    review('COMMENTED', { at: LATE_AT, id: 2, seat: 'reviewer-466' }),
                ],
            })));
        expect(decision.allow).toBe(false);
        expect(decision.reason).toMatch(/approved head .* then commented/);
        expect(decision.reason).not.toMatch(/two review seats disagree/);
    });
});
