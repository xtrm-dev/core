/**
 * `xt review merge-ready` (CORE-2916): merge a low or standard PR without an agent
 * action once xtrm-reviewer[bot] approved the exact head and CI is green.
 *
 * This is a permission path, so the sweep adds checks and removes none:
 *   - the merge guard (`mergeCheck`) runs in-process, exactly as `gh pr merge`
 *     runs it through the shim; a refusal is final here (no override path);
 *   - the guard must be ON: with `XTRM_MERGE_GUARD` unset the guard allows every
 *     merge unchecked, so the sweep refuses instead of treating that as an allow;
 *   - the guard's decision must be an APPROVED review at the current head with a
 *     verified Issue; a PARTIAL review accepted by a coordinator decision is a
 *     human judgement and stays a manual merge;
 *   - the PR must be classified `low` or `standard` (`review-classify.ts`); `high`
 *     and anything labelled deploy, promotion or cross-workstream never merge here;
 *   - the host memory gate (I4) must hold, read per PR, and fails closed;
 *   - every check is green: a failing or pending check blocks; a SKIPPED check
 *     blocks unless it is not required and the PR's base branch declares it in
 *     `.xtrm/config/merge-ready.json` (`expectedSkips`) read from that base, not
 *     the PR head; a required-check set that cannot be read blocks; any
 *     reviewer's CHANGES_REQUESTED (not only the bot's) blocks;
 *   - the merge pins `--match-head-commit <head>` and journals a `github-merge`
 *     result on the PR's Issue (`recordMerge`).
 * Every refusal is a returned outcome with a stable code. Nothing here throws on a
 * PR-level problem, so one bad PR cannot stop the sweep, and no failure path merges.
 */

import { readFileSync } from 'node:fs';

import { readRequiredCheckNames, classifyRollupItem, type RollupItem } from './review-prepare/ci.js';
import { readExpectedSkips } from './merge-ready-config.js';
import { failureReason, type Runner } from './review-prepare/runner.js';
import { classifyPullRequest, parseScrutiny, type ChangedFile, type Classification, type RiskClass, type Scrutiny } from './review-classify.js';
import { mergeCheck, mergeGuardEnabled, recordMerge, MERGE_GUARD_ENV_VAR, type MergeDecision, type MergeGuardDeps } from './merge-guard.js';
import { isSafeIssueRef, parseIssueMarkers } from './review-posting.js';
import { repoOwner } from './github-apps.js';

/** The memory gate of SKILL I4: PSI full avg10 <= 10 and MemAvailable >= 4 GB. */
export const MEMORY_GATE_MAX_PSI_FULL_AVG10 = 10;
export const MEMORY_GATE_MIN_AVAILABLE_KB = 4 * 1024 * 1024;

/** Labels that keep a PR manual, whatever its class (CORE-2916 SUCCESS). `no-auto-merge` is the operator's own opt-out. */
export const MANUAL_LABEL = /(deploy|promot|cross[-_ ]?workstream|no[-_ ]?auto[-_ ]?merge)/i;

export type OutcomeStatus = 'merged' | 'would_merge' | 'skipped' | 'refused' | 'error';

export type OutcomeCode =
    | 'merged'
    | 'would_merge'
    | 'guard_off'
    | 'view_failed'
    | 'default_branch_unknown'
    | 'not_open'
    | 'draft'
    | 'wrong_base'
    | 'manual_label'
    | 'memory_gate'
    | 'ci_not_green'
    | 'changes_requested'
    | 'guard_refused'
    | 'not_approved'
    | 'issue_unverified'
    | 'class_not_allowed'
    | 'head_moved'
    | 'merge_failed'
    | 'unexpected_error';

export interface Outcome {
    pr: number;
    status: OutcomeStatus;
    code: OutcomeCode;
    detail: string;
    head?: string;
    class?: RiskClass;
    classReasons?: string[];
    issueRef?: string | null;
    /** Set when the merge happened but the Journal receipt did not. */
    receiptError?: string;
}

export interface MemoryReading {
    psiFullAvg10: number | null;
    memAvailableKb: number | null;
}

export interface MemoryGate { holds: boolean; detail: string }

/** Pure: a missing or unparsable reading never holds the gate (fail closed). */
export function evaluateMemoryGate(reading: MemoryReading): MemoryGate {
    const { psiFullAvg10: psi, memAvailableKb: avail } = reading;
    if (psi === null || !Number.isFinite(psi)) return { holds: false, detail: 'PSI memory pressure is unreadable' };
    if (avail === null || !Number.isFinite(avail)) return { holds: false, detail: 'MemAvailable is unreadable' };
    const gb = (avail / 1024 / 1024).toFixed(1);
    if (psi > MEMORY_GATE_MAX_PSI_FULL_AVG10) return { holds: false, detail: `PSI full avg10 ${psi} > ${MEMORY_GATE_MAX_PSI_FULL_AVG10}` };
    if (avail < MEMORY_GATE_MIN_AVAILABLE_KB) return { holds: false, detail: `MemAvailable ${gb} GB < ${MEMORY_GATE_MIN_AVAILABLE_KB / 1024 / 1024} GB` };
    return { holds: true, detail: `PSI full avg10 ${psi}, MemAvailable ${gb} GB` };
}

export function parseMemoryReading(pressure: string | null, meminfo: string | null): MemoryReading {
    const psi = pressure ? /^full\s+avg10=([0-9.]+)/m.exec(pressure) : null;
    const avail = meminfo ? /^MemAvailable:\s+(\d+)\s*kB/m.exec(meminfo) : null;
    return {
        psiFullAvg10: psi ? Number(psi[1]) : null,
        memAvailableKb: avail ? Number(avail[1]) : null,
    };
}

export function readHostMemory(): MemoryReading {
    const read = (file: string): string | null => {
        try {
            return readFileSync(file, 'utf8');
        } catch {
            return null;
        }
    };
    return parseMemoryReading(read('/proc/pressure/memory'), read('/proc/meminfo'));
}

export interface CiVerdict { green: boolean; detail: string }

/**
 * A draft run leaves its rows on the head (CORE-3017): the draft's skipped jobs
 * and its failed gate stay in the rollup after `gh pr ready`. A skip or failure
 * is superseded only by a LATER success of the same job of the same workflow. A
 * pending row is never superseded, so a run that has not reported still blocks.
 */
function withoutSuperseded(rollup: RollupItem[]): RollupItem[] {
    const key = (i: RollupItem): string | null => (i.workflowName && i.name ? `${i.workflowName}\n${i.name}` : null);
    const passedAt = new Map<string, number>();
    for (const item of rollup) {
        const k = key(item);
        const at = Date.parse(item.startedAt ?? '');
        if (k && at > (passedAt.get(k) ?? 0) && classifyRollupItem(item).state === 'success') passedAt.set(k, at);
    }
    return rollup.filter((item) => {
        const { state } = classifyRollupItem(item);
        if (state !== 'skipped' && state !== 'failure') return true;
        const k = key(item);
        return !(k && (passedAt.get(k) ?? 0) > Date.parse(item.startedAt ?? ''));
    });
}

/**
 * Green means: at least one check succeeded, every required check succeeded, and
 * nothing failed or is pending. A SKIPPED job normally blocks because it did not
 * test the head (a job `if:`, a concurrency skip); it is accepted only when it is
 * not in the branch's required set and the base branch declares it as an expected
 * skip. A required check must succeed even when listed as an expected skip.
 * NEUTRAL passes, as it does on GitHub. An unreadable required-check set refuses:
 * without it the sweep cannot tell that a required job went missing.
 */
export function evaluateCi(
    rollup: RollupItem[],
    required: Set<string> | null,
    expectedSkips: ReadonlySet<string> = new Set(),
): CiVerdict {
    if (required === null) return { green: false, detail: 'the required checks of this branch could not be read' };
    if (rollup.length === 0) return { green: false, detail: 'no checks are reported for this head' };
    const rows = withoutSuperseded(rollup).map((item) => {
        const c = classifyRollupItem(item);
        return { name: item.name ?? item.context ?? 'unknown', state: c.state };
    });
    const bad = rows.filter((r) =>
        r.state === 'failure'
        || r.state === 'pending'
        || (r.state === 'skipped' && !(expectedSkips.has(r.name) && !required.has(r.name))),
    );
    if (bad.length > 0) {
        return { green: false, detail: `${bad.length} check(s) not green: ${bad.slice(0, 4).map((r) => `${r.name} ${r.state}`).join(', ')}` };
    }
    const notSuccess = [...required].filter((name) => !rows.some((r) => r.name === name && r.state === 'success'));
    if (notSuccess.length > 0) return { green: false, detail: `required check(s) without success: ${notSuccess.slice(0, 4).join(', ')}` };
    if (!rows.some((r) => r.state === 'success')) return { green: false, detail: 'no check succeeded' };
    const acceptedSkips = rows.filter((r) => r.state === 'skipped').length;
    return {
        green: true,
        detail: `${rows.length} checks, none failing or pending${acceptedSkips > 0 ? ` (${acceptedSkips} expected skip(s))` : ''}`,
    };
}

interface PullView {
    number: number;
    state: string;
    isDraft: boolean;
    baseRefName: string;
    headRefOid: string;
    labels: string[];
    body: string;
    rollup: RollupItem[];
    files: ChangedFile[];
    /** Reviewers (any author) whose latest review is CHANGES_REQUESTED, plus the PR-level decision. */
    changesRequestedBy: string[];
}

export interface MergeReadyDeps {
    run: Runner;
    cwd: string;
    /** Resolved `gh` for the merge itself; the sweep does not go through the shim a second time. */
    ghBinary: string;
    env: NodeJS.ProcessEnv;
    guard: MergeGuardDeps;
    readMemory: () => MemoryReading;
    log?: (line: string) => void;
}

export interface MergeReadyOptions {
    repo: string;
    /** Explicit PRs, or all open PRs when empty. */
    prs: number[];
    dryRun: boolean;
    method: 'merge' | 'squash' | 'rebase';
    /** Classes that may merge. `high` is never accepted. */
    classes: RiskClass[];
}

const GH_TIMEOUT_MS = 45_000;

/**
 * The changed files with their OLD paths. `gh pr view --json files` lists only the
 * new path of a rename, so a PR that renames `hooks/x.mjs` to `lib/x.mjs` would
 * look neutral. The REST list carries `previous_filename`.
 */
function readFiles(deps: MergeReadyDeps, repo: string, pr: number): ChangedFile[] | string {
    const jq = '.[] | {filename, previous_filename, additions, deletions} | tojson';
    const r = deps.run('gh', ['api', '--paginate', `repos/${repo}/pulls/${pr}/files?per_page=100`, '--jq', jq], { cwd: deps.cwd, timeoutMs: GH_TIMEOUT_MS });
    if (r.status !== 0) return failureReason(r, `gh api pulls/${pr}/files`);
    const files: ChangedFile[] = [];
    for (const line of r.stdout.split('\n')) {
        if (!line.trim()) continue;
        try {
            const row = JSON.parse(line) as { filename?: unknown; previous_filename?: unknown; additions?: unknown; deletions?: unknown };
            if (typeof row.filename !== 'string' || row.filename === '') return `gh api pulls/${pr}/files: a row has no filename`;
            files.push({
                path: row.filename,
                ...(typeof row.previous_filename === 'string' && row.previous_filename ? { previousPath: row.previous_filename } : {}),
                additions: Number(row.additions ?? 0),
                deletions: Number(row.deletions ?? 0),
            });
        } catch {
            return `gh api pulls/${pr}/files: output is not JSON`;
        }
    }
    return files;
}

/** `withFiles: false` skips the paginated file list; the pre-merge re-read needs only head and state. */
function viewPull(deps: MergeReadyDeps, repo: string, pr: number, withFiles = true): PullView | string {
    const fields = 'number,state,isDraft,baseRefName,headRefOid,labels,body,statusCheckRollup,reviewDecision,latestReviews';
    const r = deps.run('gh', ['pr', 'view', String(pr), '--repo', repo, '--json', fields], { cwd: deps.cwd, timeoutMs: GH_TIMEOUT_MS });
    if (r.status !== 0) return failureReason(r, `gh pr view ${pr}`);
    let data: Record<string, unknown>;
    try {
        data = JSON.parse(r.stdout) as Record<string, unknown>;
    } catch {
        return `gh pr view ${pr}: output is not JSON`;
    }
    const head = typeof data.headRefOid === 'string' ? data.headRefOid : '';
    if (!/^[0-9a-f]{40}$/i.test(head)) return `gh pr view ${pr}: no head commit id in the response`;
    const labels = Array.isArray(data.labels)
        ? data.labels.map((l) => (l && typeof l === 'object' ? String((l as { name?: unknown }).name ?? '') : String(l)))
        : [];
    const files = withFiles ? readFiles(deps, repo, pr) : [];
    if (typeof files === 'string') return files;
    const changesRequestedBy: string[] = [];
    if (data.reviewDecision === 'CHANGES_REQUESTED') changesRequestedBy.push('(PR review decision)');
    if (Array.isArray(data.latestReviews)) {
        for (const review of data.latestReviews as Array<{ state?: unknown; author?: { login?: unknown } }>) {
            if (review?.state === 'CHANGES_REQUESTED') changesRequestedBy.push(String(review.author?.login ?? 'unknown'));
        }
    }
    return {
        number: Number(data.number ?? pr),
        state: String(data.state ?? ''),
        isDraft: data.isDraft === true,
        baseRefName: String(data.baseRefName ?? ''),
        headRefOid: head,
        labels,
        body: typeof data.body === 'string' ? data.body : '',
        rollup: Array.isArray(data.statusCheckRollup) ? data.statusCheckRollup as RollupItem[] : [],
        files,
        changesRequestedBy,
    };
}

function defaultBranch(deps: MergeReadyDeps, repo: string): string | null {
    const r = deps.run('gh', ['repo', 'view', repo, '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name'], { cwd: deps.cwd, timeoutMs: GH_TIMEOUT_MS });
    const name = r.stdout.trim();
    return r.status === 0 && /^[\w./-]+$/.test(name) ? name : null;
}

/** The Issue's SCRUTINY from `sb issue show --json`; null when it cannot be read. */
function readScrutiny(deps: MergeReadyDeps, ref: string): Scrutiny | null {
    if (!isSafeIssueRef(ref)) return null;
    const r = deps.run('sb', ['issue', 'show', ref, '--json'], { cwd: deps.cwd, timeoutMs: 10_000 });
    if (r.status !== 0) return null;
    const start = r.stdout.indexOf('{');
    if (start < 0) return null;
    try {
        const envelope = JSON.parse(r.stdout.slice(start)) as { ok?: unknown; data?: { humanRef?: unknown; contract?: { scrutiny?: unknown } } };
        if (envelope.ok !== true || envelope.data?.humanRef !== ref) return null;
        return parseScrutiny(envelope.data?.contract?.scrutiny);
    } catch {
        return null;
    }
}

function out(pr: number, status: OutcomeStatus, code: OutcomeCode, detail: string, extra: Partial<Outcome> = {}): Outcome {
    return { pr, status, code, detail, ...extra };
}

/** Decide, and merge when allowed, one PR. Never throws for a PR-level problem. */
export async function mergeReadyOne(pr: number, opts: MergeReadyOptions, deps: MergeReadyDeps, base: string): Promise<Outcome> {
    const view = viewPull(deps, opts.repo, pr);
    if (typeof view === 'string') return out(pr, 'error', 'view_failed', view);
    const head = view.headRefOid;
    const at = { head };

    if (view.state !== 'OPEN') return out(pr, 'skipped', 'not_open', `state is ${view.state}`, at);
    if (view.isDraft) return out(pr, 'skipped', 'draft', 'the PR is a draft', at);
    if (view.baseRefName !== base) {
        return out(pr, 'skipped', 'wrong_base', `base is ${view.baseRefName}, not ${base}: promotion and stacked PRs stay manual`, at);
    }
    const manual = view.labels.find((l) => MANUAL_LABEL.test(l));
    if (manual) return out(pr, 'skipped', 'manual_label', `label "${manual}" keeps this PR manual`, at);

    const memory = evaluateMemoryGate(deps.readMemory());
    if (!memory.holds) return out(pr, 'refused', 'memory_gate', `host memory gate does not hold: ${memory.detail}`, at);

    const required = readRequiredCheckNames(deps.run, deps.cwd, pr, opts.repo, GH_TIMEOUT_MS);
    const expectedSkips = readExpectedSkips(deps.run, deps.cwd, opts.repo, view.baseRefName, GH_TIMEOUT_MS);
    const ci = evaluateCi(view.rollup, required, expectedSkips);
    if (!ci.green) return out(pr, 'refused', 'ci_not_green', ci.detail, at);

    // A manual merge shows a human's CHANGES_REQUESTED; the guard reads only the
    // bot's reviews, so the sweep must read everyone's.
    if (view.changesRequestedBy.length > 0) {
        return out(pr, 'refused', 'changes_requested', `changes requested by ${[...new Set(view.changesRequestedBy)].join(', ')}`, at);
    }

    // The same guard as a manual merge. No override path exists in this command.
    const decision: MergeDecision = await mergeCheck({ repo: opts.repo, pr }, deps.guard);
    if (!decision.allow) return out(pr, 'refused', 'guard_refused', decision.reason, { ...at, issueRef: decision.issueRef ?? null });
    if (decision.reviewState !== 'APPROVED') {
        return out(pr, 'refused', 'not_approved', `the guard allowed on a ${decision.reviewState ?? 'missing'} review; only an APPROVED review auto-merges`, { ...at, issueRef: decision.issueRef ?? null });
    }
    if (decision.head !== head || decision.reviewHead !== head) {
        return out(pr, 'refused', 'head_moved', `the approval is at ${(decision.reviewHead ?? '').slice(0, 12)}, the checks were read at ${head.slice(0, 12)}`, at);
    }
    const issueRef = decision.issueRef ?? null;
    if (!issueRef || decision.issueLookup !== 'verified') {
        return out(pr, 'refused', 'issue_unverified', `the Issue ${issueRef ?? '(none)'} was not verified (${decision.issueLookup ?? 'no lookup'}); only a verified Issue auto-merges`, { ...at, issueRef });
    }
    // The marker the guard resolved must be the one in the body this sweep classified.
    const markerRef = parseIssueMarkers(view.body).map((m) => m.issue).filter(Boolean).pop();
    if (markerRef && markerRef !== issueRef) {
        return out(pr, 'refused', 'issue_unverified', `the body marker names ${markerRef} but the guard resolved ${issueRef}`, { ...at, issueRef });
    }

    const scrutiny = readScrutiny(deps, issueRef);
    const classification: Classification = classifyPullRequest({ files: view.files, scrutiny });
    const classInfo = { class: classification.class, classReasons: classification.reasons };
    if (classification.class === 'high' || !opts.classes.includes(classification.class)) {
        return out(pr, 'skipped', 'class_not_allowed', `class ${classification.class}: ${classification.reasons.join('; ')}`, { ...at, issueRef, ...classInfo });
    }

    // One more read of the head right before the merge. The pin below is the real
    // guarantee; this makes the refusal explain itself instead of showing a gh error.
    const again = viewPull(deps, opts.repo, pr, false);
    if (typeof again === 'string') return out(pr, 'error', 'view_failed', again, { ...at, issueRef, ...classInfo });
    if (again.headRefOid !== head || again.state !== 'OPEN') {
        return out(pr, 'refused', 'head_moved', `the head moved from ${head.slice(0, 12)} to ${again.headRefOid.slice(0, 12)} after the approval was read`, { ...at, issueRef, ...classInfo });
    }

    if (opts.dryRun) {
        return out(pr, 'would_merge', 'would_merge', `approved at ${head.slice(0, 12)}, CI green, class ${classification.class}`, { ...at, issueRef, ...classInfo });
    }

    const merged = deps.run(deps.ghBinary, ['pr', 'merge', String(pr), '--repo', opts.repo, `--${opts.method}`, '--match-head-commit', head], { cwd: deps.cwd, timeoutMs: 120_000 });
    if (merged.status !== 0) {
        return out(pr, 'error', 'merge_failed', failureReason(merged, `gh pr merge ${pr}`), { ...at, issueRef, ...classInfo });
    }
    const receipt = recordMerge({ repo: opts.repo, pr, head, issueRef }, { ...deps.guard, env: deps.env });
    return out(pr, 'merged', 'merged', `merged at ${head.slice(0, 12)} (class ${classification.class})`, {
        ...at,
        issueRef,
        ...classInfo,
        ...(receipt.ok ? {} : { receiptError: receipt.error ?? 'the Journal receipt failed' }),
    });
}

/** More open PRs than this are not listed in one sweep; the sweep says so. */
export const OPEN_PR_LIMIT = 100;

export function listOpenPulls(deps: MergeReadyDeps, repo: string): { prs: number[]; truncated: boolean } | string {
    const r = deps.run('gh', ['pr', 'list', '--repo', repo, '--state', 'open', '--limit', String(OPEN_PR_LIMIT + 1), '--json', 'number'], { cwd: deps.cwd, timeoutMs: GH_TIMEOUT_MS });
    if (r.status !== 0) return failureReason(r, 'gh pr list');
    try {
        const rows = JSON.parse(r.stdout) as Array<{ number?: number }>;
        const prs = rows.map((row) => Number(row.number)).filter((n) => Number.isInteger(n) && n > 0).sort((a, b) => a - b);
        return { prs: prs.slice(0, OPEN_PR_LIMIT), truncated: prs.length > OPEN_PR_LIMIT };
    } catch {
        return 'gh pr list: output is not JSON';
    }
}

export interface SweepResult {
    repo: string;
    guardOn: boolean;
    outcomes: Outcome[];
    /** Non-fatal notes, e.g. a truncated PR list. */
    warnings: string[];
    /** A sweep-level refusal (guard off, default branch unknown, list failed). */
    error?: string;
}

export async function mergeReadySweep(opts: MergeReadyOptions, deps: MergeReadyDeps): Promise<SweepResult> {
    const result: SweepResult = { repo: opts.repo, guardOn: mergeGuardEnabled(deps.env), outcomes: [], warnings: [] };
    if (!repoOwner(opts.repo) || opts.repo !== opts.repo.trim()) {
        result.error = `'${opts.repo}' is not an owner/name repository slug`;
        return result;
    }
    if (opts.classes.includes('high')) {
        result.error = 'the class "high" never auto-merges; remove it from --classes';
        return result;
    }
    if (!result.guardOn) {
        result.error = `the merge guard is off (${MERGE_GUARD_ENV_VAR} is not set); with the guard off every merge is allowed unchecked, so the sweep refuses to merge`;
        return result;
    }
    const base = defaultBranch(deps, opts.repo);
    if (!base) {
        result.error = `cannot read the default branch of ${opts.repo}`;
        return result;
    }
    let prs = opts.prs;
    if (prs.length === 0) {
        const listed = listOpenPulls(deps, opts.repo);
        if (typeof listed === 'string') {
            result.error = listed;
            return result;
        }
        prs = listed.prs;
        if (listed.truncated) result.warnings.push(`more than ${OPEN_PR_LIMIT} open pull requests: only ${OPEN_PR_LIMIT} were listed; name the others explicitly`);
    }
    for (const pr of prs) {
        let outcome: Outcome;
        try {
            outcome = await mergeReadyOne(pr, opts, deps, base);
        } catch (error) {
            outcome = out(pr, 'error', 'unexpected_error', `unexpected error: ${(error as Error).message}`);
        }
        result.outcomes.push(outcome);
        deps.log?.(`#${pr} ${outcome.status} ${outcome.code}: ${outcome.detail}`);
    }
    return result;
}
