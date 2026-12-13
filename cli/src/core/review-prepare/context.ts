import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { failureReason, type Runner } from './runner.js';
import { parseUnifiedDiff, type FileDiff } from './diff.js';
import { ReviewInputError, type BundleSubject } from './types.js';

/** Total wall-clock budget; the command targets under two minutes on a typical core PR. */
export const DEFAULT_BUDGET_MS = 110_000;

export interface PrMeta {
    number: number;
    title: string | null;
    url: string | null;
    state: string | null;
    baseOid: string;
    headOid: string;
    rollup: unknown[];
}

export interface ReviewContext {
    run: Runner;
    repoRoot: string;
    scratch: string;
    outDir: string;
    deadline: number;
    now: () => number;
    subject: BundleSubject;
    pr: PrMeta | null;
    files: FileDiff[];
    /** Repo slug passed to `gh` calls, or null to let gh infer it. */
    ghRepo: string | null;
    /** Extract the tree of `sha` into the scratch dir (memoized). Throws when it cannot. */
    tree(sha: string): string;
    ocrScriptCandidates: string[];
}

export function remainingMs(ctx: Pick<ReviewContext, 'deadline' | 'now'>): number {
    return ctx.deadline - ctx.now();
}

/** Per-process timeout: the cap, shrunk to what is left of the budget. */
export function timeoutFor(ctx: Pick<ReviewContext, 'deadline' | 'now'>, capMs: number): number {
    return Math.max(1000, Math.min(capMs, remainingMs(ctx)));
}

export function git(run: Runner, cwd: string, args: string[], timeoutMs = 60_000) {
    return run('git', ['-c', 'core.quotepath=false', ...args], { cwd, timeoutMs });
}

export function repoRootOf(run: Runner, cwd: string): string {
    const r = git(run, cwd, ['rev-parse', '--show-toplevel'], 10_000);
    if (r.status !== 0 || !r.stdout.trim()) throw new ReviewInputError(`not inside a git repository: ${cwd}`);
    return r.stdout.trim();
}

function hasCommit(run: Runner, root: string, sha: string): boolean {
    return git(run, root, ['cat-file', '-e', `${sha}^{commit}`], 10_000).status === 0;
}

/**
 * Make sure `sha` is in the local object store. A fetch writes objects only: no
 * ref, no FETCH_HEAD, no working-tree change.
 */
export function ensureCommit(run: Runner, root: string, sha: string, fetchRef?: string): boolean {
    if (hasCommit(run, root, sha)) return true;
    for (const ref of fetchRef ? [fetchRef, sha] : [sha]) {
        git(run, root, ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', 'origin', ref], 90_000);
        if (hasCommit(run, root, sha)) return true;
    }
    return false;
}

export function resolveRef(run: Runner, root: string, ref: string): string {
    const r = git(run, root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], 10_000);
    const sha = r.stdout.trim();
    if (r.status !== 0 || !sha) throw new ReviewInputError(`cannot resolve ref: ${ref}`);
    return sha;
}

export function readPrMeta(run: Runner, root: string, pr: number, repo: string | null): PrMeta {
    const args = ['pr', 'view', String(pr), '--json', 'number,title,url,state,baseRefOid,headRefOid,statusCheckRollup'];
    if (repo) args.push('--repo', repo);
    const r = run('gh', args, { cwd: root, timeoutMs: 45_000 });
    if (r.status !== 0) throw new ReviewInputError(failureReason(r, `gh pr view ${pr}`));
    let parsed: Record<string, unknown>;
    try {
        parsed = JSON.parse(r.stdout) as Record<string, unknown>;
    } catch {
        throw new ReviewInputError(`gh pr view ${pr}: output is not JSON`);
    }
    const baseOid = String(parsed.baseRefOid ?? '');
    const headOid = String(parsed.headRefOid ?? '');
    if (!/^[0-9a-f]{40}$/.test(baseOid) || !/^[0-9a-f]{40}$/.test(headOid)) {
        throw new ReviewInputError(`gh pr view ${pr}: no base/head commit ids in the response`);
    }
    return {
        number: Number(parsed.number ?? pr),
        title: typeof parsed.title === 'string' ? parsed.title : null,
        url: typeof parsed.url === 'string' ? parsed.url : null,
        state: typeof parsed.state === 'string' ? parsed.state : null,
        baseOid,
        headOid,
        rollup: Array.isArray(parsed.statusCheckRollup) ? parsed.statusCheckRollup : [],
    };
}

export interface ResolveInput {
    pr?: number;
    from?: string;
    to?: string;
    repo?: string;
}

export interface ResolvedSubject {
    subject: BundleSubject;
    pr: PrMeta | null;
}

export function resolveSubject(run: Runner, root: string, input: ResolveInput): ResolvedSubject {
    if (input.pr !== undefined) {
        const meta = readPrMeta(run, root, input.pr, input.repo ?? null);
        const pullRef = `refs/pull/${meta.number}/head`;
        ensureCommit(run, root, meta.headOid, pullRef);
        ensureCommit(run, root, meta.baseOid);
        const mb = git(run, root, ['merge-base', meta.baseOid, meta.headOid], 20_000);
        return {
            pr: meta,
            subject: {
                mode: 'pr',
                repo: input.repo ?? null,
                pr: meta.number,
                title: meta.title,
                url: meta.url,
                state: meta.state,
                base: meta.baseOid,
                head: meta.headOid,
                merge_base: mb.status === 0 && mb.stdout.trim() ? mb.stdout.trim() : null,
            },
        };
    }
    const base = resolveRef(run, root, input.from as string);
    const head = resolveRef(run, root, input.to as string);
    const mb = git(run, root, ['merge-base', base, head], 20_000);
    return {
        pr: null,
        subject: {
            mode: 'range',
            repo: input.repo ?? null,
            pr: null,
            title: null,
            url: null,
            state: null,
            base,
            head,
            merge_base: mb.status === 0 && mb.stdout.trim() ? mb.stdout.trim() : null,
        },
    };
}

/** Diff of head against the merge base (the PR's own change), parsed. */
export function readDiff(run: Runner, root: string, subject: BundleSubject): FileDiff[] {
    const from = subject.merge_base ?? subject.base;
    const r = git(run, root, ['diff', '--no-color', '--no-ext-diff', '--no-renames', '--unified=0', from, subject.head], 90_000);
    if (r.status !== 0) throw new Error(failureReason(r, 'git diff'));
    return parseUnifiedDiff(r.stdout);
}

export function makeTreeExtractor(run: Runner, root: string, scratch: string): (sha: string) => string {
    const cache = new Map<string, string>();
    return (sha: string) => {
        const hit = cache.get(sha);
        if (hit) return hit;
        const dir = path.join(scratch, `tree-${sha.slice(0, 12)}`);
        fs.mkdirSync(dir, { recursive: true });
        const tar = path.join(scratch, `tree-${sha.slice(0, 12)}.tar`);
        const a = git(run, root, ['archive', '--format=tar', '-o', tar, sha], 120_000);
        if (a.status !== 0) throw new Error(failureReason(a, `git archive ${sha.slice(0, 8)}`));
        const x = run('tar', ['-xf', tar, '-C', dir], { timeoutMs: 120_000 });
        fs.rmSync(tar, { force: true });
        if (x.status !== 0) throw new Error(failureReason(x, 'tar extract'));
        cache.set(sha, dir);
        return dir;
    };
}

export function defaultScratch(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'xt-review-prepare-'));
}
