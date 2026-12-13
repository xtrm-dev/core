/**
 * Resolve a pull request's Issue and opener from the Substrate PR link (CORE-2907).
 *
 * The PR body marker `<!-- xtrm issue=… holder=… run=… -->` is text a person or a
 * shim has to write. `gh-pr-link` already writes a stronger record at
 * `gh pr create`: `sb provenance attach <ref> pr <owner/repo#n>`, a receipt-backed
 * `created_from` link. When a body carries no marker, `review-post` and the merge
 * guard read that link instead of refusing after the reviewer has read the diff.
 *
 * What this module does not do: it never guesses. Zero links, two Issues, an
 * unreadable answer, a ref `sb` would not accept and an opener it cannot name all
 * return a refusal with the reason, and the caller refuses with that reason.
 */

import { isSafeIssueRef } from './review-posting.js';

/** One `sb` call: the argv after `sb`, and the outcome. The caller owns timeout and cwd. */
export type SbCall = (args: string[]) => { ok: boolean; stdout?: string; error?: string };

export type LinkedIssue =
    | {
        ok: true;
        issueRef: string;
        /**
         * Everyone who can be named as the opener: the live claim's holder and the
         * actor that wrote the PR link. A reviewer matching ANY of them is refused
         * as the opener, so a second name can only make the own-PR check stricter.
         */
        holders: string[];
        /** Where the holders came from, for the log line and the tests. */
        source: string;
    }
    | { ok: false; reason: string };

function parseEnvelope(stdout: string | undefined): { data?: unknown } | null {
    const text = (stdout ?? '').trim();
    const start = text.indexOf('{');
    if (start < 0) return null;
    try {
        const parsed = JSON.parse(text.slice(start)) as unknown;
        return parsed && typeof parsed === 'object' ? parsed as { data?: unknown } : null;
    } catch {
        return null;
    }
}

function text(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

/**
 * The Issue the Substrate PR link names, and who opened the PR.
 *
 * `sb provenance pr <owner/repo#n>` lists the receipts linked to the PR; each row
 * carries the Issue's machine id. Exactly one distinct Issue must come back. The
 * Issue's own record then gives the human ref, the live claim and the actor of the
 * `created_from` link for this PR.
 */
export function resolveLinkedIssue(input: { repo: string; pr: number }, run: SbCall): LinkedIssue {
    const canonical = `${input.repo}#${input.pr}`;
    const linked = run(['provenance', 'pr', canonical, '--json']);
    if (!linked.ok) {
        return { ok: false, reason: `cannot read the Substrate link of ${canonical} (${(linked.error ?? 'sb gave no reason').split('\n')[0]})` };
    }
    const rows = parseEnvelope(linked.stdout)?.data;
    if (!Array.isArray(rows)) {
        return { ok: false, reason: `sb returned no link list for ${canonical}` };
    }
    const issueIds = [...new Set(rows
        .map((row) => text((row as { issueId?: unknown } | null)?.issueId))
        .filter((id) => id !== ''))];
    if (issueIds.length === 0) {
        return { ok: false, reason: `no Substrate Issue is linked to ${canonical}` };
    }
    if (issueIds.length > 1) {
        return { ok: false, reason: `${canonical} is linked to ${issueIds.length} Substrate Issues, so no single Issue can be chosen` };
    }

    const shown = run(['issue', 'show', issueIds[0], '--json']);
    if (!shown.ok) {
        return { ok: false, reason: `cannot read the linked Issue of ${canonical} (${(shown.error ?? 'sb gave no reason').split('\n')[0]})` };
    }
    const issue = parseEnvelope(shown.stdout)?.data as {
        humanRef?: unknown;
        locator?: unknown;
        claim?: { holder?: unknown; releasedAt?: unknown } | null;
        pullRequests?: Array<{ repository?: unknown; number?: unknown; relation?: unknown; actor?: unknown }>;
    } | null | undefined;
    if (!issue || typeof issue !== 'object') {
        return { ok: false, reason: `sb returned an unreadable Issue record for ${canonical}` };
    }
    const issueRef = text(issue.humanRef) || text(issue.locator);
    // A ref from `sb` is still text on its way to a Journal call.
    if (!isSafeIssueRef(issueRef)) {
        return { ok: false, reason: `the Issue linked to ${canonical} is '${issueRef || '(no ref)'}', which review-post and the merge guard do not accept as a ref` };
    }

    const holders: string[] = [];
    const sources: string[] = [];
    const add = (holder: string, source: string): void => {
        if (!holder) return;
        if (!holders.includes(holder)) holders.push(holder);
        if (!sources.includes(source)) sources.push(source);
    };
    // The link's actor is the first source: the claim is released when the worker
    // closes the Issue, which happens before the PR is opened.
    const own = (issue.pullRequests ?? []).filter((entry) =>
        text(entry?.repository).toLowerCase() === input.repo.toLowerCase() && Number(entry?.number) === input.pr);
    const created = own.find((entry) => text(entry.relation) === 'created_from') ?? own[0];
    add(text(created?.actor), 'link actor');
    const claim = issue.claim;
    if (claim && typeof claim === 'object' && !claim.releasedAt) add(text(claim.holder), 'claim holder');
    if (holders.length === 0) {
        return { ok: false, reason: `${issueRef} is linked to ${canonical}, but neither the link nor a live claim names who opened it, so an own-PR review cannot be excluded` };
    }
    return { ok: true, issueRef, holders, source: sources.join(' and ') };
}
