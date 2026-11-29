/**
 * Worktree release — the in-session counterpart of `xt worktree reap`.
 *
 * `reap` reclaims trees nobody is using, judged by idle age. Release answers a
 * different question, asked by an operator whose cursor is over one pane: "this
 * agent says it is done — may this tree go now?" It therefore runs a stricter
 * predicate: no age exemption, and untracked and ignored work both count. It never
 * forces, never deletes a branch, and it removes the tree only after the pane has
 * been moved out of it.
 *
 * This module evaluates and describes. The tmux conversation and the removal live in
 * commands/worktree.ts so the predicate stays testable without a mutation path.
 */

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { readProcessCwds } from './worktree-reap.js';
import { canonicalPath, worktreeInUse } from './worktree-liveness.js';

/**
 * Every decision, refusal and failure lands here — a keystroke leaves a trace.
 *
 * The log lives with the rest of xt's runtime state, not in the temp directory: a
 * temp-dir log is swept by the host and its mere creation is a test-suite leak
 * (CORE-2612). The path is resolved per call so a test that moves HOME sees it.
 */
export function releaseLogPath(): string {
    const state = process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state');
    return join(state, 'xt', 'worktree-release.log');
}

/** Bounded nudge: a pane message has room for a handful of names, not a manifest. */
export const MAX_NAMED_PATHS = 20;

/**
 * Blocker kinds an agent can clear itself. The nudge is typed only for these; every
 * other blocker is a refusal the operator reads. One list, so the pane path and the
 * predicate cannot drift apart.
 */
export const NUDGEABLE_KINDS: ReadonlySet<string> = new Set([
    'dirty', 'ignored-work', 'skip-worktree', 'unpushed', 'detached-head', 'held-by-process',
]);

/**
 * Foreground commands an agent pane may run. A shell is not an agent: typing into it
 * would execute the nudge text as a command.
 */
export const AGENT_PANE_COMMANDS: readonly string[] = ['node', 'claude', 'codex', 'pi'];

/**
 * Regenerable segments. An ignored path inside one of these holds no work; it is the
 * same set `worktree reap` reclaims, plus the caches adjacent to it.
 */
const REGENERABLE_SEGMENTS = new Set([
    'node_modules', 'dist', '__pycache__', '.pytest_cache', '.venv', 'venv', '.gitnexus', '.next', '.turbo',
]);

/**
 * Known xtrm runtime state, rewritten by tooling on every session. Mirrors the
 * `WORK_EXCLUDED_NAMES` rationale in worktree-reap.ts.
 */
const RUNTIME_STATE_FILES = new Set([
    '.xtrm/session-meta.json', '.xtrm/debug.db', '.xtrm/.last-reap-sweep',
    '.xtrm/skills/state.json', '.substrate-issue',
]);
const RUNTIME_STATE_PREFIXES = [
    '.xtrm/state/', '.xtrm/cache/',
    // Written by the specialists runtime in every worktree it touches: lease and job
    // records, the diagnostics log, pending message bodies, activation receipts already
    // recorded in Substrate, and the trace database. They never hold hand-made work, and
    // without them no such worktree could be released. This is the complete set of
    // `.specialists` runtime roots and generated files that .gitignore documents
    // (CORE-2670), plus the local-only roots in .git/info/exclude; a root missing here
    // makes its worktree unreleasable, so keep it in step with that block.
    '.specialists/leases/', '.specialists/logs/', '.specialists/settlements/',
    '.specialists/interactions/', '.specialists/jobs/', '.specialists/ready/',
    '.specialists/db/',
];
const RUNTIME_STATE_NAMES = new Set(['.specialists/trace.jsonl', '.specialists/executor-result.md']);

/** Scaffolding whose churn is tooling output, not work. */
const SCAFFOLD_PREFIXES = ['.beads/', '.xtrm/', '.claude/', '.pi/'];
const SCAFFOLD_FILES = new Set(['AGENTS.md', 'CLAUDE.md']);

/** Launcher-created links inside `.specialists/` — examined, never created or followed here. */
const SPECIALISTS_LINKS = ['default', 'user'] as const;

const PANE_RE = /^%\d+$/;
const CLIENT_RE = /^[A-Za-z0-9/_.-]+$/;

/** tmux expands format values into a shell; a bad value is refused before it is used. */
export function validatePaneId(value: string): string | null {
    return PANE_RE.test(value) ? null : `pane id must match %<number>, got '${value}'`;
}

export function validateClientName(value: string): string | null {
    return CLIENT_RE.test(value) ? null : `client name must match [A-Za-z0-9/_.-]+, got '${value}'`;
}

/**
 * The actor that confirmed a release outside tmux (XTRM-1078) is validated like a tmux
 * client name, plus `:` so a UI can name itself (`app:threads`). The value is written to
 * the release ledger as one field and shown in a status line, so a value that could break
 * either is refused before it is used.
 */
export const ACTOR_RE = /^[A-Za-z0-9:_.\/-]+$/;

export function validateActorName(value: string): string | null {
    return ACTOR_RE.test(value) ? null : `actor name must match [A-Za-z0-9:_.-/]+, got '${value}'`;
}

function appendLog(line: string): void {
    try {
        const target = releaseLogPath();
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        appendFileSync(target, `${new Date().toISOString()} ${line}\n`, 'utf8');
    } catch {
        // A log that cannot be written must not change a decision.
    }
}



function git(args: string[], cwd: string, timeoutMs = 30_000): { ok: boolean; out: string; err: string } {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe', timeout: timeoutMs });
    return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}

/** One entry of `git status --porcelain=v1 -z`. */
export interface StatusEntry {
    status: string;
    path: string;
    /** Rename/copy source, when the entry carries two paths. */
    from?: string;
}

/**
 * Parse `git status --porcelain=v1 -z`.
 *
 * A rename occupies two NUL-separated fields: the entry line carries one path and the
 * next field carries the other. Both are returned and both are classified — which one
 * is old and which is new does not change whether the tree holds work.
 */
export function parseStatusZ(stdout: string): StatusEntry[] {
    const fields = stdout.split('\0');
    const entries: StatusEntry[] = [];

    for (let i = 0; i < fields.length; i += 1) {
        const field = fields[i];
        if (!field || field.length < 4) continue;

        const status = field.slice(0, 2);
        const path = field.slice(3);
        if (/[RC]/.test(status) && i + 1 < fields.length) {
            const next = fields[i + 1];
            if (next) {
                entries.push({ status, path, from: next });
                i += 1;
                continue;
            }
        }
        entries.push({ status, path });
    }

    return entries;
}

export interface ClassifyContext {
    worktree: string;
    repoRoot: string;
    /** `.specialists/<name>` entries verified as the launcher's own links. */
    exemptLinks: ReadonlySet<string>;
}

/**
 * The launcher's `.specialists/{default,user}` links, and only those.
 *
 * A symlink is exempt only when `lstat` says it is a symlink and its target is exactly
 * the relative path the launcher writes. A real directory named `user` (found in one
 * live worktree) is somebody's data and blocks.
 */
export function launcherLinks(worktree: string, repoRoot: string): Set<string> {
    const links = new Set<string>();

    for (const name of SPECIALISTS_LINKS) {
        const target = join(worktree, '.specialists', name);
        const source = join(repoRoot, '.specialists', name);
        const expected = relative(dirname(target), source);

        try {
            if (!lstatSync(target).isSymbolicLink()) continue;
            if (readlinkSync(target) === expected) links.add(name);
        } catch {
            // Absent: nothing to exempt.
        }
    }

    return links;
}

/** True when the path is scaffolding the predicate deliberately ignores. */
export function isScaffoldPath(path: string, ctx: ClassifyContext): boolean {
    if (SCAFFOLD_FILES.has(path)) return true;
    if (SCAFFOLD_PREFIXES.some(prefix => path.startsWith(prefix))) return true;

    if (path === '.specialists' || path.startsWith('.specialists/')) {
        const sub = path.slice('.specialists/'.length).split('/')[0] ?? '';
        return ctx.exemptLinks.has(sub);
    }

    return false;
}

/** Classify a tracked/untracked path: scaffolding is exempt, everything else is work. */
export function classifyPath(path: string, ctx: ClassifyContext): 'exempt' | 'work' {
    return isScaffoldPath(path, ctx) ? 'exempt' : 'work';
}

/**
 * Classify an ignored path. Regenerable artifacts and known runtime state are exempt;
 * anything else (`*.db`, `.env`, a data directory) is work that only a human may delete.
 */
export function classifyIgnored(path: string, ctx: ClassifyContext): 'exempt' | 'artifact' | 'work' {
    if (path.split('/').some(segment => REGENERABLE_SEGMENTS.has(segment))) return 'artifact';
    if (RUNTIME_STATE_FILES.has(path)) return 'exempt';
    if (RUNTIME_STATE_NAMES.has(path)) return 'exempt';
    if (RUNTIME_STATE_PREFIXES.some(prefix => path.startsWith(prefix))) return 'exempt';
    if (isScaffoldPath(path, ctx)) return 'exempt';
    return 'work';
}

/**
 * xt's own untracked runtime state.
 *
 * These files are written by xt inside a worktree and are not hand-made work. In a repo
 * that does not ignore them, `git worktree remove` still refuses on them, so release has to
 * dispose of them itself (CORE-2841). One predicate, shared by the classifier and removal.
 */
export function isXtRuntimeState(path: string): boolean {
    if (RUNTIME_STATE_FILES.has(path)) return true;
    if (RUNTIME_STATE_NAMES.has(path)) return true;
    return RUNTIME_STATE_PREFIXES.some(prefix => path.startsWith(prefix));
}

/** A `.specialists/<name>` path that is one of the launcher's own verified links. */
function isLauncherLinkPath(path: string, ctx: ClassifyContext): boolean {
    const match = /^\.specialists\/([^/]+)$/.exec(path);
    return match !== null && ctx.exemptLinks.has(match[1] ?? '');
}

export type ReleaseBlockerKind =
    | 'not-managed'
    | 'not-registered'
    | 'main-checkout'
    | 'detached-head'
    | 'locked'
    | 'submodule'
    | 'dirty'
    | 'ignored-work'
    | 'untracked'
    | 'skip-worktree'
    | 'unpushed'
    | 'expected-head'
    | 'held-by-process'
    | 'unreadable';


export interface ReleaseBlocker {
    kind: ReleaseBlockerKind;
    detail: string;
    /** Paths a nudge must name. Empty for blockers that are not about files. */
    paths: string[];
}

export interface ReleaseFacts {
    worktree: string;
    repoRoot: string;
    branch: string | null;
    head: string | null;
    dirty: string[];
    ignoredWork: string[];
    /** Untracked paths git would refuse the removal on, minus xt's own state. */
    untrackedWork: string[];
    /** xt's own untracked runtime state; release stashes it before removal. */
    xtState: string[];
    skipWorktree: string[];
    exemptLinks: string[];
    livePids: number[];
    pushed: string;
}

export interface ReleaseCheck {
    worktree: string;
    repoRoot: string;
    ok: boolean;
    blockers: ReleaseBlocker[];
    facts: ReleaseFacts;
}

/** Process parent map from /proc, for telling an agent's own tree apart from other users. */
export function readPpidMap(procRoot = '/proc'): Map<number, number> {
    const ppids = new Map<number, number>();
    const entries = readdirSync(procRoot);
    for (const entry of entries) {
        if (!/^\d+$/.test(entry)) continue;
        try {
            const stat = readFileSync(join(procRoot, entry, 'stat'), 'utf8');
            const close = stat.lastIndexOf(')');
            if (close === -1) continue;
            const rest = stat.slice(close + 2).split(' ');
            const ppid = Number(rest[1]);
            if (Number.isFinite(ppid)) ppids.set(Number(entry), ppid);
        } catch {
            // Exited between readdir and read.
        }
    }
    return ppids;
}

/** `rootPid` and all of its descendants. */
export function processTree(rootPid: number, ppids: Map<number, number>): Set<number> {
    const tree = new Set<number>([rootPid]);
    let grew = true;
    while (grew) {
        grew = false;
        for (const [pid, ppid] of ppids) {
            if (tree.has(pid) || !tree.has(ppid)) continue;
            tree.add(pid);
            grew = true;
        }
    }
    return tree;
}

/** This process and its ancestors — the release command always stands inside the tree. */
export function selfAncestry(ppids: Map<number, number>, pid = process.pid): Set<number> {
    const chain = new Set<number>();
    let current: number | undefined = pid;
    while (current && current > 0 && !chain.has(current)) {
        chain.add(current);
        current = ppids.get(current);
    }
    return chain;
}

/** A process's start time, `/proc/<pid>/stat` field 22: tells a live pid from a reused one. */
function startTimeOf(pid: number, procRoot: string): number | undefined {
    try {
        const stat = readFileSync(join(procRoot, String(pid), 'stat'), 'utf8');
        const close = stat.lastIndexOf(')');
        if (close === -1) return undefined;
        const rest = stat.slice(close + 2).trim().split(/\s+/);
        const start = Number(rest[19]);
        return Number.isFinite(start) ? start : undefined;
    } catch {
        return undefined;
    }
}

function readStartTimes(procRoot: string): Map<number, number> {
    const starts = new Map<number, number>();
    for (const entry of readdirSync(procRoot)) {
        if (!/^\d+$/.test(entry)) continue;
        const start = startTimeOf(Number(entry), procRoot);
        if (start !== undefined) starts.set(Number(entry), start);
    }
    return starts;
}

/**
 * The pane's agent process and every descendant of it, taken BEFORE the respawn.
 *
 * A descendant that starts its own session (`setsid`, which MCP launchers do) stops being
 * reachable from the pane once the pty is hung up, and its parent may exit first, so it can
 * only be found while the pane is still its ancestor. Pids are paired with their start time
 * so a recycled pid is never signalled (CORE-2841).
 */
export function snapshotAgentTree(rootPid: number, procRoot = '/proc'): Map<number, number> {
    if (!Number.isFinite(rootPid) || rootPid <= 0) return new Map();
    const ppids = readPpidMap(procRoot);
    const tree = processTree(rootPid, ppids);
    const starts = readStartTimes(procRoot);
    // Only the releasing process itself is dropped, as a belt: CORE-2842's ruling is that a
    // release started from inside the pane refuses before the respawn (`callerIsInsidePane`),
    // so this process is never a legitimate member of the tree it stops. Its ancestors may be
    // (the shell that launched it), and refusing to stop them is not the release's job.
    const snapshot = new Map<number, number>();
    for (const pid of tree) {
        if (pid === process.pid) continue;
        const start = starts.get(pid);
        if (start !== undefined) snapshot.set(pid, start);
    }
    return snapshot;
}

/**
 * True when this process runs inside the pane's own process tree, and so cannot be the thing
 * that stops it (CORE-2842). The release then refuses before the respawn instead of respawning
 * and declining to stop an agent it just orphaned.
 */
export function callerIsInsidePane(panePid: number, ppids: Map<number, number>, pid = process.pid): boolean {
    if (!Number.isFinite(panePid) || panePid <= 1) return false;
    return selfAncestry(ppids, pid).has(panePid);
}

/**
 * True when this process, or an ancestor of it, has a working directory inside the worktree —
 * the by-path shape of the in-pane case (CORE-2842). checkRelease exempts the caller's ancestry
 * from the liveness check, so a release by path must refuse this itself or an agent could remove
 * the tree out from under its own cwd.
 */
export function callerInsideWorktree(
    worktree: string,
    procRoot = '/proc',
    cwd = process.cwd(),
    pid = process.pid,
): boolean {
    const target = canonicalPath(worktree);
    const inside = (candidate: string): boolean => {
        const rel = relative(target, canonicalPath(candidate));
        return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
    };
    if (inside(cwd)) return true;
    try {
        const cwds = readProcessCwds(procRoot, { strict: true });
        const own = selfAncestry(readPpidMap(procRoot), pid);
        for (const [candidate, pids] of cwds) {
            if (pids.some(holderPid => own.has(holderPid)) && inside(candidate)) return true;
        }
    } catch {
        // An unreadable process table does not excuse the guard; the cwd above still counts.
    }
    return false;
}

export interface StopAgentTreeOptions {
    procRoot?: string;
    /** How long the tree gets to leave after TERM before the survivors are killed. */
    termWaitMs?: number;
    killWaitMs?: number;
    /** Test seams: production waits and signals the real processes. */
    sleep?(ms: number): void;
    signal?(pid: number, signal: NodeJS.Signals): void;
}

export interface AgentTreeStop {
    terminated: number[];
    killed: number[];
    survived: number[];
}

/**
 * Stop exactly the recorded agent tree: TERM, a bounded wait, then KILL the survivors.
 *
 * Only pids from the snapshot are signalled and only while their start time still matches,
 * so a process outside the agent's tree is never touched. Survivors are reported rather
 * than retried: the caller re-runs the liveness guard, which refuses on anything left.
 */
export function stopAgentTree(snapshot: Map<number, number>, opts: StopAgentTreeOptions = {}): AgentTreeStop {
    const procRoot = opts.procRoot ?? '/proc';
    const sleep = opts.sleep ?? ((ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); });
    const signal = opts.signal ?? ((pid: number, sig: NodeJS.Signals) => {
        try {
            process.kill(pid, sig);
        } catch {
            // Already gone, or not ours: the next liveness read decides.
        }
    });
    const live = (): number[] => [...snapshot]
        // pid 0 is the kernel's scheduler and pid 1 is init: neither is ever an agent.
        .filter(([pid, start]) => pid > 1 && startTimeOf(pid, procRoot) === start)
        .map(([pid]) => pid);
    const waitUntil = (gone: Set<number>, budget: number): void => {
        const deadline = Date.now() + budget;
        while (live().some(pid => !gone.has(pid)) && Date.now() < deadline) sleep(Math.min(200, Math.max(1, deadline - Date.now())));
    };

    const initially = live();
    if (initially.length === 0) return { terminated: [], killed: [], survived: [] };

    // The respawned shell is not in the snapshot: only the agent's own tree is signalled.
    for (const pid of initially) signal(pid, 'SIGTERM');
    waitUntil(new Set(), opts.termWaitMs ?? 10_000);
    const afterTerm = live();
    const terminated = initially.filter(pid => !afterTerm.includes(pid));

    for (const pid of afterTerm) signal(pid, 'SIGKILL');
    waitUntil(new Set(), opts.killWaitMs ?? 5_000);
    const survived = live();
    const killed = afterTerm.filter(pid => !survived.includes(pid));

    return { terminated, killed, survived };
}

/**
 * Move xt's own untracked runtime state out of a tree before removal, and put it back when
 * the removal still refuses: a tree that stays must keep its agent's session state.
 */
export interface XtStateStash {
    dir: string;
    moved: Array<{ path: string; stashPath: string }>;
}

export function stashXtState(worktree: string, repoRoot: string, paths: string[]): XtStateStash {
    // Never keyed by the tree alone: two releases of the same tree would share one directory,
    // and whichever finished last would delete the other's state (CORE-2842).
    const unique = `${process.pid}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
    const dir = join(repoRoot, '.xtrm', 'state', 'release-stash', `${basename(worktree)}-${unique}`);
    const stash: XtStateStash = { dir, moved: [] };
    if (paths.length === 0) return stash;
    mkdirSync(dir, { recursive: true });
    for (const path of paths) {
        const from = join(worktree, path);
        const to = join(dir, path.split(/[\\/]/).join('__'));
        try {
            if (!existsSync(from)) continue;
            renameSync(from, to);
            stash.moved.push({ path, stashPath: to });
        } catch {
            // Left in place: the removal reports it instead of guessing.
        }
    }
    return stash;
}

/** Undo `stashXtState`. Returns how many files were put back. */
export function restoreXtState(worktree: string, stash: XtStateStash): number {
    let restored = 0;
    for (const { path, stashPath } of stash.moved) {
        try {
            renameSync(stashPath, join(worktree, path));
            restored += 1;
        } catch {
            // A file that cannot be restored is reported by the caller; the tree is intact.
        }
    }
    dropXtStateStash(stash);
    return restored;
}

/** Drop a stash whose tree was removed: the state belonged to that tree. */
export function dropXtStateStash(stash: XtStateStash): void {
    try {
        rmSync(stash.dir, { recursive: true, force: true });
    } catch {
        // Best effort: a leftover stash directory never blocks a later release.
    }
}

/**
 * One release at a time per tree.
 *
 * The stash is the tree's own state moved aside, so two concurrent releases must not run
 * against one tree: the second would see the first's stash and put back the wrong files
 * (CORE-2842). The lock is a file created with O_EXCL under the main checkout's state.
 */
export interface ReleaseLock {
    lockPath: string;
}

const RELEASE_LOCK_STALE_MS = 10 * 60_000;

export function acquireReleaseLock(repoRoot: string, worktree: string): { ok: true; lock: ReleaseLock } | { ok: false; detail: string } {
    const dir = join(repoRoot, '.xtrm', 'state', 'release-locks');
    const lockPath = join(dir, `${basename(worktree)}.lock`);
    const inProgress = `another release is in progress for ${worktree} (lock ${lockPath})`;
    try {
        mkdirSync(dir, { recursive: true });
        for (let attempt = 0; attempt < 2; attempt += 1) {
            let fd: number | undefined;
            try {
                fd = openSync(lockPath, 'wx');
            } catch (error) {
                if ((error as { code?: string }).code !== 'EEXIST') throw error;
            }
            if (fd !== undefined) return { ok: true, lock: { lockPath } };
            // A lock left behind by a killed release must not block the tree forever; one that
            // is younger than the staleness bound is a live release.
            const age = lockAge(lockPath);
            if (age === undefined || age > RELEASE_LOCK_STALE_MS) {
                try {
                    rmSync(lockPath, { force: true });
                } catch {
                    // Racing another release: the next attempt sees its lock.
                }
                continue;
            }
            return { ok: false, detail: inProgress };
        }
        return { ok: false, detail: inProgress };
    } catch (error) {
        return { ok: false, detail: `cannot take the release lock ${lockPath} (${error instanceof Error ? error.message : String(error)})` };
    }
}

function lockAge(lockPath: string): number | undefined {
    try {
        return Date.now() - statSync(lockPath).mtimeMs;
    } catch {
        return undefined;
    }
}

export function dropReleaseLock(lock: ReleaseLock): void {
    try {
        rmSync(lock.lockPath, { force: true });
    } catch {
        // Best effort: a stale lock is reclaimed by the next release.
    }
}

/**
 * Whether a caller may treat a release as done.
 *
 * Only `released` and a dry-run `checked` are success. `stopped-not-removed` means the agent
 * was stopped and its tree kept, so a UI reading the exit status must not see success
 * (CORE-2842).
 */
export function releaseExitCode(action: string): number {
    return action === 'released' || action === 'checked' ? 0 : 1;
}

interface WorktreeListEntry {
    path: string;
    branch: string | null;
    locked: boolean;
}

function parseWorktreeList(stdout: string): WorktreeListEntry[] {
    const entries: WorktreeListEntry[] = [];
    let current: WorktreeListEntry | null = null;

    for (const line of stdout.split('\n')) {
        if (line.startsWith('worktree ')) {
            if (current) entries.push(current);
            current = { path: line.slice('worktree '.length).trim(), branch: null, locked: false };
            continue;
        }
        if (!current) continue;
        if (line.startsWith('branch ')) current.branch = line.slice('branch '.length).trim();
        else if (line.trim() === 'locked' || line.startsWith('locked ')) current.locked = true;
    }
    if (current) entries.push(current);
    return entries;
}

/**
 * Is the branch already on the remote?
 *
 * Three ways, in order of cost: an upstream that is up to date; HEAD reachable from
 * origin/HEAD; or a merged pull request whose head is exactly this commit. The third
 * exists because this repository squash-merges and deletes the remote branch, so the
 * first two both fail on work that is safely merged.
 */
function pushedStateWith(
    worktree: string,
    branch: string | null,
    head: string,
    lookup: PullRequestLookup,
): { pass: boolean; detail: string } {
    const upstream = git(['rev-list', '--count', '@{upstream}..HEAD'], worktree);
    if (upstream.ok) {
        const count = Number(upstream.out);
        if (Number.isFinite(count)) {
            return count === 0
                ? { pass: true, detail: 'upstream is up to date' }
                : { pass: false, detail: `${count} commit(s) ahead of upstream` };
        }
    }

    for (const ref of ['origin/HEAD', 'origin/main', 'origin/master']) {
        const exists = git(['rev-parse', '--verify', '--quiet', ref], worktree);
        if (!exists.ok || !exists.out) continue;
        const ancestor = spawnSync('git', ['merge-base', '--is-ancestor', 'HEAD', ref], {
            cwd: worktree, encoding: 'utf8', stdio: 'pipe',
        });
        if (ancestor.status === 0) return { pass: true, detail: `HEAD is an ancestor of ${ref}` };
    }

    if (!branch) return { pass: false, detail: 'no upstream, no origin ref, and no branch to look a pull request up by' };

    return lookup(worktree, branch, head);
}

type PullRequestLookup = (worktree: string, branch: string, head: string) => { pass: boolean; detail: string };

/** The network lookup, isolated so a test can answer it without `gh`. */
function lookupPullRequest(worktree: string, branch: string, head: string): { pass: boolean; detail: string } {
    const gh = spawnSync('gh', ['pr', 'list', '--head', branch, '--state', 'all', '--json', 'state,headRefOid,number', '--limit', '5'], {
        cwd: worktree, encoding: 'utf8', stdio: 'pipe', timeout: 20_000,
    });
    if (gh.status !== 0) {
        // Unknown is a block: a network failure must never read as "already pushed".
        return { pass: false, detail: `no upstream and gh could not confirm a pull request: ${(gh.stderr ?? '').trim().split('\n')[0] || 'unknown error'}` };
    }

    let prs: { state?: string; headRefOid?: string; number?: number }[] = [];
    try {
        prs = JSON.parse(gh.stdout || '[]') as typeof prs;
    } catch {
        return { pass: false, detail: 'no upstream and gh returned unparseable output' };
    }

    const merged = prs.find(pr => pr.state === 'MERGED' && pr.headRefOid === head);
    if (merged) return { pass: true, detail: `merged as PR #${merged.number} with this head` };

    const anyHead = prs.find(pr => pr.headRefOid === head);
    if (anyHead) return { pass: false, detail: `pull request for this head is ${anyHead.state ?? 'unknown'}, not MERGED` };
    return { pass: false, detail: 'no upstream, not an ancestor of origin, and no pull request carries this head' };
}

export interface ReleaseCheckOptions {
    worktree: string;
    repoRoot: string;
    /** Pin the commit the caller validated; a different HEAD refuses. */
    expectHead?: string | null;
    procRoot?: string;
    /** The pane's own process tree: it is about to be respawned out of the tree. */
    allowedPids?: Iterable<number>;
    /** Test seam for the pull-request lookup; production uses `gh pr list`. */
    prLookup?: PullRequestLookup;
}

/** Evaluate every release condition. Nothing here mutates the filesystem. */
export function checkRelease(opts: ReleaseCheckOptions): ReleaseCheck {
    const worktree = resolve(opts.worktree);
    const repoRoot = resolve(opts.repoRoot);
    const blockers: ReleaseBlocker[] = [];
    const facts: ReleaseFacts = {
        worktree, repoRoot, branch: null, head: null,
        dirty: [], ignoredWork: [], untrackedWork: [], xtState: [], skipWorktree: [], exemptLinks: [], livePids: [],
        pushed: 'not checked',
    };

    const managedRoot = join(repoRoot, '.xtrm', 'worktrees');
    if (!(worktree === managedRoot || worktree.startsWith(`${managedRoot}${sep}`))) {
        blockers.push({ kind: 'not-managed', detail: `not under ${managedRoot}`, paths: [worktree] });
        return { worktree, repoRoot, ok: false, blockers, facts };
    }

    const list = git(['worktree', 'list', '--porcelain'], repoRoot);
    if (!list.ok) {
        blockers.push({ kind: 'unreadable', detail: `git worktree list failed: ${list.err || 'unknown error'}`, paths: [] });
        return { worktree, repoRoot, ok: false, blockers, facts };
    }

    const entries = parseWorktreeList(list.out);
    const entry = entries.find(item => resolve(item.path) === worktree);
    if (!entry) {
        blockers.push({ kind: 'not-registered', detail: 'git no longer manages this directory — there is no worktree to release', paths: [] });
        return { worktree, repoRoot, ok: false, blockers, facts };
    }
    if (entries[0] && resolve(entries[0].path) === worktree) {
        blockers.push({ kind: 'main-checkout', detail: 'this is the main checkout', paths: [] });
        return { worktree, repoRoot, ok: false, blockers, facts };
    }
    if (entry.locked) blockers.push({ kind: 'locked', detail: 'git worktree is locked', paths: [] });

    const branchRef = git(['symbolic-ref', '--quiet', '--short', 'HEAD'], worktree);
    if (!branchRef.ok || !branchRef.out) {
        blockers.push({ kind: 'detached-head', detail: 'HEAD is detached', paths: [] });
    } else {
        facts.branch = branchRef.out;
    }

    const head = git(['rev-parse', 'HEAD'], worktree);
    facts.head = head.ok ? head.out : null;
    if (!head.ok) blockers.push({ kind: 'unreadable', detail: 'cannot read HEAD', paths: [] });

    if (opts.expectHead && facts.head && opts.expectHead !== facts.head) {
        blockers.push({
            kind: 'expected-head',
            detail: `HEAD moved since the check: expected ${opts.expectHead.slice(0, 12)}, found ${facts.head.slice(0, 12)}`,
            paths: [],
        });
    }

    if (existsSync(join(worktree, '.gitmodules'))) {
        blockers.push({ kind: 'submodule', detail: 'a submodule can hold work invisible to git status', paths: [] });
    }

    const exempt = launcherLinks(worktree, repoRoot);
    facts.exemptLinks = [...exempt];
    const ctx: ClassifyContext = { worktree, repoRoot, exemptLinks: exempt };

    const status = spawnSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
        cwd: worktree, encoding: 'utf8', stdio: 'pipe', timeout: 60_000, maxBuffer: 32 * 1024 * 1024,
    });
    if (status.status !== 0) {
        // Fail closed: an unreadable status is not a clean tree.
        blockers.push({ kind: 'unreadable', detail: `git status failed: ${(status.stderr ?? '').trim() || 'unknown error'}`, paths: [] });
    } else {
        for (const item of parseStatusZ(status.stdout ?? '')) {
            const paths = item.from ? [item.path, item.from] : [item.path];
            for (const path of paths) {
                if (classifyPath(path, ctx) === 'work') facts.dirty.push(path);
            }
        }
    }

    // Ignored paths come from their own listing: `git status --ignored` collapses a wholly
    // ignored directory to one entry (`.specialists/`), which cannot be classified, and it
    // names no file the operator could recognise.
    const ignored = spawnSync('git', ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'], {
        cwd: worktree, encoding: 'utf8', stdio: 'pipe', timeout: 60_000, maxBuffer: 32 * 1024 * 1024,
    });
    if (ignored.status !== 0) {
        blockers.push({ kind: 'unreadable', detail: `git ls-files --ignored failed: ${(ignored.stderr ?? '').trim() || 'unknown error'}`, paths: [] });
    } else {
        for (const path of (ignored.stdout ?? '').split('\0')) {
            if (path.length > 0 && classifyIgnored(path, ctx) === 'work') facts.ignoredWork.push(path);
        }
    }
    facts.dirty = [...new Set(facts.dirty)];
    facts.ignoredWork = [...new Set(facts.ignoredWork)];

    // `git worktree remove` refuses a tree with any untracked path no ignore rule covers —
    // including one the predicate exempts as scaffolding: xt's own `.xtrm/session-meta.json`
    // in a repo that does not ignore `.xtrm/` passed the predicate and then made the removal
    // refuse after the pane had already been respawned (CORE-2841). This listing is exactly
    // git's refusal surface: xt's own runtime state and the launcher's links are xt's to
    // dispose of, and everything else is untracked work that must block BEFORE the respawn.
    const untracked = spawnSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], {
        cwd: worktree, encoding: 'utf8', stdio: 'pipe', timeout: 60_000, maxBuffer: 32 * 1024 * 1024,
    });
    if (untracked.status !== 0) {
        blockers.push({ kind: 'unreadable', detail: `git ls-files --others failed: ${(untracked.stderr ?? '').trim() || 'unknown error'}`, paths: [] });
    } else {
        for (const path of (untracked.stdout ?? '').split('\0')) {
            if (path.length === 0) continue;
            if (isXtRuntimeState(path) || isLauncherLinkPath(path, ctx)) facts.xtState.push(path);
            else facts.untrackedWork.push(path);
        }
    }
    facts.xtState = [...new Set(facts.xtState)];
    facts.untrackedWork = [...new Set(facts.untrackedWork)];

    if (facts.dirty.length > 0) {
        blockers.push({
            kind: 'dirty',
            detail: `${facts.dirty.length} changed path(s) hold work`,
            paths: facts.dirty.slice(0, MAX_NAMED_PATHS),
        });
    }
    if (facts.ignoredWork.length > 0) {
        blockers.push({
            kind: 'ignored-work',
            detail: `${facts.ignoredWork.length} ignored path(s) hold data, not regenerable artifacts`,
            paths: facts.ignoredWork.slice(0, MAX_NAMED_PATHS),
        });
    }
    if (facts.untrackedWork.length > 0) {
        blockers.push({
            kind: 'untracked',
            detail: `${facts.untrackedWork.length} untracked path(s) have no ignore rule — git worktree remove would refuse`,
            paths: facts.untrackedWork.slice(0, MAX_NAMED_PATHS),
        });
    }

    const tracked = git(['ls-files', '-v'], worktree, 60_000);
    if (!tracked.ok) {
        blockers.push({ kind: 'unreadable', detail: `git ls-files failed: ${tracked.err || 'unknown error'}`, paths: [] });
    } else {
        for (const line of tracked.out.split('\n')) {
            if (line.length < 3) continue;
            const flag = line[0] ?? '';
            const path = line.slice(2);
            const skip = flag === 'S';
            const assume = flag >= 'a' && flag <= 'z';
            if (!skip && !assume) continue;
            // The launcher sets skip-worktree on its own links so checkpoints do not
            // capture phantom deletions; that is expected, not hidden work. Exempt only
            // a path under a link this checkout actually has as a launcher symlink — the
            // same test `isScaffoldPath` uses. A tracked file a user hid with
            // skip-worktree under a real `.specialists/user` directory must still block.
            if (isScaffoldPath(path, ctx)) continue;
            facts.skipWorktree.push(path);
        }
    }
    if (facts.skipWorktree.length > 0) {
        blockers.push({
            kind: 'skip-worktree',
            detail: `${facts.skipWorktree.length} path(s) are hidden from git status by skip-worktree/assume-unchanged`,
            paths: facts.skipWorktree.slice(0, MAX_NAMED_PATHS),
        });
    }

    if (facts.head) {
        const pushed = pushedStateWith(worktree, facts.branch, facts.head, opts.prLookup ?? lookupPullRequest);
        facts.pushed = pushed.detail;
        if (!pushed.pass) blockers.push({ kind: 'unpushed', detail: pushed.detail, paths: [] });
    }

    // Liveness: this process (and the pane it was launched from) stands inside the tree
    // by construction; anyone else inside it is a user whose work would vanish.
    const allowed = new Set<number>(opts.allowedPids ?? []);
    let cwds: Map<string, number[]> | null = null;
    try {
        cwds = readProcessCwds(opts.procRoot ?? '/proc', { strict: true });
        const ppids = readPpidMap(opts.procRoot ?? '/proc');
        for (const pid of selfAncestry(ppids)) allowed.add(pid);
    } catch (error) {
        blockers.push({
            kind: 'unreadable',
            detail: `cannot read the process table: ${error instanceof Error ? error.message : String(error)}`,
            paths: [],
        });
    }

    if (cwds) {
        // One predicate for "someone else is inside this tree" (CORE-2814). Panes are not
        // consulted here — a live pane's shell is itself a process with that cwd, and
        // release must keep #995's contract: only the pressing pane's tree is exempt.
        const liveness = worktreeInUse(worktree, {
            procRoot: opts.procRoot, cwds, skipTmux: true, exemptPids: allowed,
        });
        facts.livePids = [...new Set(liveness.holders.map(holder => holder.pid))];
        if (facts.livePids.length > 0) {
            blockers.push({
                kind: 'held-by-process',
                detail: `pids ${facts.livePids.slice(0, 10).join(',')} have a working directory inside`,
                paths: [],
            });
        }
    }

    return { worktree, repoRoot, ok: blockers.length === 0, blockers, facts };
}

export interface ReleaseLogFields {
    action: 'prompted' | 'confirmed' | 'declined' | 'released' | 'refused' | 'nudged' | 'failed' | 'not-a-worktree'
        | 'stopped-agent' | 'stopped-not-removed';
    pane?: string;
    client?: string;
    /** The actor that confirmed outside tmux (XTRM-1078); empty for an interactive release. */
    actor?: string;
    worktree?: string;
    branch?: string | null;
    head?: string | null;
    detail?: string;
}

/**
 * One tab-separated line per keystroke: a destructive action must be answerable after the
 * fact. `prompted` is written before the prompt blocks, so a killed process still leaves
 * a trace of the question that was asked. Columns, in order: action, pane, client,
 * worktree, branch, head, detail, actor. `actor` is appended last on purpose (CORE-2839):
 * a row written before it existed has seven fields, so a positional reader reads the same
 * values from the same indexes and only the actor column is new. The actor column stays
 * empty on the interactive path.
 */
export function logEvent(fields: ReleaseLogFields): void {
    appendLog([
        fields.action,
        fields.pane ?? '',
        fields.client ?? '',
        fields.worktree ?? '',
        fields.branch ?? '',
        (fields.head ?? '').slice(0, 12),
        sanitizeInline(fields.detail ?? ''),
        fields.actor ?? '',
    ].join('\t'));
}

export interface NudgeInput {
    branch: string | null;
    blockers: ReleaseBlocker[];
}

/**
 * The nudge text. It names files and asks for one of two outcomes; it never tells an
 * agent to delete, clean or force anything, because the tree is about to be removed
 * and an agent acting on "remove .specialists/user/" with a trailing slash would
 * follow the launcher link into the main checkout.
 */
/**
 * One line, no control characters. A branch name, a path or a git message can carry a
 * newline; the nudge is pasted into an agent's prompt, so a newline inside a file name
 * would read as a second instruction.
 */
function sanitizeInline(value: string): string {
    const flat = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    return flat.length > 200 ? `${flat.slice(0, 197)}...` : flat;
}

export function renderNudge(input: NudgeInput): string {
    const lines = [
        `XTRM release check: this worktree (branch ${sanitizeInline(input.branch ?? 'detached')}) is not ready to be removed.`,
    ];

    for (const blocker of input.blockers) {
        for (const path of blocker.paths.slice(0, MAX_NAMED_PATHS)) lines.push(`- ${sanitizeInline(path)} (${blocker.kind})`);
        // A blocker without paths (an unpushed commit, a detached HEAD) still needs its
        // reason: "commit and push" is useless when the work is already committed.
        if (blocker.paths.length === 0) lines.push(`- ${sanitizeInline(blocker.detail)}`);
    }

    lines.push(
        '',
        'Commit and push this work, or report why it must stay. Do not delete, clean or force anything —',
        'the release command removes the tree itself once it is clean and pushed. The operator presses prefix+X again after that.',
    );

    return lines.join('\n');
}

export interface KeybindingPaths {
    snippetPath: string;
    tmuxConfPath: string;
}

export function keybindingPaths(home = process.env.HOME ?? ''): KeybindingPaths {
    return {
        snippetPath: join(home, '.config', 'xtrm', 'tmux.conf'),
        tmuxConfPath: join(home, '.tmux.conf'),
    };
}

/** The managed snippet. The single-quoted run-shell form is the one that was tested. */
export function renderKeybindingSnippet(): string {
    return [
        '# xt worktree release — prefix+X reclaims the current pane\'s agent worktree.',
        '# Managed by `xt worktree install-keybinding`; edit the command only through that verb.',
        '#',
        '# Keep the single-quoted run-shell form. A related form observed on tmux 3.6a',
        '# (2026-11-25) — `bind X confirm-before -t "#{client_name}" ...` sourced from a',
        '# file — produced no prompt and no confirmation, while this form passed a',
        '# two-client test.',
        "bind X run-shell -b 'xt worktree release --pane #{pane_id} --client #{client_name}'",
        '',
    ].join('\n');
}

export const TMUX_SOURCE_MARKER = '# xt: worktree release keybinding';

export function sourceLine(paths: KeybindingPaths): string {
    return `source-file -q ${paths.snippetPath}`;
}

/** True when the tmux config already sources the snippet. Commented lines do not count. */
export function configSourcesSnippet(contents: string, paths: KeybindingPaths): boolean {
    const active = contents
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0 && !line.startsWith('#'))
        .join('\n');

    return active.includes(paths.snippetPath) || active.includes(sourceLine(paths));
}

export interface KeybindingProbe {
    label: string;
    ok: boolean;
    detail: string;
}

/**
 * Doctor probes. Pure over the facts the caller gathered, so a probe can be tested
 * without a tmux server. `binding` is `tmux list-keys` output or null when tmux is not
 * running; `xtOnPath` is null when the probe could not run.
 */
export function keybindingProbes(input: {
    snippetExists: boolean;
    snippetHasBinding: boolean;
    tmuxConfExists: boolean;
    tmuxConfSources: boolean;
    binding: string | null;
    xtOnPath: boolean | null;
}): KeybindingProbe[] {
    return [
        {
            label: 'release snippet',
            ok: input.snippetExists && input.snippetHasBinding,
            detail: input.snippetExists
                ? (input.snippetHasBinding ? 'present with the bind line' : 'present but no bind X line')
                : 'missing — run `xt worktree install-keybinding`',
        },
        {
            label: 'tmux.conf sources snippet',
            ok: input.tmuxConfSources,
            detail: input.tmuxConfSources ? 'sources the snippet' : (input.tmuxConfExists ? 'no source line' : 'no ~/.tmux.conf'),
        },
        {
            label: 'prefix X bound',
            // Not checked is not a failure: the doctor line must not report a broken
            // binding on a host where no tmux server is running.
            ok: input.binding === null || input.binding.includes('worktree release'),
            detail: input.binding === null
                ? 'tmux not running — not checked'
                : (input.binding.includes('worktree release') ? 'bound to xt worktree release' : (input.binding.trim() ? 'bound to something else' : 'unbound')),
        },
        {
            label: 'xt on tmux PATH',
            ok: input.xtOnPath !== false,
            detail: input.xtOnPath === null
                ? 'not checked (no tmux server)'
                : (input.xtOnPath ? 'resolves inside run-shell' : 'not found inside run-shell — the binding will fail'),
        },
    ];
}

/** Read a file defensively; a missing file is not an error for the probes. */
export function readTextIfExists(path: string): string | null {
    try {
        return readFileSync(path, 'utf8');
    } catch {
        return null;
    }
}

