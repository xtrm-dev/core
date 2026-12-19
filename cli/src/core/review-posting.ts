/**
 * Formal review posting, pinned to the reviewed head (CORE-2528).
 *
 * One posting path for every Claude-side reviewer: the `gh` shim reaches this
 * module, and it posts through the REST create-review call with `commit_id` set
 * to the head the reviewer read. `gh pr review` has no commit flag, which is why
 * the pinning cannot be delegated to the CLI.
 *
 * Contract highlights:
 * - PASS = APPROVE, PARTIAL = COMMENT, FAIL = REQUEST_CHANGES.
 * - Refuse when the PR head moved after the reviewer read it.
 * - Refuse a review by the holder who opened the PR (own-PR refusal).
 * - On each new head dismiss the App's own stale CHANGES_REQUESTED, naming the
 *   new head, then post the new review.
 * - Reviews carry a body only: no inline comments are ever sent, so no
 *   unresolved thread can block a merge.
 * - The TOOL writes line 1 (`Review by <role> (<model>) at head <sha12>`) from
 *   the session's model and the head the reviewer names (CORE-2907); the model
 *   writes the verdict body with exactly one `- Verdict:` line. A body that
 *   still carries its own line 1 is accepted when it agrees with the session and
 *   is recomposed; a malformed one is refused. The tool then adds line 2, the
 *   VISIBLE attribution (`Agent <name> · run <id> · Issue <REF>`), followed by the
 *   hidden marker. Attribution is never typed by the model.
 * - A PR with no body marker is attributed from the Substrate PR link
 *   (`pr-issue-link.ts`); it is refused only when no single Issue resolves.
 */

import { cleanAgentName } from './dispatcher-identity.js';
import type { LinkedIssue } from './pr-issue-link.js';
import { githubRequest, type GitHubRequestDeps } from './github-apps.js';
import { resolveReceiptProject, withReceiptProject, type ReceiptProjectDeps } from './sb-receipt.js';

export type ReviewOutcome = 'PASS' | 'PARTIAL' | 'FAIL';
export type ReviewVerdict = 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES';

export const OUTCOME_TO_EVENT: Record<ReviewOutcome, ReviewVerdict> = {
    PASS: 'APPROVE',
    PARTIAL: 'COMMENT',
    FAIL: 'REQUEST_CHANGES',
};

/** `gh pr review` flags -> review event. Exactly one flag must be given. */
export function eventForFlags(flags: { approve?: boolean; requestChanges?: boolean; comment?: boolean }): ReviewVerdict | null {
    const chosen = [
        flags.approve ? 'APPROVE' : null,
        flags.requestChanges ? 'REQUEST_CHANGES' : null,
        flags.comment ? 'COMMENT' : null,
    ].filter(Boolean) as ReviewVerdict[];
    return chosen.length === 1 ? chosen[0] : null;
}

export function eventForOutcome(outcome: string | null | undefined): ReviewVerdict | null {
    const key = (outcome ?? '').trim().toUpperCase() as ReviewOutcome;
    return OUTCOME_TO_EVENT[key] ?? null;
}

export function sha12(sha: string): string {
    return sha.trim().slice(0, 12);
}

// The role part allows spaces: the Claude mirror signs as `reviewer subagent`.
const LINE1 = /^Review by ([A-Za-z][A-Za-z0-9 -]*) \((\S.*)\) at head ([0-9a-f]{7,40})$/;
// Column 0 only: the lint (`grep -Ec '^- Verdict:'`) and this parser must agree,
// so an indented line is refused by both instead of passing one and failing the other.
const VERDICT_LINE = /^- Verdict: (PASS|PARTIAL|FAIL)\s*$/;

/** The header the MODEL writes on line 1: role, model and the reviewed head. */
export interface ParsedHeader { role: string; model: string; head12: string }

/**
 * Parse line 1 of a review body. The model writes it, the shim reads it: the
 * head it reviewed and the model it ran on are derived from the text, never
 * from a flag or an environment variable.
 */
export function parseHeaderLine(body: string): ParsedHeader | null {
    const first = (body.split('\n')[0] ?? '').trim();
    const match = LINE1.exec(first);
    if (!match) return null;
    return { role: match[1], model: match[2].trim(), head12: match[3].toLowerCase() };
}

/** Every `- Verdict:` line in the body, in order. Exactly one is required. */
export function bodyVerdicts(body: string): ReviewVerdict[] {
    const out: ReviewVerdict[] = [];
    for (const line of body.split('\n')) {
        const match = VERDICT_LINE.exec(line);
        if (match) out.push(OUTCOME_TO_EVENT[match[1] as ReviewOutcome]);
    }
    return out;
}

/** The hidden marker the TOOL adds under the visible attribution (line 3). */
export function buildMarker(input: { holder: string; runId: string; issueRef?: string | null; activationId?: string | null }): string {
    const parts = [
        `agent=${input.holder}`,
        `run=${input.runId}`,
        ...(input.issueRef ? [`issue=${input.issueRef}`] : []),
        ...(input.activationId ? [`activation=${input.activationId}`] : []),
    ];
    return `<!-- ${parts.join(' ')} -->`;
}

export interface AttributionInput {
    /** The full agent name (`<repo>-xt-<runtime>-<name>`), when the launcher gave one. */
    agentName?: string | null;
    /** `SUBSTRATE_HOLDER`, the fallback name. */
    holder?: string | null;
    runId?: string | null;
    issueRef?: string | null;
    activationId?: string | null;
}

/**
 * Line 2 of every posted review (CORE-2606): the attribution a human can read.
 * `XTRM_AGENT_NAME` wins over `SUBSTRATE_HOLDER`; `XTRM_SESSION_NAME` is never
 * read (it names the tmux session, not the agent). Every absent field degrades
 * by omission, so an incomplete environment never produces "undefined".
 */
export function buildAttribution(input: AttributionInput, env: NodeJS.ProcessEnv = process.env): string {
    const agent = cleanAgentName(input.agentName)
        ?? cleanAgentName(env.XTRM_AGENT_NAME)
        ?? cleanAgentName(input.holder);
    const parts: string[] = [];
    if (agent) parts.push(`Agent ${agent}`);
    const runId = cleanAgentName(input.runId);
    if (runId) parts.push(`run ${runId}`);
    const issueRef = cleanAgentName(input.issueRef);
    if (issueRef) parts.push(`Issue ${issueRef}`);
    const activationId = cleanAgentName(input.activationId);
    if (activationId) parts.push(`activation ${activationId}`);
    return parts.join(' · ');
}

/**
 * The pre-post lint over the MODEL's body: line 1 is the header, the body holds
 * exactly one `- Verdict:` line, and no self-written marker is allowed (the
 * tool owns attribution). Returns the reason, or null when it passes.
 */
export function lintModelBody(body: string): string | null {
    const header = parseHeaderLine(body);
    if (!header) return 'review body line 1 must be "Review by <role> (<model>) at head <sha12>"';
    return lintReviewContent(body.split('\n').slice(1).join('\n'));
}

/** GitHub's review body ceiling is 65536; the reviewer contract stays under this. */
export const REVIEW_BODY_SOFT_LIMIT = 60000;

/**
 * The lint over the part of a review body the MODEL writes (everything below line
 * 1), run by the tool (CORE-2907) so the pr-reviewer prompt does not carry it:
 * no hidden marker, exactly one `- Verdict:` line, no absolute host path, and a
 * size under the contract limit. Returns the reason, or null when it passes.
 */
export function lintReviewContent(content: string): string | null {
    if (/<!--/.test(content)) {
        return 'the review body must not carry a hidden marker: the tool writes it (agent, run, Issue)';
    }
    const verdicts = bodyVerdicts(content);
    if (verdicts.length === 0) return 'the review body needs exactly one "- Verdict: PASS|PARTIAL|FAIL" line, found none';
    if (verdicts.length > 1) return `the review body needs exactly one "- Verdict:" line, found ${verdicts.length}`;
    // Written as an alternation so the shipped bundle holds no literal home path:
    // the build refuses a bundle that names a machine directory.
    if (/\/(?:home|Users|root)\//.test(content)) {
        return 'the review body must not carry an absolute host path (a home or root directory); cite repo-relative paths';
    }
    if (content.length >= REVIEW_BODY_SOFT_LIMIT) {
        return `the review body is ${content.length} characters; keep it under ${REVIEW_BODY_SOFT_LIMIT}`;
    }
    return null;
}

export interface IssueMarker { issue?: string; holder?: string; run?: string }

// A marker is an xtrm comment whose content STARTS with `xtrm`, and only a marker
// that carries `issue=` counts (CORE-2590 review findings 1 and 3): a later comment
// such as `<!-- see xtrm-tools run=9 -->` must not displace the real marker, and a
// holder-only comment names no Issue, so it is ignored rather than selected as the
// last one.
const XTRM_MARKER = /<!--[ \t]*xtrm[ \t]+([^>]*?)-->/g;

function markerAttributes(attributes: string): IssueMarker {
    const out: IssueMarker = {};
    for (const part of attributes.trim().split(/\s+/)) {
        const index = part.indexOf('=');
        if (index <= 0) continue;
        const key = part.slice(0, index);
        const value = part.slice(index + 1);
        if (key === 'issue') out.issue = value;
        else if (key === 'holder') out.holder = value;
        else if (key === 'run') out.run = value;
    }
    return out;
}

/** A fence opens with up to 3 spaces, then 3+ backticks or 3+ tildes. */
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
/** A fence closes on the same character, at least as long, with nothing else. */
const FENCE_CLOSE = /^ {0,3}(`+|~+)[ \t]*$/;

/**
 * Every valid marker, in body order. A marker inside a fenced code block or on a
 * `>` quote line is pasted text, not a declaration, so it is not a marker: either
 * is a way to make a fake ref look like the real one (CORE-2590).
 *
 * Fences follow CommonMark rather than a toggle (CORE-2590 review finding 2): a
 * fence closes only on the same character with at least the opening length, so a
 * 4-backtick block that contains a 3-backtick line does not leak its content, and
 * a `~~~` line cannot close a ``` block.
 */
export function parseIssueMarkers(text: string): IssueMarker[] {
    const out: IssueMarker[] = [];
    let fence: { char: string; length: number } | null = null;
    // CRLF: a GitHub-web-editor body keeps a `\r` on every line, and a `$`-anchored
    // fence pattern would then never match (review 5853004574, finding A).
    for (const line of (text ?? '').split(/\r?\n/)) {
        if (fence) {
            const close = line.match(FENCE_CLOSE);
            if (close && close[1][0] === fence.char && close[1].length >= fence.length) fence = null;
            continue;
        }
        const open = line.match(FENCE_OPEN);
        // A backtick fence's info string may not contain a backtick (CommonMark).
        if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
            fence = { char: open[1][0], length: open[1].length };
            continue;
        }
        if (/^\s*>/.test(line)) continue;
        for (const match of line.matchAll(XTRM_MARKER)) {
            const marker = markerAttributes(match[1]);
            if (marker.issue) out.push(marker);
        }
    }
    return out;
}

/**
 * The hidden `<!-- xtrm issue=<REF> holder=<holder> run=<id> -->` marker. The
 * LAST valid marker wins: a body may be appended to, and only the final
 * declaration speaks for the PR (CORE-2590).
 */
export function parseIssueMarker(text: string): IssueMarker | null {
    const markers = parseIssueMarkers(text);
    return markers.length ? markers[markers.length - 1] : null;
}

/**
 * The marker this module's parser reads, built here so the grammar has one owner
 * (CORE-2890). Returns null when a value cannot live inside one attribute -
 * empty, whitespace, or a `>` that would close the comment early - because a
 * marker the parser cannot read back is worse than no marker: the PR would look
 * attributed and refuse the review anyway.
 */
export function formatIssueMarker(marker: IssueMarker): string | null {
    const issue = (marker.issue ?? '').trim();
    const holder = (marker.holder ?? '').trim();
    const run = (marker.run ?? '').trim();
    for (const value of [issue, holder, run]) {
        // `=` would split the attribute at the wrong place (the parser takes the
        // FIRST `=`, so `holder=a=b` reads as holder "a").
        if (!value || /[\s<>=]/.test(value)) return null;
    }
    return `<!-- xtrm issue=${issue} holder=${holder} run=${run} -->`;
}

/**
 * A tmux session id, as `XTRM_SESSION_ID` and `XTRM_PARENT_SESSION_ID` carry it
 * (`$0`, `$7`). Every window in that tmux session shares the value, so it names
 * a session and never a worker (CORE-2619).
 */
export const TMUX_SESSION_ID_PATTERN = /^\$(\d+)$/;

/**
 * Why a marker's `run=` cannot attribute a run, or null when it can.
 *
 * `run=` is the worker's own runtime session id: `PI_SESSION_ID` for Pi, the
 * Claude session id for Claude. A tmux session id is shared by every window in
 * that session, so it would journal, review and merge under a value that two
 * workers share — and `$1` reads like an unexpanded shell parameter, which is
 * exactly how it was misdiagnosed as a quoting bug (CORE-2618, closed invalid).
 */
export function markerRunVerdict(run: string | null | undefined): string | null {
    // Quoted forms are what a shell writes when it does not expand `$1`:
    // run="$1" reaches the marker with the quotes intact, and it is the same
    // mistaken value (CORE-2622 review). Strip one matched pair for the test,
    // but report the value as written, so the refusal reads like the marker.
    const raw = (run ?? '').trim();
    const quoted = /^(?:"([^"]*)"|'([^']*)')$/.exec(raw);
    const value = (quoted ? (quoted[1] ?? quoted[2] ?? '') : raw).trim();
    if (!value || !TMUX_SESSION_ID_PATTERN.test(value)) return null;
    return `run=${raw} is a tmux session id (XTRM_SESSION_ID), which every window`
        + ' in that tmux session shares, so it cannot attribute this run; use the worker\'s own'
        + ' runtime session id — PI_SESSION_ID for Pi, the Claude session id for Claude';
}

/** The ref format a Substrate Issue uses: an upper-case key, a dash and digits. */
export const ISSUE_REF_PATTERN = /^[A-Z][A-Z0-9]*-\d+$/;

/** True only for a ref safe to pass to `sb` as an argument (no leading dash). */
export function isSafeIssueRef(ref: string | null | undefined): boolean {
    return ISSUE_REF_PATTERN.test((ref ?? '').trim());
}

export interface PostReviewInput {
    repo: string;
    pr: number;
    /**
     * The MODEL's review body: the findings and exactly one `- Verdict:` line.
     * The tool writes line 1 (`Review by <role> (<model>) at head <sha12>`) from
     * `expectedModel` and `expectedHead`, and adds the hidden marker; the model
     * writes neither. A body that still opens with its own line 1 is accepted
     * when it agrees with the session (CORE-2907).
     */
    body: string;
    holder: string;
    runId: string;
    /** Visible attribution name; default: `XTRM_AGENT_NAME`, then the holder. */
    agentName?: string | null;
    /** Fallbacks when the PR carries no marker; the header's role wins otherwise. */
    role?: string | null;
    issueRef?: string | null;
    activationId?: string | null;
    /**
     * The head the reviewer read (7-40 hex). Required when the body carries no
     * line 1, because the tool then has no other way to pin the review to the
     * reviewed head; a cross-check against line 1 when the body carries one.
     */
    expectedHead?: string | null;
    expectedVerdict?: ReviewVerdict | null;
    /** The session's model: written into line 1, or checked against the body's own. */
    expectedModel?: string | null;
}

/**
 * XTRM-962: the model a review body is allowed to name, derived rather than
 * remembered. `--model` and `$XTRM_REVIEW_MODEL` are documented as cross-checks
 * and win when set; otherwise the session's own `$PI_MODEL` — which the runtime
 * re-exports for every shell command — is the expectation.
 *
 * `null` means "this caller exposed no model", which `postReview` treats as
 * "nothing to compare against". The reviewer command does not accept that
 * answer: see `expectedModelForReview`, which every posting path goes through.
 * `env` is a parameter rather than a default read of `process.env` so a caller
 * can be pinned to the environment it was given.
 */
export function resolveExpectedModel(opts: { model?: string } = {}, env: NodeJS.ProcessEnv = process.env): string | null {
    const explicit = String(opts.model ?? env.XTRM_REVIEW_MODEL ?? '').trim();
    if (explicit) return explicit;
    return (env.PI_MODEL ?? '').trim() || null;
}

/**
 * XTRM-962 finding 1 (review 6015797868): fail closed on the reviewer path.
 *
 * `resolveExpectedModel` may answer null for a shell that runs no agent, and that
 * is why `postReview` treats null as "nothing to compare against". But
 * `xt identity review-post` is the only posting path — the `gh` shim forwards to
 * it unconditionally (`cli/src/core/gh-shim.ts`, the `review` verb) — and it
 * refuses every role except `reviewer` before it gets this far. A null here
 * therefore means exactly one thing: a reviewer session that exposes no model.
 * That is the state in which the #472 header posted unverified, so it is the
 * state this function refuses rather than the one it tolerates.
 */
export const NO_SESSION_MODEL_REFUSAL = 'no session model to compare line 1 against: this reviewer session exposes neither $PI_MODEL nor $XTRM_REVIEW_MODEL, so a header naming any model would post unverified. Export $PI_MODEL (the launcher does), pass --model <model>, or stop here';

export function expectedModelForReview(opts: { model?: string }, env: NodeJS.ProcessEnv): string {
    const model = resolveExpectedModel(opts, env);
    if (!model) throw new ReviewRefused(NO_SESSION_MODEL_REFUSAL);
    return model;
}

const MODEL_FAMILIES = ['sonnet', 'opus', 'haiku'] as const;

/** Lowercased alphanumeric tokens, provider prefix (`deepseek/`) and a leading `claude` dropped. */
function modelTokens(model: string): string[] {
    const rest = model.trim().toLowerCase().split('/').slice(1).join('/') || model.trim().toLowerCase();
    const tokens = rest.replace(/[^a-z0-9.]+/g, ' ').split(/\s+/).filter(Boolean);
    return tokens[0] === 'claude' ? tokens.slice(1) : tokens;
}

/** Version numbers after a family token, flattened (`5-5` and `5.5` agree). */
function familyOf(tokens: string[]): { family: string; version: string[] } | null {
    const index = tokens.findIndex((t) => (MODEL_FAMILIES as readonly string[]).includes(t));
    if (index < 0) return null;
    const version = tokens.slice(index + 1)
        .flatMap((t) => t.replace(/^v/, '').split('.'))
        .filter((t) => /^\d+$/.test(t));
    return { family: tokens[index], version };
}

/**
 * Whether a session/expected model and line 1's model name the same model
 * (CORE-2990). Exact spellings agree case-insensitively, and a short family
 * alias (`sonnet`) agrees with a spelled-out version (`Sonnet 5.5`,
 * `claude-sonnet-5-5`) when neither side carries a conflicting version.
 * Different families and conflicting versions still refuse: fail closed.
 */
export function reviewModelsAgree(expected: string, actual: string): boolean {
    const a = modelTokens(expected);
    const b = modelTokens(actual);
    if (a.join(' ') === b.join(' ')) return true;
    const fa = familyOf(a);
    const fb = familyOf(b);
    if (!fa || !fb || fa.family !== fb.family) return false;
    const [short, long] = fa.version.length <= fb.version.length ? [fa.version, fb.version] : [fb.version, fa.version];
    return long.slice(0, short.length).join('.') === short.join('.');
}

/** The actionable refusal for a model mismatch (CORE-2990): names the variable and the accepted value. */
export function modelMismatchRefusal(expected: string, actual: string): string {
    return `--model says ${expected}, line 1 says ${actual}; line 1 is authoritative. Refusing to post unverified: if this session is a subagent whose own model differs from the parent session's $PI_MODEL, set $XTRM_REVIEW_MODEL to the accepted value '${actual}' (or pass --model '${actual}') and retry; the short alias 'sonnet' is also accepted for Sonnet models`;
}

export interface PostedReview {
    id: number;
    url: string;
    verdict: ReviewVerdict;
    /** GitHub's review state (APPROVE posts as APPROVED). */
    state: string;
    /** Full reviewed head SHA. */
    head: string;
    issueRef: string | null;
    dismissed: number[];
    warnings: string[];
}

export class ReviewRefused extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ReviewRefused';
    }
}

export interface ReviewDeps extends GitHubRequestDeps {
    /** App slug, for the bot login (`<slug>[bot]`). */
    slug: string;
    /**
     * CORE-2907: the Issue and opener of a PR whose body carries no marker, read
     * from the Substrate PR link. Absent means no fallback: the PR is refused as
     * before. `xt identity review-post` supplies the real one.
     */
    resolveLinkedIssue?: (input: { repo: string; pr: number }) => LinkedIssue;
}

type PullResponse = {
    number?: number;
    body?: string | null;
    state?: string;
    merged?: boolean;
    merge_commit_sha?: string | null;
    merged_at?: string | null;
    head?: { sha?: string; ref?: string };
};
type CommitResponse = { sha?: string };
type ReviewResponse = {
    id?: number; state?: string; user?: { login?: string }; html_url?: string; commit_id?: string;
};

/** Full SHA for a 7-40 hex prefix among the PR's commits, or null. */
async function resolveHead(repo: string, pr: number, prefix: string, deps: ReviewDeps): Promise<string | null> {
    if (prefix.length >= 40) return prefix;
    const listed = await githubRequest<CommitResponse[]>({
        method: 'GET',
        path: `/repos/${repo}/pulls/${pr}/commits?per_page=100`,
    }, deps);
    if (listed.status === 200 && Array.isArray(listed.data)) {
        const hit = listed.data.find((commit) => (commit.sha ?? '').toLowerCase().startsWith(prefix));
        if (hit?.sha) return hit.sha;
    }
    return null;
}

const HEX_HEAD = /^[0-9a-f]{7,40}$/;

/**
 * Line 1 and the content below it (CORE-2907). A body with its own line 1 keeps
 * its role and model and the tool recomposes the line from the resolved head. A
 * body without one gets `pr-reviewer`, the session's model and the head the
 * reviewer named: the head is required there, because it is the only record of
 * which head was read. A first line that starts like a header but does not parse
 * is refused, never posted as findings.
 */
function composeHeader(input: PostReviewInput): { header: ParsedHeader; content: string } {
    const supplied = parseHeaderLine(input.body);
    if (supplied) {
        return { header: supplied, content: input.body.split('\n').slice(1).join('\n') };
    }
    const first = (input.body.split('\n')[0] ?? '').trim();
    if (/^Review by\b/i.test(first)) {
        throw new ReviewRefused(
            `review body line 1 "${first.slice(0, 80)}" looks like a header but does not read "Review by <role> (<model>) at head <sha12>"; delete it, because the tool writes line 1 itself`,
        );
    }
    const model = (input.expectedModel ?? '').trim();
    if (!model) {
        throw new ReviewRefused('the review body has no line 1 and no session model is known, so the tool cannot write it; pass --model or export $XTRM_REVIEW_MODEL');
    }
    const head = (input.expectedHead ?? '').trim().toLowerCase();
    if (!HEX_HEAD.test(head)) {
        throw new ReviewRefused(
            'the review body has no line 1, so the tool needs the head you reviewed to pin the review: pass --head <sha> (7 to 40 hex characters) or export $XTRM_REVIEW_HEAD',
        );
    }
    return { header: { role: 'pr-reviewer', model, head12: head.slice(0, 12) }, content: input.body };
}

/**
 * Post one formal review. Everything the pinning needs is derived from the
 * model's body: line 1 names the reviewed head and the model, the `- Verdict:`
 * line names the event. A flag or env value that disagrees is refused.
 */
export async function postReview(input: PostReviewInput, deps: ReviewDeps): Promise<PostedReview> {
    const warnings: string[] = [];
    const composed = composeHeader(input);
    const lint = lintReviewContent(composed.content);
    if (lint) throw new ReviewRefused(`review body refused by the lint: ${lint}`);
    const header = composed.header;
    const verdict = bodyVerdicts(composed.content)[0];
    if (!verdict) throw new ReviewRefused('review body has no "- Verdict:" line');

    if (input.expectedModel && !reviewModelsAgree(input.expectedModel, header.model)) {
        throw new ReviewRefused(modelMismatchRefusal(input.expectedModel, header.model));
    }
    if (input.expectedVerdict && input.expectedVerdict !== verdict) {
        throw new ReviewRefused(`the flag requests ${input.expectedVerdict}, the body's verdict line says ${verdict}`);
    }

    const pull = await githubRequest<PullResponse>({ method: 'GET', path: `/repos/${input.repo}/pulls/${input.pr}` }, deps);
    if (pull.status !== 200) {
        throw new ReviewRefused(`cannot read PR #${input.pr} in ${input.repo} (HTTP ${pull.status})`);
    }
    const currentHead = (pull.data.head?.sha ?? '').toLowerCase();
    if (!currentHead) throw new ReviewRefused(`PR #${input.pr} returned no head SHA`);
    if (input.expectedHead && !input.expectedHead.toLowerCase().startsWith(header.head12) && !currentHead.startsWith(input.expectedHead.toLowerCase())) {
        throw new ReviewRefused(`the supplied head ${sha12(input.expectedHead)} does not match line 1 (${header.head12})`);
    }
    const resolved = await resolveHead(input.repo, input.pr, header.head12, deps)
        ?? (currentHead.startsWith(header.head12) ? currentHead : null);
    if (!resolved) {
        throw new ReviewRefused(`reviewed head ${header.head12} is not among the commits of PR #${input.pr}; review the current head`);
    }
    if (resolved !== currentHead) {
        throw new ReviewRefused(
            `PR head moved: reviewed ${sha12(resolved)}, current ${sha12(currentHead)} — review the current head`,
        );
    }

    let marker = parseIssueMarker(pull.data.body ?? '');
    // CORE-2907: no marker in the body is not yet "unattributable". `gh pr create`
    // writes a receipt-backed Substrate link for the PR, and that link names the
    // Issue and the opener. Refuse only when it cannot name exactly one Issue.
    let openers: string[] | null = null;
    if (!marker) {
        const linked = deps.resolveLinkedIssue ? deps.resolveLinkedIssue({ repo: input.repo, pr: input.pr }) : null;
        if (!linked || !linked.ok) {
            throw new ReviewRefused(
                `PR #${input.pr} carries no xtrm marker in its body (<!-- xtrm issue=<REF> holder=<holder> run=<id> -->)`
                + `${linked && !linked.ok ? ` and the Substrate link does not resolve it: ${linked.reason}` : ''}; refusing to post an unattributable review`,
            );
        }
        openers = linked.holders;
        marker = { issue: linked.issueRef, holder: linked.holders[0] };
        warnings.push(`the PR body has no xtrm marker; the Issue ${linked.issueRef} and the opener come from the Substrate PR link (${linked.source})`);
    }
    // No holder in the marker means the own-PR comparison cannot be made at all:
    // refuse rather than post a review that may be of the reviewer's own PR.
    if (!marker.holder) {
        throw new ReviewRefused(
            `PR #${input.pr} has an xtrm marker without holder=, so an own-PR review cannot be excluded; ask the opener to add holder= to the marker`,
        );
    }
    if (marker.holder === input.holder || (openers ?? []).includes(input.holder)) {
        throw new ReviewRefused(`refusing own-PR review: PR #${input.pr} was opened by holder ${input.holder}`);
    }
    // The marker is the only Issue source: a branch name such as `fix/UTF-8-parser`
    // matched the ref format and became a fake Issue (CORE-2590).
    const candidate = input.issueRef ?? marker.issue ?? null;
    // A ref from the PR body is attacker-controlled text on its way to `sb`.
    if (candidate && !isSafeIssueRef(candidate)) {
        throw new ReviewRefused(`the Issue ref '${candidate}' is not a Substrate ref (expected e.g. CORE-2528); refusing to journal it`);
    }
    const issueRef = candidate;
    if (!issueRef) warnings.push('no Substrate Issue ref in the PR body; the review is not journaled');

    // CORE-2753: a review belongs to an OPEN pull request. A merged PR's review cannot be dismissed
    // (PUT …/reviews/<id>/dismissals answers 422 for a COMMENTED review), so posting one writes
    // permanent evidence into the review list and changes what a later reader sees as "the latest
    // review at this head". Measured: a comment-only review landed on an already-merged PR 75 minutes
    // after its merge commit. Decide from the object already fetched — a second call would describe a
    // different moment than the one this decision is about — and refuse on anything that is not OPEN,
    // including a response without a state, because "no answer" must not read as "open".
    const state = (pull.data.state ?? '').toUpperCase();
    // GitHub reports a merged PR as state CLOSED plus merged: true. The merge is
    // the fact that makes the review permanent, so it decides the message even
    // though the state alone would read as merely closed.
    const merged = pull.data.merged === true || state === 'MERGED';
    if (merged || state !== 'OPEN') {
        const mergeCommit = sha12(pull.data.merge_commit_sha ?? '');
        const found = merged
            ? `is MERGED${mergeCommit ? ` (merge commit ${mergeCommit})` : ''}`
            : state === ''
                ? 'returned no state'
                : `is ${state}`;
        throw new ReviewRefused(
            `PR #${input.pr} in ${input.repo} ${found} — a review can only be posted on an OPEN pull request. ` +
            'A merged or closed PR keeps the review permanently and it cannot be dismissed, so it would read as a verdict at this head. Nothing was posted.',
        );
    }

    // Line 1 names the RESOLVED head, the one `commit_id` is pinned to. Line 2 is the
    // visible attribution; the hidden marker follows it (format unchanged) so
    // existing readers keep working. An empty attribution degrades to the marker
    // alone rather than to a blank line that looks like a bug.
    const line1 = `Review by ${header.role} (${header.model}) at head ${sha12(resolved)}`;
    const rest = composed.content.trim();
    // The ref may come from the PR marker rather than the input, so pass the
    // resolved one: the line must name the Issue the receipt will journal.
    const attribution = buildAttribution({ ...input, issueRef });
    const hiddenMarker = buildMarker({ holder: input.holder, runId: input.runId, issueRef, activationId: input.activationId });
    const body = attribution
        ? `${line1}\n${attribution}\n${hiddenMarker}\n\n${rest}\n`
        : `${line1}\n${hiddenMarker}\n\n${rest}\n`;

    // The lint holds the model's text under REVIEW_BODY_SOFT_LIMIT, so the composed
    // body (line 1, attribution and marker add under 1 KB) stays below GitHub's 65536.

    // Post FIRST: a failed post must not leave the earlier block dismissed with a
    // message that claims a replacement exists (CORE-2528 rev 4 F5).
    const created = await githubRequest<ReviewResponse>({
        method: 'POST',
        path: `/repos/${input.repo}/pulls/${input.pr}/reviews`,
        body: { commit_id: resolved, event: verdict, body },
    }, deps);
    if (created.status !== 200 && created.status !== 201) {
        throw new ReviewRefused(`review post refused (HTTP ${created.status})`);
    }
    const url = created.data.html_url ?? `https://github.com/${input.repo}/pull/${input.pr}`;
    const dismissed = await dismissStaleChangesRequested(
        { repo: input.repo, pr: input.pr, head: resolved, postedId: created.data.id ?? 0 },
        deps,
        `${deps.slug}[bot]`,
        warnings,
    );
    return {
        id: created.data.id ?? 0,
        url,
        verdict,
        state: created.data.state ?? (verdict === 'APPROVE' ? 'APPROVED' : verdict === 'COMMENT' ? 'COMMENTED' : 'CHANGES_REQUESTED'),
        head: resolved,
        issueRef: issueRef ?? null,
        dismissed,
        warnings,
    };
}

async function dismissStaleChangesRequested(
    input: { repo: string; pr: number; head: string; postedId: number },
    deps: ReviewDeps,
    botLogin: string,
    warnings: string[],
): Promise<number[]> {
    const reviews: ReviewResponse[] = [];
    for (let page = 1; page <= 10; page += 1) {
        const listed = await githubRequest<ReviewResponse[]>({
            method: 'GET',
            path: `/repos/${input.repo}/pulls/${input.pr}/reviews?per_page=100&page=${page}`,
        }, deps);
        if (listed.status !== 200 || !Array.isArray(listed.data)) {
            warnings.push(`could not list reviews to dismiss a stale change request (HTTP ${listed.status})`);
            break;
        }
        reviews.push(...listed.data);
        if (listed.data.length < 100) break;
    }
    const dismissed: number[] = [];
    for (const review of reviews) {
        if (review.state !== 'CHANGES_REQUESTED') continue;
        if (review.user?.login !== botLogin) continue;
        if (typeof review.id !== 'number' || review.id === input.postedId) continue;
        const response = await githubRequest({
            method: 'PUT',
            path: `/repos/${input.repo}/pulls/${input.pr}/reviews/${review.id}/dismissals`,
            body: { message: `Superseded by a review at head ${sha12(input.head)}` },
        }, deps);
        if (response.status === 200 || response.status === 204) dismissed.push(review.id);
        else warnings.push(`could not dismiss stale review ${review.id} (HTTP ${response.status})`);
    }
    return dismissed;
}

/** The Journal receipt: a `github-review` ref plus a bounded result payload. */
export function reviewJournalArgs(
    receipt: PostedReview,
    input: PostReviewInput,
    issueRef: string,
    slug?: string | null,
    project?: string | null,
): string[] {
    const refs = JSON.stringify([{
        kind: 'github-review',
        key: receipt.url,
        value: {
            repo: input.repo,
            pr: input.pr,
            head: receipt.head,
            actor: slug ? `${slug}[bot]` : input.holder,
        },
    }]);
    // Only the bounded result fields are accepted (summary|attempted|outcome|completed|
    // validation|findings|artifactRefs|receiptRefs|provenanceRefs): a live run rejected
    // `verdict`/`head`/`artifact`. The head and the verdict stay legible in the summary
    // and in the github-review ref below, which carries them as structured data.
    const result = JSON.stringify({
        summary: `Review ${receipt.verdict} at head ${sha12(receipt.head)} for ${input.repo}#${input.pr}`,
        outcome: `review ${receipt.verdict}`,
        validation: [`posted by ${input.role}${slug ? ` app ${slug}` : ''} at head ${sha12(receipt.head)}`],
        artifactRefs: [receipt.url],
        findings: [`verdict ${receipt.verdict}`, `head ${receipt.head}`],
    });
    return withReceiptProject(
        ['journal', 'append', issueRef, '--kind', 'result', '--result', result, '--refs', refs, '--json'],
        project,
    );
}

/**
 * CORE-2611: the receipt argv for a review, with its project named explicitly.
 *
 * `sb` resolves the project from the cwd, so a review of an `xtrm` PR from a
 * `core` worktree was refused and lost its receipt. The project is resolved
 * from the Issue ref (falling back to the PR repository) and passed as
 * `--project`; an unresolvable project leaves the argv as it was.
 */
export function reviewReceiptArgs(
    receipt: PostedReview,
    input: PostReviewInput,
    issueRef: string,
    slug?: string | null,
    deps: ReceiptProjectDeps = {},
): string[] {
    const project = resolveReceiptProject({ issueRef, repo: input.repo }, deps);
    return reviewJournalArgs(receipt, input, issueRef, slug, project);
}
