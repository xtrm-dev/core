/**
 * `xt reap --sessions` (CORE-2910): close the pane of a finished xt worker.
 *
 * `xt worktree reap` reclaims worktrees but refuses one a live process or pane uses, so
 * the pane of a worker that closed its Issue stays alive until somebody runs
 * `tmux kill-pane`. This module reads the topology projection and closes such a pane
 * itself, under conditions that all have to hold:
 *
 *   - the pane carries a launcher record (`@agent_dispatcher`) and a holder, so an
 *     operator's own session is never a candidate;
 *   - the pane works in an xt worktree and its runtime hook reports `idle`, `done` or
 *     `exited` (never `running`, `needs-input` or `off`);
 *   - the hook last changed state at least `idleMs` ago (default 15 minutes);
 *   - the Issue of the pane is TERMINAL and has a `result` journal entry;
 *   - the worktree is clean and pushed: the release predicate (`checkRelease`, minus the
 *     pane's own process) must have no blocker. This check runs BEFORE the kill. A dirty or
 *     unpushed tree keeps its pane, so the agent that can still commit and push is not
 *     stopped on a tree the release would then refuse.
 *
 * `sb issue close` clears `@agent_issue` on the pane, so a closed worker's pane names no
 * Issue in the projection. The Issue is read from the live pane first and from the
 * worktree's `.xtrm/session-meta.json` second; a pane with neither is kept. A record
 * written after the Issue closed (a relaunch into the same worktree) may describe other
 * work, so that pane is kept too.
 *
 * Every decision is made by `classifyPane` from facts read in one run; the side effects sit
 * behind `SessionReapDeps`, so the same code runs against a private tmux server in tests.
 * The pane is closed by pane id with `kill-pane`, never `kill-window`, and the worktree is
 * released afterwards through the predicate behind `xt worktree release --worktree`.
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TopologyPane, TopologyProjectionV1 } from '@xtrm/contracts';
import {
    ISSUE_REF_PATTERN,
    collectProjection,
    defaultRunner,
    type CommandRunner,
} from './topology-projection.js';
import { TMUX_FIELD_SEP, splitTmuxFields, tmuxField } from './tmux-format.js';
import { checkRelease } from './worktree-release.js';
import { mainRootFor, releaseWorktree, type ReleaseOutcome } from './worktree-release-pane.js';

/** Idle time before a finished pane is closed. */
export const DEFAULT_SESSION_IDLE_MS = 15 * 60_000;

/** The actor named in the release ledger, and the journal holder when the caller has none. */
export const SESSION_REAP_ACTOR = 'xt-reap-sessions';

/** Hook states of a pane whose agent is not working. `off` is excluded: the pane may be an operator shell. */
const FINISHED_STATES = new Set(['idle', 'done', 'exited']);

/** A worktree that `xt pi|claude|codex` created. A pane anywhere else is not a worker pane. */
const XT_WORKTREE_SEGMENT = '/.xtrm/worktrees/';

export interface IssueFacts {
    ref: string;
    /** Substrate `lifecycleState`, e.g. `open`, `done`, `cancelled`. */
    lifecycle: string;
    terminal: boolean;
    /** Journal entries of kind `result`. */
    resultEntries: number;
    /** When Substrate closed the Issue, epoch ms; null for an Issue that is not closed. */
    closedAtMs: number | null;
}

export type SessionAction = 'close' | 'keep';

export interface SessionCandidate {
    pane_id: string;
    session_name: string;
    window_name: string | null;
    worktree: string | null;
    branch: string | null;
    holder: string | null;
    dispatcher: string | null;
    instance_id: string | null;
    state: string | null;
    issue: string | null;
    /** Milliseconds since the hook last changed state; null without a stamp. */
    idle_ms: number | null;
    action: SessionAction;
    /** Why the pane is closed (the satisfied conditions) or kept (the first failing one). */
    reason: string;
}

export interface SessionReapPlan {
    mode: 'dry-run' | 'apply';
    generated_at_ms: number;
    idle_threshold_ms: number;
    /** Panes that carry no agent lineage: shells, editors. Not listed. */
    ignored_panes: number;
    candidates: SessionCandidate[];
    summary: { agent_panes: number; close: number; keep: number };
    /** Projection sources that did not answer, as `name: status`. */
    degraded_sources: string[];
}

export interface PlanOptions {
    idleMs: number;
    /** Participants the operator owns; a pane whose holder or dispatcher is listed is kept. */
    operatorParticipants: ReadonlySet<string>;
    /** The pane this process runs in; never closed. */
    ownPaneId?: string;
}

const minutes = (ms: number): string => `${Math.floor(ms / 60_000)}m`;

/**
 * The verdict for one agent pane. The first failing condition names the reason, and the
 * conditions run from cheapest to dearest, so Substrate is asked only about a pane that
 * passed every pane-local check.
 */
export async function classifyPane(
    pane: TopologyPane,
    options: PlanOptions,
    deps: Pick<SessionReapDeps, 'metaIssue' | 'metaLaunchedMs' | 'readIssue' | 'treeBlockers' | 'now'>,
): Promise<SessionCandidate> {
    const agent = pane.agent;
    const idleMs = agent?.last_transition_ms != null ? Math.max(0, deps.now() - agent.last_transition_ms) : null;
    const base = {
        pane_id: pane.pane_id,
        session_name: pane.session_name,
        window_name: pane.window_name ?? null,
        worktree: agent?.worktree ?? null,
        branch: agent?.branch ?? null,
        holder: agent?.holder ?? null,
        dispatcher: agent?.dispatcher ?? null,
        instance_id: agent?.instance_id ?? null,
        state: agent?.state ?? null,
        idle_ms: idleMs,
    };
    const keep = (reason: string, issue: string | null = null): SessionCandidate => ({ ...base, issue, action: 'keep', reason });

    if (!agent) return keep('not an agent pane');
    if (options.ownPaneId && pane.pane_id === options.ownPaneId) return keep('the pane this command runs in');
    if (!agent.dispatcher) return keep('no recorded launcher (@agent_dispatcher is empty): an operator launch');
    if (!agent.holder) return keep('no recorded holder (@agent_holder is empty)');
    for (const participant of [agent.holder, agent.dispatcher]) {
        if (options.operatorParticipants.has(participant)) return keep(`operator-owned: ${participant} is an operator participant`);
    }
    const worktree = agent.worktree;
    if (!worktree || !worktree.includes(XT_WORKTREE_SEGMENT)) return keep('not an xt worktree pane');
    if (!agent.state || !FINISHED_STATES.has(agent.state)) return keep(`agent state is ${agent.state ?? 'unknown'}, not idle, done or exited`);
    if (idleMs === null) return keep('no state-change stamp (@agent_last_transition)');
    if (idleMs < options.idleMs) return keep(`idle ${minutes(idleMs)}, under ${minutes(options.idleMs)}`);

    const fromRecord = !agent.bead_id;
    const ref = agent.bead_id ?? deps.metaIssue(worktree);
    if (!ref) return keep('no Issue recorded on the pane or in the worktree session record');
    if (!ISSUE_REF_PATTERN.test(ref)) return keep(`Issue ref ${JSON.stringify(ref)} is not a valid ref`);

    const issue = await deps.readIssue(ref);
    if (!issue) return keep(`Issue ${ref} could not be read from Substrate`, ref);
    if (!issue.terminal) return keep(`Issue ${ref} is ${issue.lifecycle}, not terminal`, ref);
    if (issue.resultEntries < 1) return keep(`Issue ${ref} is ${issue.lifecycle} but has no result journal entry`, ref);
    if (fromRecord) {
        // The pane no longer names the Issue, so the session record is the only link to it.
        // A record launched after the Issue closed does not prove the pane's work is that Issue.
        const launched = deps.metaLaunchedMs(worktree);
        if (launched === null || issue.closedAtMs === null || launched > issue.closedAtMs) {
            return keep(`session record of ${ref} was not written before the Issue closed; it may describe other work`, ref);
        }
    }

    // Clean and pushed, decided before anything is killed.
    const blocked = await deps.treeBlockers(worktree);
    if (blocked) return keep(`worktree is not releasable: ${blocked}`, ref);

    return {
        ...base,
        issue: ref,
        action: 'close',
        reason: `Issue ${ref} is ${issue.lifecycle} with ${issue.resultEntries} result entr${issue.resultEntries === 1 ? 'y' : 'ies'}; agent ${agent.state} for ${minutes(idleMs)}`,
    };
}

// ── reading the world ───────────────────────────────────────────────────────

/** Issue ref a worktree's session record names; `null` for a missing or unreadable record. */
export function readMetaIssue(worktree: string): string | null {
    try {
        const raw = JSON.parse(readFileSync(join(worktree, '.xtrm', 'session-meta.json'), 'utf8')) as { issue?: unknown; bead?: unknown };
        const pick = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
        return pick(raw.issue) || pick(raw.bead) || null;
    } catch {
        return null;
    }
}

/** When a worktree's session record was written, epoch ms; `null` when absent or unreadable. */
export function readMetaLaunchedMs(worktree: string): number | null {
    try {
        const raw = JSON.parse(readFileSync(join(worktree, '.xtrm', 'session-meta.json'), 'utf8')) as { launchedAt?: unknown };
        const ms = typeof raw.launchedAt === 'string' ? Date.parse(raw.launchedAt) : Number.NaN;
        return Number.isFinite(ms) ? ms : null;
    } catch {
        return null;
    }
}

/** One `sb --json issue show` envelope reduced to what the reaper decides on. */
export function parseIssueFacts(ref: string, stdout: string): IssueFacts | null {
    let envelope: { ok?: unknown; data?: Record<string, unknown> };
    try {
        envelope = JSON.parse(stdout) as typeof envelope;
    } catch {
        return null;
    }
    if (envelope.ok !== true || !envelope.data) return null;
    const data = envelope.data;
    const closure = data.closure as { closedAt?: unknown } | undefined;
    const context = data.operationalContext as { countsByKind?: Record<string, unknown> } | undefined;
    const results = context?.countsByKind?.result;
    return {
        ref,
        lifecycle: typeof data.lifecycleState === 'string' ? data.lifecycleState : 'unknown',
        // `readinessState: terminal` is Substrate's own word for done, cancelled and archived.
        terminal: data.readinessState === 'terminal',
        resultEntries: typeof results === 'number' ? results : 0,
        closedAtMs: typeof closure?.closedAt === 'number' ? closure.closedAt : null,
    };
}

export interface LivePane {
    state: string;
    holder: string;
    dispatcher: string;
    instanceId: string;
    lastTransition: string;
}

export interface SessionReapDeps {
    collect(): Promise<TopologyProjectionV1>;
    metaIssue(worktree: string): string | null;
    metaLaunchedMs(worktree: string): number | null;
    /**
     * Why the worktree would refuse a release, or `null` when it is clean and pushed. The
     * pane's own process is not a blocker: it is the one about to be stopped.
     */
    treeBlockers(worktree: string): Promise<string | null>;
    /** Read an Issue; `null` when Substrate does not answer. */
    readIssue(ref: string): Promise<IssueFacts | null>;
    /** Live pane options right before the kill, or `null` when the pane is gone. */
    livePane(paneId: string): Promise<LivePane | null>;
    killPane(paneId: string): Promise<{ ok: boolean; detail: string }>;
    releaseWorktree(worktree: string): Promise<ReleaseOutcome>;
    journal(ref: string, text: string): Promise<{ ok: boolean; detail: string }>;
    sleep(ms: number): Promise<void>;
    now(): number;
}

/** Build the plan from one projection. An Issue is read once, however many panes name it. */
export async function buildSessionPlan(
    deps: SessionReapDeps,
    options: PlanOptions,
    mode: SessionReapPlan['mode'],
): Promise<SessionReapPlan> {
    const projection = await deps.collect();
    const reads = new Map<string, Promise<IssueFacts | null>>();
    const memo: SessionReapDeps = {
        ...deps,
        readIssue: (ref) => {
            const known = reads.get(ref);
            if (known) return known;
            const read = deps.readIssue(ref);
            reads.set(ref, read);
            return read;
        },
    };

    const candidates: SessionCandidate[] = [];
    let ignored = 0;
    for (const pane of projection.panes) {
        if (!pane.agent) { ignored += 1; continue; }
        candidates.push(await classifyPane(pane, options, memo));
    }
    const close = candidates.filter((c) => c.action === 'close').length;
    return {
        mode,
        generated_at_ms: deps.now(),
        idle_threshold_ms: options.idleMs,
        ignored_panes: ignored,
        candidates,
        summary: { agent_panes: candidates.length, close, keep: candidates.length - close },
        degraded_sources: projection.sources.filter((s) => s.status !== 'ok').map((s) => `${s.name}: ${s.status}`),
    };
}

// ── acting ──────────────────────────────────────────────────────────────────

export type CloseStatus = 'closed' | 'skipped' | 'failed';

export interface CloseOutcome {
    pane_id: string;
    issue: string | null;
    status: CloseStatus;
    detail: string;
    worktree: { action: string; detail: string } | null;
    journaled: boolean;
}

/**
 * Close the `close` candidates of a plan. Per pane: re-read the live pane options, kill the
 * pane by id, release its worktree through the existing predicate, and journal on the Issue.
 * A pane whose agent moved since the plan (another instance, a working state, a newer
 * transition) is skipped, never killed.
 */
export async function applySessionReap(
    plan: SessionReapPlan,
    deps: SessionReapDeps,
    options: { releaseAttempts?: number; releaseWaitMs?: number } = {},
): Promise<CloseOutcome[]> {
    const attempts = options.releaseAttempts ?? 6;
    const waitMs = options.releaseWaitMs ?? 1_000;
    const outcomes: CloseOutcome[] = [];

    for (const candidate of plan.candidates.filter((c) => c.action === 'close')) {
        const outcome: CloseOutcome = {
            pane_id: candidate.pane_id, issue: candidate.issue, status: 'skipped', detail: '', worktree: null, journaled: false,
        };
        outcomes.push(outcome);

        const live = await deps.livePane(candidate.pane_id);
        if (!live) { outcome.detail = 'pane is already gone'; continue; }
        const same = FINISHED_STATES.has(live.state)
            && live.holder === (candidate.holder ?? '')
            && live.dispatcher === (candidate.dispatcher ?? '')
            && live.instanceId === (candidate.instance_id ?? '');
        if (!same) { outcome.detail = `the pane changed since the plan (state ${live.state || 'none'}); kept`; continue; }
        const stamp = Date.parse(live.lastTransition);
        if (!Number.isFinite(stamp) || deps.now() - stamp < plan.idle_threshold_ms) {
            outcome.detail = 'the agent changed state since the plan; kept';
            continue;
        }

        // Nothing is stopped on a stale plan: the Issue and the tree are read again right before the kill.
        if (candidate.issue) {
            const issue = await deps.readIssue(candidate.issue);
            if (!issue || !issue.terminal || issue.resultEntries < 1) {
                outcome.detail = `Issue ${candidate.issue} is no longer terminal with a result entry; kept`;
                continue;
            }
        }
        if (candidate.worktree) {
            const blocked = await deps.treeBlockers(candidate.worktree);
            if (blocked) { outcome.detail = `worktree is not releasable: ${blocked}; kept`; continue; }
        }

        const killed = await deps.killPane(candidate.pane_id);
        if (!killed.ok) { outcome.status = 'failed'; outcome.detail = `kill-pane failed: ${killed.detail}`; continue; }
        outcome.status = 'closed';
        outcome.detail = 'pane closed';

        if (candidate.worktree) {
            let release: ReleaseOutcome | null = null;
            for (let attempt = 0; attempt < attempts; attempt += 1) {
                release = await deps.releaseWorktree(candidate.worktree);
                // The agent process needs a moment to exit after its pane closes.
                const waiting = release.action === 'refused' && release.blockers.some((b) => b.kind === 'held-by-process');
                if (!waiting) break;
                await deps.sleep(waitMs);
            }
            if (release) outcome.worktree = { action: release.action, detail: release.detail };
        }

        if (candidate.issue) {
            const text = [
                `xt reap --sessions closed pane ${candidate.pane_id} (${candidate.session_name}:${candidate.window_name ?? '?'}, holder ${candidate.holder ?? '-'}).`,
                `Reason: ${candidate.reason}.`,
                outcome.worktree
                    ? `Worktree ${candidate.worktree}: ${outcome.worktree.action} (${outcome.worktree.detail}).`
                    : 'No worktree recorded on the pane.',
            ].join('\n');
            const journal = await deps.journal(candidate.issue, text);
            outcome.journaled = journal.ok;
            if (!journal.ok) outcome.detail += `; journal entry failed: ${journal.detail}`;
        }
    }
    return outcomes;
}

// ── production dependencies ─────────────────────────────────────────────────

/** Quoted and '|'-separated like every tmux listing in the CLI (CORE-2811): a TAB would not survive a non-UTF-8 locale. */
const LIVE_PANE_FIELDS = ['@agent_state', '@agent_holder', '@agent_dispatcher', '@agent_instance_id', '@agent_last_transition'] as const;
const LIVE_PANE_FORMAT = LIVE_PANE_FIELDS.map((f) => tmuxField(f)).join(TMUX_FIELD_SEP);

const firstLine = (text: string): string => text.split('\n').map((l) => l.trim()).find(Boolean)?.slice(0, 200) ?? '';

export interface ProductionDepsOptions {
    /** `-S <socket>` or `-L <label>` for a named tmux server; empty for the caller's own. */
    tmuxArgs?: string[];
    /** Environment for every child process. */
    env?: NodeJS.ProcessEnv;
    /** Runner for the projection's sources; defaults to the shipped runner. */
    runner?: CommandRunner;
    /** Test seam: a release needs a real git worktree and the liveness predicate. */
    release?: (worktree: string) => Promise<ReleaseOutcome>;
    /** Test seam for the pull-request lookup of the pushed check; production asks `gh`. */
    prLookup?: Parameters<typeof checkRelease>[0]['prLookup'];
}

/** Wrap a runner so `tmux` addresses the named server. Every other binary passes through. */
export function withTmuxArgs(runner: CommandRunner, tmuxArgs: readonly string[]): CommandRunner {
    if (tmuxArgs.length === 0) return runner;
    return (bin, args, opts) => runner(bin, bin === 'tmux' ? [...tmuxArgs, ...args] : args, opts);
}

export function productionDeps(options: ProductionDepsOptions = {}): SessionReapDeps {
    const tmuxArgs = options.tmuxArgs ?? [];
    const env = { ...(options.env ?? process.env) };
    env.SUBSTRATE_HOLDER ||= SESSION_REAP_ACTOR;
    const runner = withTmuxArgs(options.runner ?? defaultRunner, tmuxArgs);
    const run = (bin: string, args: string[], input?: string) =>
        spawnSync(bin, args, { encoding: 'utf8', stdio: 'pipe', env, input, timeout: 20_000 });

    return {
        // No condition depends on a pull request, so GitHub is never queried.
        collect: () => collectProjection({ includeGithub: false, runner, githubSkipReason: 'not needed by xt reap --sessions' }),
        metaIssue: readMetaIssue,
        metaLaunchedMs: readMetaLaunchedMs,
        async treeBlockers(worktree) {
            const repoRoot = mainRootFor(worktree);
            if (!repoRoot) return `cannot resolve the main checkout for ${worktree}`;
            const check = checkRelease({ worktree, repoRoot, prLookup: options.prLookup });
            // Whoever holds the tree is this pane's own agent; every other blocker is real work or doubt.
            const blockers = check.blockers.filter((b) => b.kind !== 'held-by-process');
            if (blockers.length === 0) return null;
            return blockers.map((b) => `${b.kind}: ${b.detail}`).join('; ').slice(0, 300);
        },
        async readIssue(ref) {
            const result = run('sb', ['--json', 'issue', 'show', ref]);
            if (result.error || !result.stdout) return null;
            return parseIssueFacts(ref, result.stdout);
        },
        async livePane(paneId) {
            const result = run('tmux', [...tmuxArgs, 'display-message', '-p', '-t', paneId, LIVE_PANE_FORMAT]);
            if (result.status !== 0) return null;
            const { fields, ok } = splitTmuxFields(result.stdout.replace(/\n$/, ''), TMUX_FIELD_SEP);
            if (!ok || fields.length !== LIVE_PANE_FIELDS.length) return null;
            const [state = '', holder = '', dispatcher = '', instanceId = '', lastTransition = ''] = fields;
            return { state, holder, dispatcher, instanceId, lastTransition };
        },
        async killPane(paneId) {
            // By pane id and never `kill-window`: a window may hold panes this run knows nothing about.
            const result = run('tmux', [...tmuxArgs, 'kill-pane', '-t', paneId]);
            return { ok: result.status === 0, detail: firstLine(result.stderr ?? '') || `exit ${result.status}` };
        },
        releaseWorktree: options.release ?? ((worktree) => releaseWorktree({ worktree, confirmedBy: SESSION_REAP_ACTOR })),
        async journal(ref, text) {
            const result = run('sb', ['journal', 'append', ref, '--kind', 'note', '--summary-file', '-'], text);
            return { ok: result.status === 0, detail: firstLine(`${result.stderr ?? ''}${result.stdout ?? ''}`) || `exit ${result.status}` };
        },
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        now: () => Date.now(),
    };
}
