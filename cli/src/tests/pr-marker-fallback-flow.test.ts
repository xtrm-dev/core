// CORE-2907: the flow that used to fail. A PR is opened with no body marker (a
// --body-file create from a process without a holder or a runtime session id),
// the reviewer reads the diff and posts, and the merge guard decides. The Issue
// and the opener come from the Substrate PR link, the reviewer writes only the
// verdict body, and a PR with no link is still refused at both gates.

import { describe, expect, it } from 'vitest';

import { DEFAULT_ROLE_MAP } from '../core/identity-roles.js';
import { mergeCheck } from '../core/merge-guard.js';
import { resolveLinkedIssue, type SbCall } from '../core/pr-issue-link.js';
import { postReview, sha12 } from '../core/review-posting.js';

const HEAD = 'abcdef0123456789abcdef0123456789abcdef01';
const ISSUE = 'CORE-2907';
const MACHINE = 'iss_01a26a5a-4d5f-72aa-a143-518577ffccec';
const BOT = 'xtrm-reviewer[bot]';

type Reply = { status: number; data: unknown };

/** One PR whose body has no marker; a posted review is stored and listed back. */
function world(options: { linked: boolean }) {
    const reviews: unknown[] = [];
    const posts: Array<{ commit_id: string; event: string; body: string }> = [];
    const fetch = async (url: string, init?: { method?: string; body?: string }): Promise<{ status: number; json: () => Promise<unknown> }> => {
        const path = url.replace('https://api.github.com', '').split('?')[0];
        const method = init?.method ?? 'GET';
        const reply = ((): Reply => {
            if (method === 'GET' && path === '/repos/xtrm-dev/core/pulls/42') {
                return { status: 200, data: { state: 'open', head: { sha: HEAD, ref: 'xt/s2907' }, body: 'Opened with --body-file; no marker.' } };
            }
            if (method === 'GET' && path === '/repos/xtrm-dev/core/pulls/42/commits') return { status: 200, data: [{ sha: HEAD }] };
            if (method === 'GET' && path === '/repos/xtrm-dev/core/pulls/42/reviews') return { status: 200, data: reviews };
            if (method === 'POST' && path === '/repos/xtrm-dev/core/pulls/42/reviews') {
                const posted = JSON.parse(init?.body ?? '{}') as { commit_id: string; event: string; body: string };
                posts.push(posted);
                reviews.push({
                    id: 900, state: posted.event === 'APPROVE' ? 'APPROVED' : 'COMMENTED', body: posted.body, commit_id: posted.commit_id,
                    submitted_at: '2026-12-13T10:00:00Z', html_url: 'https://github.com/xtrm-dev/core/pull/42#pullrequestreview-900', user: { login: BOT },
                });
                return { status: 201, data: { id: 900, state: 'APPROVED', html_url: 'https://github.com/xtrm-dev/core/pull/42#pullrequestreview-900' } };
            }
            return { status: 404, data: { message: `no route ${method} ${path}` } };
        })();
        return { status: reply.status, json: async () => reply.data };
    };

    const sbCalls: string[][] = [];
    const runSb = (_cmd: string, args: string[]) => {
        sbCalls.push(args);
        const out = (data: unknown) => ({ status: 0, stdout: JSON.stringify({ ok: true, data }), stderr: '' });
        if (args[0] === 'provenance' && args[1] === 'pr') return out(options.linked ? [{ receipt: 'rcp_1', issueId: MACHINE }] : []);
        if (args[0] === 'issue' && args[2] === MACHINE) {
            return out({
                humanRef: ISSUE, locator: ISSUE, claim: null,
                pullRequests: [{ repository: 'xtrm-dev/core', number: 42, relation: 'created_from', actor: 'worker-s2907' }],
            });
        }
        if (args[0] === 'issue' && args[1] === 'show') return out({ humanRef: args[2] });
        return { status: 1, stdout: '', stderr: `unexpected ${args.join(' ')}` };
    };
    const asSbCall: SbCall = (args) => {
        const result = runSb('sb', args);
        return { ok: result.status === 0, stdout: result.stdout, error: result.stderr };
    };
    return { fetch, posts, runSb, asSbCall, sbCalls };
}

const VERDICT_BODY = ['## PR Review Verdict', '- Verdict: PASS', '', '## Findings', '- none', ''].join('\n');

function reviewDeps(w: ReturnType<typeof world>) {
    return {
        token: 't', slug: 'xtrm-reviewer', apiBase: 'https://api.github.com', fetch: w.fetch,
        resolveLinkedIssue: (target: { repo: string; pr: number }) => resolveLinkedIssue(target, w.asSbCall),
    };
}

const guardDeps = (w: ReturnType<typeof world>) => ({
    token: 't', apiBase: 'https://api.github.com', fetch: w.fetch, roleMap: DEFAULT_ROLE_MAP,
    env: { SUBSTRATE_HOLDER: 'coordinator', XTRM_MERGE_GUARD: 'on' }, runSb: w.runSb, now: () => Date.parse('2026-12-13T12:00:00Z'),
});

describe('a PR created without a marker still gets a review and a merge decision (CORE-2907)', () => {
    it('is reviewed with a tool-written line 1 and passes the merge guard through the Substrate link', async () => {
        const w = world({ linked: true });
        const posted = await postReview({
            repo: 'xtrm-dev/core', pr: 42, body: VERDICT_BODY, holder: 'reviewer-r', runId: 'run-r',
            expectedModel: 'claude-sonnet-5-5', expectedHead: sha12(HEAD),
        }, reviewDeps(w));
        expect(posted.issueRef).toBe(ISSUE);
        expect(w.posts[0].commit_id).toBe(HEAD);
        expect(w.posts[0].body.split('\n')[0]).toBe(`Review by pr-reviewer (claude-sonnet-5-5) at head ${sha12(HEAD)}`);

        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, guardDeps(w));
        expect(decision.allow).toBe(true);
        expect(decision.issueRef).toBe(ISSUE);
        expect(decision.issueLookup).toBe('verified');
    });

    it('refuses the opener as reviewer: the link\'s actor is the worker', async () => {
        const w = world({ linked: true });
        await expect(postReview({
            repo: 'xtrm-dev/core', pr: 42, body: VERDICT_BODY, holder: 'worker-s2907', runId: 'run-w',
            expectedModel: 'm', expectedHead: sha12(HEAD),
        }, reviewDeps(w))).rejects.toThrow(/refusing own-PR review/);
        expect(w.posts).toHaveLength(0);
    });

    it('is still refused at both gates when it has no marker and no Substrate link', async () => {
        const w = world({ linked: false });
        await expect(postReview({
            repo: 'xtrm-dev/core', pr: 42, body: VERDICT_BODY, holder: 'reviewer-r', runId: 'run-r',
            expectedModel: 'm', expectedHead: sha12(HEAD),
        }, reviewDeps(w))).rejects.toThrow(/carries no xtrm marker.*no Substrate Issue is linked to xtrm-dev\/core#42/);
        expect(w.posts).toHaveLength(0);

        // Even a review that exists (posted another way) cannot carry the merge without an Issue.
        const approved = world({ linked: false });
        await postReview({
            repo: 'xtrm-dev/core', pr: 42, body: VERDICT_BODY, holder: 'reviewer-r', runId: 'run-r',
            expectedModel: 'm', expectedHead: sha12(HEAD),
        }, { ...reviewDeps(approved), resolveLinkedIssue: () => ({ ok: true, issueRef: ISSUE, holders: ['x'], source: 'test' }) });
        const decision = await mergeCheck({ repo: 'xtrm-dev/core', pr: 42 }, guardDeps(approved));
        expect(decision.allow).toBe(false);
        expect(decision.reason).toMatch(/no Substrate Issue/);
        expect(decision.reason).toMatch(/Substrate link does not resolve one/);
    });
});
