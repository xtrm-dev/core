// CORE-2907: the Issue and opener of a PR with no body marker, read from the
// Substrate PR link. Every case runs against a fake `sb`.

import { describe, expect, it } from 'vitest';

import { resolveLinkedIssue, type SbCall } from '../core/pr-issue-link.js';

const MACHINE = 'iss_01a25146-0f4e-77bf-b0fd-42d533b30a30';
const target = { repo: 'xtrm-dev/core', pr: 42 };

type Show = {
    humanRef?: string;
    locator?: string;
    claim?: { holder?: string; releasedAt?: number | null } | null;
    pullRequests?: Array<{ repository: string; number: number; relation: string; actor?: string | null }>;
};

function fakeSb(options: { rows?: unknown; show?: Show | null; prFail?: string; showFail?: string } = {}) {
    const calls: string[][] = [];
    const run: SbCall = (args) => {
        calls.push(args);
        const envelope = (data: unknown) => ({ ok: true, stdout: `${JSON.stringify({ schema: 'substrate-cli/v1', ok: true, data })}\n` });
        if (args[0] === 'provenance') {
            if (options.prFail) return { ok: false, error: options.prFail };
            return envelope(options.rows === undefined ? [{ receipt: 'rcp_1', issueId: MACHINE }] : options.rows);
        }
        if (options.showFail) return { ok: false, error: options.showFail };
        return envelope(options.show === undefined ? defaultShow() : options.show);
    };
    return { calls, run };
}

function defaultShow(): Show {
    return {
        humanRef: 'CORE-2907',
        locator: 'CORE-2907',
        claim: null,
        pullRequests: [{ repository: 'xtrm-dev/core', number: 42, relation: 'created_from', actor: 'worker-a' }],
    };
}

describe('resolveLinkedIssue', () => {
    it('reads the Issue and the opener from the link, with one provenance call and one show', () => {
        const sb = fakeSb();
        expect(resolveLinkedIssue(target, sb.run)).toEqual({ ok: true, issueRef: 'CORE-2907', holders: ['worker-a'], source: 'link actor' });
        expect(sb.calls).toEqual([
            ['provenance', 'pr', 'xtrm-dev/core#42', '--json'],
            ['issue', 'show', MACHINE, '--json'],
        ]);
    });

    it('adds a live claim holder, so both names exclude the reviewer', () => {
        const show = { ...defaultShow(), claim: { holder: 'worker-b', releasedAt: null } };
        expect(resolveLinkedIssue(target, fakeSb({ show }).run)).toMatchObject({ ok: true, holders: ['worker-a', 'worker-b'], source: 'link actor and claim holder' });
    });

    it('ignores a released claim (a worker closes the Issue before it opens the PR)', () => {
        const show = { ...defaultShow(), claim: { holder: 'worker-b', releasedAt: 1797000000000 } };
        expect(resolveLinkedIssue(target, fakeSb({ show }).run)).toMatchObject({ ok: true, holders: ['worker-a'] });
    });

    it('takes the actor of the link for THIS pull request, not another one on the Issue', () => {
        const show = {
            ...defaultShow(),
            pullRequests: [
                { repository: 'xtrm-dev/core', number: 41, relation: 'created_from', actor: 'someone-else' },
                { repository: 'XTRM-DEV/core', number: 42, relation: 'created_from', actor: 'worker-a' },
            ],
        };
        expect(resolveLinkedIssue(target, fakeSb({ show }).run)).toMatchObject({ ok: true, holders: ['worker-a'] });
    });

    it('treats two rows for one Issue as one link', () => {
        const rows = [{ issueId: MACHINE }, { issueId: MACHINE }];
        expect(resolveLinkedIssue(target, fakeSb({ rows }).run)).toMatchObject({ ok: true, issueRef: 'CORE-2907' });
    });

    it.each([
        ['no link', { rows: [] }, /no Substrate Issue is linked to xtrm-dev\/core#42/],
        ['two Issues', { rows: [{ issueId: MACHINE }, { issueId: 'iss_other' }] }, /linked to 2 Substrate Issues/],
        ['a non-list answer', { rows: { oops: true } }, /returned no link list/],
        ['rows without an Issue id', { rows: [{ receipt: 'rcp_1' }] }, /no Substrate Issue is linked/],
        ['a failed link read', { prFail: 'sb exited 3' }, /cannot read the Substrate link of xtrm-dev\/core#42 \(sb exited 3\)/],
        ['a failed Issue read', { showFail: 'no answer in 5000 ms' }, /cannot read the linked Issue/],
        ['an unreadable Issue record', { show: null }, /unreadable Issue record/],
        ['a dotted sub-issue ref', { show: { ...defaultShow(), humanRef: 'XTRM-184.2.3', locator: 'XTRM-184.2.3' } }, /do not accept as a ref/],
        ['a ref that is not a ref', { show: { ...defaultShow(), humanRef: '--flag', locator: '--flag' } }, /do not accept as a ref/],
        ['no opener anywhere', { show: { ...defaultShow(), pullRequests: [], claim: null } }, /names who opened it/],
    ])('refuses %s, with the reason', (_name, options, reason) => {
        const result = resolveLinkedIssue(target, fakeSb(options as Parameters<typeof fakeSb>[0]).run);
        expect(result).toMatchObject({ ok: false });
        expect((result as { reason: string }).reason).toMatch(reason as RegExp);
    });

    it('does not read the Issue when the link is ambiguous', () => {
        const sb = fakeSb({ rows: [{ issueId: MACHINE }, { issueId: 'iss_other' }] });
        resolveLinkedIssue(target, sb.run);
        expect(sb.calls).toHaveLength(1);
    });

    it('tolerates a line before the JSON envelope', () => {
        const run: SbCall = (args) => ({
            ok: true,
            stdout: `warning: remote mode\n${JSON.stringify({ ok: true, data: args[0] === 'provenance' ? [{ issueId: MACHINE }] : defaultShow() })}`,
        });
        expect(resolveLinkedIssue(target, run)).toMatchObject({ ok: true, issueRef: 'CORE-2907' });
    });
});
