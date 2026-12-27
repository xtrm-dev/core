import { failureReason, type Runner } from './runner.js';
import { remainingMs, timeoutFor, type ReviewContext } from './context.js';
import type { CheckState, CiCheck, CiFailingLog, CiStep } from './types.js';

const RED_CONCLUSIONS = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'STARTUP_FAILURE', 'ACTION_REQUIRED']);
const MAX_FAILING_LOGS = 5;
const EXCERPT_LINES = 60;
const EXCERPT_CHARS = 6000;
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

export interface RollupItem {
    __typename?: string;
    name?: string;
    context?: string;
    workflowName?: string;
    status?: string;
    conclusion?: string;
    state?: string;
    detailsUrl?: string;
    targetUrl?: string;
    startedAt?: string;
}

export function classifyRollupItem(item: RollupItem): { state: CheckState; conclusion: string | null; kind: CiCheck['kind'] } {
    if (item.__typename === 'StatusContext' || item.context !== undefined) {
        const s = (item.state ?? '').toUpperCase();
        const state: CheckState = s === 'SUCCESS' ? 'success' : s === 'FAILURE' || s === 'ERROR' ? 'failure' : 'pending';
        return { state, conclusion: s || null, kind: 'status_context' };
    }
    const status = (item.status ?? '').toUpperCase();
    const conclusion = (item.conclusion ?? '').toUpperCase();
    if (status && status !== 'COMPLETED') return { state: 'pending', conclusion: conclusion || null, kind: 'check_run' };
    if (RED_CONCLUSIONS.has(conclusion)) return { state: 'failure', conclusion, kind: 'check_run' };
    if (conclusion === 'SUCCESS') return { state: 'success', conclusion, kind: 'check_run' };
    if (conclusion === 'SKIPPED') return { state: 'skipped', conclusion, kind: 'check_run' };
    if (conclusion === 'NEUTRAL') return { state: 'neutral', conclusion, kind: 'check_run' };
    return { state: 'pending', conclusion: conclusion || null, kind: 'check_run' };
}

/** Last lines of a `gh run view --log-failed` dump, without log prefixes or ANSI. */
export function excerptFailedLog(raw: string): { excerpt: string; truncated: boolean } {
    const lines = raw
        .replace(ANSI, '')
        .split('\n')
        // gh prefixes each line with "<job>\t<step>\t<timestamp> "; keep the message.
        .map(l => {
            const parts = l.split('\t');
            const tail = parts.length >= 3 ? parts.slice(2).join('\t') : l;
            return tail.replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s?/, '');
        })
        .filter(l => l.trim() !== '');
    const tail = lines.slice(-EXCERPT_LINES);
    let text = tail.join('\n');
    let truncated = lines.length > tail.length;
    if (text.length > EXCERPT_CHARS) {
        text = text.slice(-EXCERPT_CHARS);
        truncated = true;
    }
    return { excerpt: text, truncated };
}

/**
 * The names of the PR's required checks. `null` means "could not be read"; an empty
 * set means gh reported that the branch has none.
 */
export function readRequiredCheckNames(
    run: Runner,
    cwd: string,
    pr: number,
    repo: string | null,
    timeoutMs: number,
): Set<string> | null {
    const args = ['pr', 'checks', String(pr), '--required', '--json', 'name'];
    if (repo) args.push('--repo', repo);
    const r = run('gh', args, { cwd, timeoutMs });
    // gh exits 1 with "no required checks reported" when the branch has none: that is a known empty set.
    if (r.status !== 0) return /no required checks/i.test(r.stderr + r.stdout) ? new Set() : null;
    try {
        const rows = JSON.parse(r.stdout) as Array<{ name?: string }>;
        return new Set(rows.map(x => x.name ?? ''));
    } catch {
        return null;
    }
}

function requiredNames(ctx: ReviewContext): Set<string> | null {
    if (!ctx.pr) return null;
    return readRequiredCheckNames(ctx.run, ctx.repoRoot, ctx.pr.number, ctx.ghRepo, timeoutFor(ctx, 30_000));
}

function fetchFailingLog(ctx: ReviewContext, check: CiCheck): CiFailingLog {
    const m = /\/actions\/runs\/(\d+)(?:\/job\/(\d+))?/.exec(check.url ?? '');
    if (!m) return { check: check.name, excerpt: null, truncated: false, unavailable_reason: 'no GitHub Actions run link on this check' };
    if (remainingMs(ctx) < 3000) return { check: check.name, excerpt: null, truncated: false, unavailable_reason: 'time budget exhausted' };
    const args = ['run', 'view', m[1], '--log-failed'];
    if (m[2]) args.push('--job', m[2]);
    if (ctx.ghRepo) args.push('--repo', ctx.ghRepo);
    const r = ctx.run('gh', args, { cwd: ctx.repoRoot, timeoutMs: timeoutFor(ctx, 30_000) });
    if (r.status !== 0 || !r.stdout.trim()) {
        return { check: check.name, excerpt: null, truncated: false, unavailable_reason: failureReason(r, 'gh run view --log-failed') };
    }
    const { excerpt, truncated } = excerptFailedLog(r.stdout);
    return { check: check.name, excerpt, truncated, unavailable_reason: null };
}

export function runCiStep(ctx: ReviewContext): CiStep {
    if (!ctx.pr) return { status: 'not_run', reason: 'no pull request in --from/--to mode' };
    const required = requiredNames(ctx);
    const checks: CiCheck[] = (ctx.pr.rollup as RollupItem[]).map(item => {
        const c = classifyRollupItem(item);
        const name = item.name ?? item.context ?? 'unknown';
        return {
            name,
            workflow: item.workflowName ? item.workflowName : null,
            kind: c.kind,
            state: c.state,
            conclusion: c.conclusion,
            required: required ? required.has(name) : null,
            url: item.detailsUrl || item.targetUrl || null,
        };
    });
    const counts: Record<CheckState, number> = { success: 0, failure: 0, pending: 0, neutral: 0, skipped: 0 };
    for (const c of checks) counts[c.state] += 1;
    const failing = checks.filter(c => c.state === 'failure').slice(0, MAX_FAILING_LOGS);
    return {
        status: 'ok',
        required_known: required !== null,
        counts,
        checks,
        failing_logs: failing.map(c => fetchFailingLog(ctx, c)),
    };
}
