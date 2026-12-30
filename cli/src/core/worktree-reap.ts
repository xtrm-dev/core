/**
 * Worktree reaper — out-of-band, safe-by-construction reclaim of abandoned worktrees.
 *
 * A worktree is reapable only when ALL safety conditions hold. Every condition that
 * fails is reported by name; nothing is removed on a failed condition and no flag
 * skips the predicate. The predicate was hand-validated against 317 live worktrees
 * during incident mercury-market-data-9kjj4 with zero false positives.
 *
 * This module evaluates and measures only. Removal lives in commands/worktree.ts so
 * the predicate stays testable without a filesystem mutation path.
 */

import { spawnSync } from 'node:child_process';
import type { Dirent, Stats } from 'node:fs';
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

/**
 * Paths excluded from the "recent work" and "git clean" tests.
 *
 * This list is the feature. Agent tooling rewrites AGENTS.md, CLAUDE.md and
 * .beads/interactions.jsonl on every session, so without these exclusions the dirty
 * test measures scaffolding churn instead of work: 209 of 317 worktrees read as
 * "dirty" while holding nothing.
 */
export const WORK_EXCLUDED_NAMES: readonly string[] = [
    'node_modules',
    '.venv',
    'venv',
    '.git',
    '.beads',
    '.xtrm',
    '.specialists',
    '.claude',
    '.pi',
    'AGENTS.md',
    'CLAUDE.md',
];

/** Regenerable build artifacts. Hold no work; reclaimable independently of the worktree. */
export const ARTIFACT_DIR_NAMES: readonly string[] = ['node_modules', '.venv', 'venv', '.gitnexus'];

/** Fail-closed bound on the source walk. A truncated scan is reported, never treated as clean. */
export const MAX_SCAN_ENTRIES = 200_000;

const EXCLUDED = new Set(WORK_EXCLUDED_NAMES);
const ARTIFACTS = new Set(ARTIFACT_DIR_NAMES);

/** Untracked or ignored entries known to hold no work. Every other one holds the worktree. */
export const KNOWN_LOCAL_FILES = /(__pycache__\/|\.pyc$|^\.xtrm\/skills\/default\/service-knowledge\/cache\/|^\.xtrm\/\.last-reap-sweep|^\.xtrm\/\.service-knowledge-drift-pending|^\.xtrm\/debug\.db|^\.xtrm\/session-meta\.json|^\.specialists\/(default|user|logs\/)|^\.?(ruff|pytest|mypy)_cache\/|\.hypothesis\/|^node_modules\/?$|\/node_modules\/?$|(^|\/)dist\/$|^\.venv\/?$|^coverage\/|^\.coverage$|^\.wrangler\/|\.codegraph\/|\.tsbuildinfo$|\.egg-info\/$|^\.gitnexus\/|(^|\/)\.vite\/|\/\.(ruff|pytest|mypy)_cache\/)/;

export type ReapConditionName =
    | 'not-kept'
    | 'not-locked'
    | 'no-nested-worktree'
    | 'not-current-worktree'
    | 'no-live-process'
    | 'no-recent-work'
    | 'git-clean'
    | 'head-merged'
    | 'scan-complete';

export interface ReapCondition {
    name: ReapConditionName;
    pass: boolean;
    detail: string;
}

export interface ArtifactEntry {
    path: string;
    bytes: number;
}

export interface WorktreeScan {
    /** Newest mtime among files that count as work (exclusions applied). */
    newestWorkMtimeMs: number | null;
    /** Path of the file that set newestWorkMtimeMs — makes the exclusion list auditable. */
    newestWorkPath: string | null;
    sourceBytes: number;
    artifacts: ArtifactEntry[];
    artifactBytes: number;
    /** Entries not owned by this uid. Unprivileged reclaim cannot remove them. */
    rootOwnedPaths: string[];
    rootOwnedBytes: number;
    truncated: boolean;
    entriesScanned: number;
}

export interface ReapCandidate {
    component: 'xt.worktree_reap.candidate';
    repo: string;
    path: string;
    branch: string | null;
    isMainWorktree: boolean;
    conditions: ReapCondition[];
    failed: ReapConditionName[];
    /** All conditions hold: the whole worktree may be removed. */
    reapable: boolean;
    /** No live process and idle past the artifact threshold: artifacts may be reclaimed. */
    artifactsReclaimable: boolean;
    idleDays: number | null;
    totalBytes: number;
    artifactBytes: number;
    artifacts: ArtifactEntry[];
    blockedBytes: number;
    rootOwnedPaths: string[];
    scanTruncated: boolean;
    livePids: number[];
}

export interface ReapPlan {
    component: 'xt.worktree_reap';
    checked_at_ms: number;
    mode: 'dry_run' | 'apply';
    artifact_threshold_days: number;
    worktree_threshold_days: number;
    repos: string[];
    candidates: ReapCandidate[];
    summary: {
        checked: number;
        reapable: number;
        artifacts_only: number;
        held: number;
        reclaimable_bytes: number;
        artifact_bytes: number;
        blocked_bytes: number;
        root_owned_trees: number;
        scan_truncated: number;
    };
}

/** Parse `7d`, `12h`, `30m` or a bare number of days into days. */
export function parseDurationDays(input: string | number | undefined, fallback: number): number {
    if (input === undefined || input === null || input === '') return fallback;
    if (typeof input === 'number') return Number.isFinite(input) && input >= 0 ? input : fallback;

    const match = /^(\d+(?:\.\d+)?)\s*([dhm]?)$/i.exec(input.trim());
    if (!match) return fallback;

    const value = Number(match[1]);
    if (!Number.isFinite(value) || value < 0) return fallback;

    switch ((match[2] ?? 'd').toLowerCase()) {
        case 'h': return value / 24;
        case 'm': return value / 1440;
        default: return value;
    }
}

/**
 * Map every readable process cwd on the host.
 *
 * /proc/<pid>/cwd is readable only for processes this uid can ptrace, so the map
 * covers our own processes. That is the population that owns worktrees; a worktree
 * held by another user's process also fails the mtime and git conditions in practice.
 */
export function readProcessCwds(procRoot = '/proc', options: { strict?: boolean } = {}): Map<string, number[]> {
    const cwds = new Map<string, number[]>();

    let entries: string[];
    try {
        entries = readdirSync(procRoot);
    } catch (error) {
        // A caller whose decision is "is anything alive in this directory" cannot
        // tell an empty map from an unreadable one, so it must be able to refuse
        // instead of assuming nothing is in use.
        if (options.strict) {
            const message = error instanceof Error ? error.message : String(error);
            throw new Error(`cannot enumerate process working directories under ${procRoot}: ${message}`);
        }
        return cwds;
    }

    for (const entry of entries) {
        if (!/^\d+$/.test(entry)) continue;
        const pid = Number(entry);

        let target: string;
        try {
            target = readlinkSync(join(procRoot, entry, 'cwd'));
        } catch {
            continue; // not ours, or exited between readdir and readlink
        }
        // The kernel renders a cwd whose directory was removed as "<path> (deleted)",
        // which would never equal the real directory.
        if (target.endsWith(' (deleted)')) target = target.slice(0, -' (deleted)'.length);

        const existing = cwds.get(target);
        if (existing) existing.push(pid);
        else cwds.set(target, [pid]);
    }

    return cwds;
}

/**
 * Every path a readable process holds: cwd, executable, open files and absolute
 * arguments. Same shape as `readProcessCwds`, so `livePidsFor` reads it unchanged.
 */
export function readProcessPathUses(procRoot = '/proc', options: { strict?: boolean } = {}): Map<string, number[]> {
    const uses = readProcessCwds(procRoot, options);
    const add = (target: string, pid: number) => {
        const real = realPath(target);
        const pids = uses.get(real);
        if (pids) pids.push(pid);
        else uses.set(real, [pid]);
    };

    let entries: string[] = [];
    try { entries = readdirSync(procRoot); } catch { return uses; }

    for (const entry of entries) {
        if (!/^\d+$/.test(entry)) continue;
        const pid = Number(entry);
        const dir = join(procRoot, entry);
        const link = (path: string) => {
            try {
                const target = readlinkSync(path);
                if (target.startsWith('/')) add(target, pid);
            } catch { /* not ours, or gone */ }
        };
        link(join(dir, 'exe'));
        try { for (const fd of readdirSync(join(dir, 'fd'))) link(join(dir, 'fd', fd)); } catch { /* not ours */ }
        try {
            for (const arg of readFileSync(join(dir, 'cmdline'), 'utf8').split('\0')) {
                if (arg.startsWith('/')) add(arg, pid);
            }
        } catch { /* not ours, or gone */ }
    }

    return uses;
}

/** The path with links resolved, or merely normalised when it no longer exists. */
export function realPath(path: string): string {
    try {
        return realpathSync(path);
    } catch {
        return resolve(path);
    }
}

/**
 * Keep list: one regular expression per line, matched against the worktree path.
 * A bad expression throws, because dropping it would expose what it protects.
 */
export function readKeepList(file: string, required = false): RegExp[] {
    let text: string;
    try {
        text = readFileSync(file, 'utf8');
    } catch (error) {
        if (!required && (error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw new Error(`cannot read keep list ${file}: ${(error as Error).message}`);
    }
    return text.split('\n')
        .map(line => line.trim())
        .filter(line => line && !line.startsWith('#'))
        .map(line => new RegExp(line));
}

/** Head commit → PR number of the merged pull requests. Empty when GitHub cannot answer. */
export function mergedPrHeads(repoRoot: string): Map<string, number> {
    const r = spawnSync('gh', ['pr', 'list', '--state', 'merged', '--limit', '1000', '--json', 'number,headRefOid'], {
        cwd: repoRoot, encoding: 'utf8', stdio: 'pipe', timeout: 60_000, maxBuffer: 16 * 1024 * 1024,
    });
    if (r.status !== 0) {
        // Fail closed, but say so: without this list squash-merged work is never reaped.
        console.warn(`worktree reap: no merged PR list for ${repoRoot}: ${(r.stderr ?? '').trim().split('\n')[0] || r.error?.message}`);
        return new Map();
    }
    try {
        const prs = JSON.parse(r.stdout) as { number: number; headRefOid: string }[];
        return new Map(prs.map(pr => [pr.headRefOid, pr.number]));
    } catch {
        return new Map();
    }
}

function isInside(child: string, parent: string): boolean {
    return child === parent || child.startsWith(`${parent}${sep}`);
}

/** Pids whose cwd is inside `worktreePath`. */
export function livePidsFor(worktreePath: string, cwds: Map<string, number[]>): number[] {
    // /proc reports kernel-real paths, so a symlinked repo root must be resolved
    // before the prefix comparison or every holder looks absent.
    let root: string;
    try {
        root = realpathSync(worktreePath);
    } catch {
        root = resolve(worktreePath);
    }
    const pids: number[] = [];

    for (const [cwd, cwdPids] of cwds) {
        if (isInside(cwd, root)) pids.push(...cwdPids);
    }

    return [...new Set(pids)].sort((a, b) => a - b);
}

function duBytes(path: string): number {
    const r = spawnSync('du', ['-sb', '--', path], { encoding: 'utf8', stdio: 'pipe' });
    if (r.status !== 0 && !r.stdout) return 0;
    const first = (r.stdout ?? '').split('\n')[0] ?? '';
    const bytes = Number(first.split('\t')[0]);
    return Number.isFinite(bytes) ? bytes : 0;
}

/**
 * Detect entries this uid does not own.
 *
 * Containerised builds leave root-owned trees that unprivileged reclaim cannot remove;
 * this blocked reclaim three separate times during the incident. Probe cheaply with
 * `-quit`, and only pay for the byte count when the probe hits.
 */
function findRootOwned(path: string, uid: number): { paths: string[]; bytes: number } {
    // Prune the directories that hold *other* registered worktrees, so a nested worktree's
    // root-owned tree is attributed to that worktree alone. Without this the parent and the
    // child both report the same bytes and the blocked total is double counted.
    const prune = ['-name', '.git', '-o', '-name', '.xtrm', '-o', '-name', '.worktrees'];
    const scope = [path, '(', ...prune, ')', '-prune', '-o', '!', '-user', String(uid)];

    const probe = spawnSync('find', [...scope, '-print', '-quit'], {
        encoding: 'utf8', stdio: 'pipe',
    });

    const hit = (probe.stdout ?? '').trim();
    if (!hit) return { paths: [], bytes: 0 };

    const full = spawnSync('find', [...scope, '-printf', '%s\\t%p\\n'], {
        encoding: 'utf8', stdio: 'pipe', maxBuffer: 64 * 1024 * 1024,
    });

    let bytes = 0;
    const paths: string[] = [];
    for (const line of (full.stdout ?? '').split('\n')) {
        if (!line) continue;
        const tab = line.indexOf('\t');
        if (tab === -1) continue;
        const size = Number(line.slice(0, tab));
        if (Number.isFinite(size)) bytes += size;
        if (paths.length < 10) paths.push(line.slice(tab + 1));
    }

    return { paths: paths.length > 0 ? paths : [hit], bytes };
}

/**
 * Walk the worktree once: newest work mtime, source size, artifact dirs, root-owned trees.
 *
 * Artifact directories are recorded and not descended into — `du` sizes them in C.
 */
export function scanWorktree(worktreePath: string, uid = process.getuid?.() ?? -1): WorktreeScan {
    const scan: WorktreeScan = {
        newestWorkMtimeMs: null,
        newestWorkPath: null,
        sourceBytes: 0,
        artifacts: [],
        artifactBytes: 0,
        rootOwnedPaths: [],
        rootOwnedBytes: 0,
        truncated: false,
        entriesScanned: 0,
    };

    const queue: string[] = [worktreePath];

    while (queue.length > 0) {
        const dir = queue.pop() as string;

        let entries: Dirent[];
        try {
            entries = readdirSync(dir, { withFileTypes: true, encoding: 'utf8' }) as Dirent[];
        } catch {
            continue;
        }

        for (const entry of entries) {
            if (scan.entriesScanned >= MAX_SCAN_ENTRIES) {
                scan.truncated = true;
                break;
            }
            scan.entriesScanned += 1;

            const full = join(dir, entry.name);

            if (entry.isDirectory()) {
                if (ARTIFACTS.has(entry.name)) {
                    const bytes = duBytes(full);
                    scan.artifacts.push({ path: full, bytes });
                    scan.artifactBytes += bytes;
                    continue;
                }
                if (EXCLUDED.has(entry.name)) continue;
                queue.push(full);
                continue;
            }

            if (!entry.isFile()) continue; // symlinks, sockets, fifos hold no work

            let stat: Stats;
            try {
                stat = lstatSync(full);
            } catch {
                continue;
            }

            scan.sourceBytes += stat.size;
            if (EXCLUDED.has(entry.name)) continue;

            const mtime = stat.mtimeMs;
            if (scan.newestWorkMtimeMs === null || mtime > scan.newestWorkMtimeMs) {
                scan.newestWorkMtimeMs = mtime;
                scan.newestWorkPath = full;
            }
        }

        if (scan.truncated) break;
    }

    if (uid >= 0) {
        const rootOwned = findRootOwned(worktreePath, uid);
        scan.rootOwnedPaths = rootOwned.paths;
        scan.rootOwnedBytes = rootOwned.bytes;
    }

    return scan;
}

function git(args: string[], cwd: string): { ok: boolean; out: string; err: string } {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
    return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}

/** Path portion of a `git status --short` line, accounting for rename arrows and quoting. */
export function statusLinePath(line: string): string {
    const body = line.slice(3).trim();
    const arrow = body.indexOf(' -> ');
    const path = arrow === -1 ? body : body.slice(arrow + 4);
    return path.replace(/^"|"$/g, '');
}

/** True when the path's first or any segment is excluded scaffolding. */
export function isExcludedPath(path: string): boolean {
    return path.split('/').some(segment => EXCLUDED.has(segment));
}

/**
 * `git status --short` entries that survive the scaffolding exclusions.
 *
 * The output is read untrimmed on purpose: the XY status prefix is fixed-width and an
 * unstaged modification starts with a space, so trimming shifts every path by one
 * character and silently corrupts the exclusion match.
 */
export function dirtyPaths(worktreePath: string): string[] {
    const status = spawnSync('git', ['status', '--short'], {
        cwd: worktreePath, encoding: 'utf8', stdio: 'pipe',
    });
    if (status.status !== 0) return [];

    return (status.stdout ?? '')
        .split('\n')
        .filter(line => line.trim().length > 0)
        .map(statusLinePath)
        .filter(Boolean)
        .filter(path => !isExcludedPath(path));
}

/**
 * Commits present locally but not on the remote.
 *
 * Falls back to ancestry against origin/HEAD when the branch has no upstream, per the
 * contract: zero unpushed commits vs upstream, OR the branch is an ancestor of origin/HEAD.
 */
export function unpushedCommits(worktreePath: string): { count: number | null; detail: string } {
    const upstream = git(['rev-list', '--count', '@{upstream}..HEAD'], worktreePath);
    if (upstream.ok) {
        const count = Number(upstream.out);
        return Number.isFinite(count)
            ? { count, detail: count === 0 ? 'upstream up to date' : `${count} commit(s) ahead of upstream` }
            : { count: null, detail: 'could not parse rev-list output' };
    }

    for (const ref of ['origin/HEAD', 'origin/main', 'origin/master']) {
        const exists = git(['rev-parse', '--verify', '--quiet', ref], worktreePath);
        if (!exists.ok || !exists.out) continue;

        const ancestor = spawnSync('git', ['merge-base', '--is-ancestor', 'HEAD', ref], {
            cwd: worktreePath, encoding: 'utf8', stdio: 'pipe',
        });

        return ancestor.status === 0
            ? { count: 0, detail: `no upstream; HEAD is an ancestor of ${ref}` }
            : { count: null, detail: `no upstream and HEAD is not an ancestor of ${ref}` };
    }

    return { count: null, detail: 'no upstream and no origin ref to compare against' };
}

/**
 * Local content that removal would lose: every tracked change, and every untracked
 * or ignored entry outside `KNOWN_LOCAL_FILES`. Null when git cannot answer.
 */
export function localContent(worktreePath: string): string[] | null {
    // --no-optional-locks: a plain status rewrites the index, whose mtime is read as activity.
    const status = spawnSync('git', ['--no-optional-locks', 'status', '--porcelain', '--ignored'], {
        cwd: worktreePath, encoding: 'utf8', stdio: 'pipe', maxBuffer: 64 * 1024 * 1024,
    });
    if (status.status !== 0) return null;

    // Untrimmed on purpose: the XY prefix is fixed-width and may start with a space.
    return (status.stdout ?? '')
        .split('\n')
        .filter(Boolean)
        .filter(line => !/^(\?\?|!!)/.test(line) || !KNOWN_LOCAL_FILES.test(line.slice(3)))
        .map(line => line.slice(3));
}

/**
 * Is the work in this worktree merged: HEAD is the head of a merged pull request
 * (covers squash merges) or an ancestor of a main branch. HEAD must also be on a
 * ref, so that removing the worktree never orphans the commit.
 */
export function headMerged(worktreePath: string, mergedHeads: Map<string, number>): { merged: boolean; detail: string } {
    const head = git(['rev-parse', 'HEAD'], worktreePath);
    if (!head.ok) return { merged: false, detail: 'cannot read HEAD' };

    const pr = mergedHeads.get(head.out);
    const tip = pr !== undefined ? undefined
        : ['origin/HEAD', 'origin/main', 'origin/master', 'origin/stable']
            .find(ref => git(['merge-base', '--is-ancestor', 'HEAD', ref], worktreePath).ok);
    if (pr === undefined && !tip) return { merged: false, detail: 'HEAD is neither a merged PR head nor on a main branch' };

    if (!git(['for-each-ref', '--contains', head.out, '--count=1', '--format=x'], worktreePath).out) {
        return { merged: false, detail: 'HEAD is on no branch or tag; removal would orphan it' };
    }

    return { merged: true, detail: pr !== undefined ? `HEAD is the head of merged PR #${pr}` : `HEAD is an ancestor of ${tip}` };
}

/** git's per-worktree admin directory, read from the `.git` file of a linked worktree. */
function adminDir(worktreePath: string): string | null {
    try {
        const target = /^gitdir: (.+)$/m.exec(readFileSync(join(worktreePath, '.git'), 'utf8'))?.[1];
        return target ? resolve(worktreePath, target) : null;
    } catch {
        return null; // main worktree: .git is a directory
    }
}

function mtimeOf(path: string): number {
    try {
        return statSync(path).mtimeMs;
    } catch {
        return 0;
    }
}

export interface EvaluateOptions {
    repoRoot: string;
    worktreePath: string;
    branch: string | null;
    isMainWorktree: boolean;
    currentPath: string;
    cwds: Map<string, number[]>;
    worktreeThresholdDays: number;
    artifactThresholdDays: number;
    now?: number;
    keep?: RegExp[];
    /** Head commit → PR number of this repo's merged pull requests. */
    mergedHeads?: Map<string, number>;
    /** Real paths of every registered worktree. */
    registered?: string[];
}

/** Evaluate every safety condition. Nothing here mutates the filesystem. */
export function evaluateWorktree(opts: EvaluateOptions): ReapCandidate {
    const now = opts.now ?? Date.now();
    const path = resolve(opts.worktreePath);
    const scan = scanWorktree(path);
    const livePids = livePidsFor(path, opts.cwds);

    const isCurrent = isInside(resolve(opts.currentPath), path) || opts.isMainWorktree;
    const admin = adminDir(path);
    // A checkout or commit moves the directory or index mtime without touching a work file.
    const activeMs = Math.max(scan.newestWorkMtimeMs ?? 0, mtimeOf(path), admin ? mtimeOf(join(admin, 'index')) : 0);
    const idleDays = activeMs === 0 ? null : (now - activeMs) / 86_400_000;
    const dirty = localContent(path);
    const merged = headMerged(path, opts.mergedHeads ?? new Map());
    const real = realPath(path);
    const keptBy = opts.keep?.find(pattern => pattern.test(path) || pattern.test(real));
    const locked = admin !== null && existsSync(join(admin, 'locked'));
    const nested = (opts.registered ?? []).find(other => other !== real && isInside(other, real));

    const idlePastWorktreeThreshold = idleDays === null || idleDays >= opts.worktreeThresholdDays;
    const idlePastArtifactThreshold = idleDays === null || idleDays >= opts.artifactThresholdDays;

    const conditions: ReapCondition[] = [
        { name: 'not-kept', pass: !keptBy, detail: keptBy ? `keep list: ${keptBy.source}` : 'not on the keep list' },
        { name: 'not-locked', pass: !locked, detail: locked ? 'locked by git worktree lock' : 'not locked' },
        { name: 'no-nested-worktree', pass: !nested, detail: nested ? `holds worktree ${nested}` : 'holds no worktree' },
        {
            name: 'not-current-worktree',
            pass: !isCurrent,
            detail: opts.isMainWorktree
                ? 'main worktree — never reapable'
                : isCurrent ? 'this is the current worktree' : 'not the current worktree',
        },
        {
            name: 'no-live-process',
            pass: livePids.length === 0,
            detail: livePids.length === 0 ? 'no process cwd inside' : `pids ${livePids.join(',')} have cwd inside`,
        },
        {
            name: 'no-recent-work',
            pass: idlePastWorktreeThreshold,
            detail: idleDays === null
                ? 'no work files after exclusions'
                : `last activity ${idleDays.toFixed(1)}d ago`,
        },
        {
            name: 'git-clean',
            pass: dirty?.length === 0,
            detail: dirty === null
                ? 'git status failed'
                : dirty.length === 0
                    ? 'no changed or unknown files'
                    : `${dirty.length} dirty path(s): ${dirty.slice(0, 3).join(', ')}`,
        },
        {
            name: 'head-merged',
            pass: merged.merged,
            detail: merged.detail,
        },
        {
            name: 'scan-complete',
            pass: !scan.truncated,
            detail: scan.truncated
                ? `scan bounded at ${MAX_SCAN_ENTRIES} entries — treated as unsafe`
                : `${scan.entriesScanned} entries scanned`,
        },
    ];

    const failed = conditions.filter(condition => !condition.pass).map(condition => condition.name);

    // Artifacts are regenerable, so their reclaim needs only that nothing is using the
    // worktree right now and that it is idle past the artifact threshold. The whole-worktree
    // conditions do not gate it: the safe win must not wait on the risky one.
    const artifactsReclaimable =
        !isCurrent
        && !keptBy
        && !locked
        && livePids.length === 0
        && !scan.truncated
        && idlePastArtifactThreshold
        && scan.artifacts.length > 0;

    return {
        component: 'xt.worktree_reap.candidate',
        repo: opts.repoRoot,
        path,
        branch: opts.branch,
        isMainWorktree: opts.isMainWorktree,
        conditions,
        failed,
        reapable: failed.length === 0,
        artifactsReclaimable,
        idleDays,
        totalBytes: scan.sourceBytes + scan.artifactBytes,
        artifactBytes: scan.artifactBytes,
        artifacts: scan.artifacts,
        blockedBytes: scan.rootOwnedBytes,
        rootOwnedPaths: scan.rootOwnedPaths,
        scanTruncated: scan.truncated,
        livePids,
    };
}

export function summarize(candidates: ReapCandidate[]): ReapPlan['summary'] {
    const reapable = candidates.filter(candidate => candidate.reapable);
    const artifactsOnly = candidates.filter(candidate => !candidate.reapable && candidate.artifactsReclaimable);

    return {
        checked: candidates.length,
        reapable: reapable.length,
        artifacts_only: artifactsOnly.length,
        held: candidates.filter(candidate => !candidate.reapable && !candidate.artifactsReclaimable).length,
        // Root-owned bytes are subtracted, never absorbed: a reclaim total that counts
        // bytes unprivileged removal cannot free is the exact failure this reaper must
        // not reproduce. They are carried separately in blocked_bytes and escalated.
        reclaimable_bytes: Math.max(
            0,
            reapable.reduce((sum, candidate) => sum + candidate.totalBytes - candidate.blockedBytes, 0)
            + artifactsOnly.reduce((sum, candidate) => sum + candidate.artifactBytes - candidate.blockedBytes, 0),
        ),
        artifact_bytes: candidates.reduce((sum, candidate) => sum + candidate.artifactBytes, 0),
        blocked_bytes: candidates.reduce((sum, candidate) => sum + candidate.blockedBytes, 0),
        root_owned_trees: candidates.filter(candidate => candidate.rootOwnedPaths.length > 0).length,
        scan_truncated: candidates.filter(candidate => candidate.scanTruncated).length,
    };
}

export function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes}B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let value = bytes / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit += 1;
    }
    return `${value.toFixed(1)}${units[unit]}`;
}
