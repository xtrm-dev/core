/**
 * The tmux side of `xt worktree release`.
 *
 * Separated from worktree-release.ts so the predicate keeps no mutation path and can
 * be tested without a tmux server. Everything here either asks tmux a question, types
 * one nudge into a guarded agent pane, or removes a tree the predicate already passed.
 *
 * Invariants, each one learned from a live probe or from the advisor review:
 * - the removal is never forced, and never follows a `--force` exit path;
 * - a failed confirmation never falls through to removal;
 * - the nudge is never typed into a shell or a pane in copy mode;
 * - the pane options are unset explicitly after the respawn (respawn preserves them).
 */

import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
    acquireReleaseLock,
    AGENT_PANE_COMMANDS,
    callerInsideWorktree,
    callerIsInsidePane,
    checkRelease,
    dropReleaseLock,
    dropXtStateStash,
    keybindingPaths,
    keybindingProbes,
    launcherLinks,
    logEvent,
    NUDGEABLE_KINDS,
    processTree,
    readPpidMap,
    readTextIfExists,
    renderKeybindingSnippet,
    renderNudge,
    restoreXtState,
    selfAncestry,
    snapshotAgentTree,
    sourceLine,
    stashXtState,
    stopAgentTree,
    TMUX_SOURCE_MARKER,
    validateActorName,
    validateClientName,
    validatePaneId,
    configSourcesSnippet,
} from './worktree-release.js';
import type { KeybindingProbe, ReleaseBlocker, ReleaseLogFields, XtStateStash } from './worktree-release.js';
import { TMUX_FIELD_SEP, splitTmuxFields } from './tmux-format.js';
import { XTRM_SESSION_SOCKET_VAR } from './session-identity.js';
import { SOCKET_PROBE_TIMEOUT_MS, probeSocket, tmuxClientSocket, type SocketProbe } from '../utils/tmux-placement.js';

/**
 * '|' and not U+001F or a TAB: under a non-UTF-8 locale tmux rewrites a control
 * character inside a format argument to '_' (CORE-2802), so a control-separated
 * row collapses into one field and the pane reads as unbound (CORE-2811). Every
 * field is quoted because '|' is legal inside a worktree path, a branch name and
 * a bead ref, and a release decides on those values.
 */
const FIELD_SEP = TMUX_FIELD_SEP;

/** Same expectations the binding resolves, read in one round trip. */
export const PANE_FORMAT = [
    '#{q:@agent_worktree}',
    '#{q:@agent_branch}',
    '#{q:@agent_bead}',
    '#{q:pane_pid}',
    '#{q:pane_current_command}',
    '#{q:pane_dead}',
    '#{q:pane_in_mode}',
    '#{q:pane_current_path}',
].join(FIELD_SEP);

/** The eight fields `PANE_FORMAT` asks for, in order. */
const PANE_FIELD_COUNT = 8;

export function tmux(args: string[], socketArgs: string[] = [], timeoutMs = 15_000): { ok: boolean; out: string; err: string } {
    const r = spawnSync('tmux', [...socketArgs, ...args], { encoding: 'utf8', stdio: 'pipe', timeout: timeoutMs });
    return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}

function sleep(ms: number): void {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** A message the operator sees in the status line. The log is written by the caller,
 *  which knows whether the outcome was a refusal, a nudge or a release. */
export function notify(text: string, paneId?: string, socketArgs: string[] = []): void {
    if (!process.env.TMUX) {
        console.error(text);
        return;
    }
    const args = ['display-message', '-d', '8000'];
    if (paneId) args.push('-t', paneId);
    args.push(text);
    tmux(args, socketArgs);
}

export interface ReleaseServerResolution {
    /** `-S <socket>` for every tmux call of this release; empty when $TMUX already binds it. */
    socketArgs: string[];
    error?: string;
}

/**
 * The tmux server this release acts on.
 *
 * Inside tmux, $TMUX binds the server and every call finds it without help. A caller
 * without $TMUX — the threads app, which confirms in its own UI and has no tmux client
 * (XTRM-1078) — names the server with XTRM_SESSION_SOCKET, and that socket must answer:
 * a pane id is unique per server, so a missing or dead socket would probe, and then
 * remove, a pane on whichever server tmux picks by default.
 *
 * Precedence (CORE-2839/2840): $TMUX wins on the interactive path, because it is a live
 * client and the key was pressed in that server. The actor path is not a tmux client at
 * all — it is a UI that may itself have been launched from a tmux terminal and inherited
 * $TMUX — so it must name the server it acts on: (XTRM_SESSION_SOCKET) is required even
 * when $TMUX is set, and a recorded socket naming a different server is refused. Unsetting
 * $TMUX is not the fix there; recording the socket is.
 *
 * The probe is bounded, so a wedged server becomes a refusal with a ledger row instead of
 * a hang; a timeout is not a live server.
 *
 * Without `nonInteractive` nothing else changes: a caller outside tmux is refused,
 * whatever its environment records.
 */
export function resolveReleaseServer(input: {
    nonInteractive: boolean;
    env?: NodeJS.ProcessEnv;
    /** Test seam: the bounded liveness probe of a recorded socket. */
    probe?: (socket: string) => SocketProbe | boolean;
}): ReleaseServerResolution {
    const env = input.env ?? process.env;
    const client = tmuxClientSocket(env);
    const recorded = (env[XTRM_SESSION_SOCKET_VAR] ?? '').trim();
    if (client) {
        if (input.nonInteractive) {
            if (!recorded) {
                return {
                    socketArgs: [],
                    error: `$TMUX is set, but ${XTRM_SESSION_SOCKET_VAR} records no socket; set it to the socket of the server that owns the pane — a UI caller is not a tmux client`,
                };
            }
            if (recorded !== client) {
                return {
                    socketArgs: [],
                    error: `$TMUX binds ${client}, but ${XTRM_SESSION_SOCKET_VAR} records ${recorded}; unset TMUX so the recorded server is the one this release acts on`,
                };
            }
        }
        return { socketArgs: [] };
    }
    if (!input.nonInteractive) {
        return { socketArgs: [], error: 'not inside tmux — release acts on the pane that pressed the key' };
    }
    if (!recorded) {
        return { socketArgs: [], error: `not inside tmux — set ${XTRM_SESSION_SOCKET_VAR} to the socket of the server that owns the pane` };
    }
    const verdict = (input.probe ?? probeSocket)(recorded);
    if (verdict === 'timeout') {
        return {
            socketArgs: [],
            error: `the tmux server at ${recorded} (${XTRM_SESSION_SOCKET_VAR}) did not answer within ${SOCKET_PROBE_TIMEOUT_MS / 1000}s — refusing rather than acting on a server that may be wedged`,
        };
    }
    if (!(verdict === true || verdict === 'alive')) {
        return { socketArgs: [], error: `the tmux server at ${recorded} (${XTRM_SESSION_SOCKET_VAR}) does not answer` };
    }
    return { socketArgs: ['-S', recorded] };
}

export interface PaneInfo {
    paneId: string;
    worktree: string;
    branch: string;
    bead: string;
    panePid: number;
    command: string;
    dead: boolean;
    inMode: boolean;
    currentPath: string;
}

/**
 * The identity the launched runtime carries in its own environment (CORE-2816).
 *
 * The pane option alone is not authority: a launch that resolved its worktree
 * from the caller's directory labelled the pane with the main checkout, and the
 * pane option is also caller-supplied through `tmux set-option`. The agent's
 * environment is written by the launcher after the worktree exists, so it is
 * read first and a disagreement is a refusal, never a guess.
 */
export function readAgentIdentity(panePid: number, procRoot = '/proc'): { worktree?: string; branch?: string } {
    if (!Number.isFinite(panePid) || panePid <= 0) return {};
    let ppids: Map<number, number>;
    try {
        ppids = readPpidMap(procRoot);
    } catch {
        return {};
    }
    const childrenOf = new Map<number, number[]>();
    for (const [pid, ppid] of ppids) {
        const list = childrenOf.get(ppid) ?? [];
        list.push(pid);
        childrenOf.set(ppid, list);
    }
    // Breadth-first, so the shallowest carrier wins: the runtime is the pane's
    // direct child, and a nested tool that inherited the same environment is deeper.
    const queue: number[] = [panePid];
    const seen = new Set<number>([panePid]);
    while (queue.length > 0) {
        const pid = queue.shift() as number;
        const identity = readIdentityEnv(pid, procRoot);
        // A tmux pane inherits the tmux SERVER's environment, so an unrelated
        // stale XTMUX_AGENT_WORKTREE can reach a hand-started process. The value
        // is only this process's identity when the process runs in it.
        if (identity.worktree && processRunsIn(pid, identity.worktree, procRoot)) return identity;
        for (const child of childrenOf.get(pid) ?? []) {
            if (seen.has(child)) continue;
            seen.add(child);
            queue.push(child);
        }
    }
    return {};
}

function processRunsIn(pid: number, worktree: string, procRoot: string): boolean {
    try {
        const cwd = readlinkSync(`${procRoot}/${pid}/cwd`);
        return resolve(cwd) === resolve(worktree);
    } catch {
        // A deleted directory leaves "path (deleted)", which never resolves.
        return false;
    }
}

function readIdentityEnv(pid: number, procRoot: string): { worktree?: string; branch?: string } {
    let raw: string;
    try {
        raw = readFileSync(`${procRoot}/${pid}/environ`, 'utf8');
    } catch {
        return {};
    }
    const env: Record<string, string> = {};
    for (const entry of raw.split('\u0000')) {
        const eq = entry.indexOf('=');
        if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
    return {
        worktree: env.XTMUX_AGENT_WORKTREE?.trim() || undefined,
        branch: env.XTMUX_AGENT_BRANCH?.trim() || undefined,
    };
}

export function readPaneInfo(paneId: string, socketArgs: string[] = []): { pane?: PaneInfo; error?: string } {
    const result = tmux(['display-message', '-p', '-t', paneId, '-F', PANE_FORMAT], socketArgs);
    if (!result.ok) return { error: result.err || 'tmux could not read the pane' };

    const { fields, ok } = splitTmuxFields(result.out, FIELD_SEP);
    if (!ok || fields.length !== PANE_FIELD_COUNT) return { error: 'tmux returned an unreadable pane record' };
    const [worktree = '', branch = '', bead = '', panePidRaw = '', command = '', dead = '', inMode = '', currentPath = ''] = fields;
    const panePid = Number(panePidRaw);

    return {
        pane: {
            paneId,
            worktree: worktree.trim(),
            branch: branch.trim(),
            bead: bead.trim(),
            panePid: Number.isFinite(panePid) ? panePid : -1,
            command: command.trim(),
            dead: dead.trim() === '1',
            inMode: inMode.trim() === '1',
            currentPath: currentPath.trim(),
        },
    };
}

/** Main checkout root for a linked worktree. */
export function mainRootFor(worktreePath: string): string | null {
    const r = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd: worktreePath, encoding: 'utf8', stdio: 'pipe' });
    if (r.status !== 0) return null;
    const common = (r.stdout ?? '').trim();
    if (!common) return null;
    const absolute = isAbsolute(common) ? common : resolve(worktreePath, common);
    return absolute.endsWith('/.git') || absolute.endsWith('\\.git') ? dirname(absolute) : absolute;
}

export interface NudgeResult {
    ok: boolean;
    detail: string;
}

/**
 * Type the nudge into the pane. Guarded three ways: the pane must be alive, must not be
 * in copy mode, and its foreground process must be an agent — pasting a paragraph into
 * a shell would run the first line as a command.
 */
export function nudgePane(pane: PaneInfo, text: string, socketArgs: string[] = []): NudgeResult {
    if (pane.dead) return { ok: false, detail: 'pane is dead' };
    if (pane.inMode) return { ok: false, detail: 'pane is in copy mode' };
    if (!AGENT_PANE_COMMANDS.includes(pane.command)) {
        return { ok: false, detail: `pane foreground is '${pane.command || 'unknown'}', not an agent` };
    }

    // The buffer name is ours alone: nothing here is derived from pane input, so there is
    // no sanitisation step that could be bypassed by a crafted name.
    const buffer = `xt-release-${process.pid}-${Date.now()}`;
    const set = tmux(['set-buffer', '-b', buffer, '--', text], socketArgs);
    if (!set.ok) return { ok: false, detail: `set-buffer failed: ${set.err}` };

    const paste = tmux(['paste-buffer', '-p', '-d', '-b', buffer, '-t', pane.paneId], socketArgs);
    if (!paste.ok) return { ok: false, detail: `paste-buffer failed: ${paste.err}` };

    sleep(400);
    const enter = tmux(['send-keys', '-t', pane.paneId, 'Enter'], socketArgs);
    if (!enter.ok) return { ok: false, detail: `send-keys failed: ${enter.err}` };

    return { ok: true, detail: 'nudge pasted and submitted' };
}

export type ReleaseAction = 'released' | 'nudged' | 'refused' | 'confirmed' | 'checked' | 'not-a-worktree'
    | 'stopped-not-removed';

export interface ReleaseOutcome {
    action: ReleaseAction;
    paneId: string;
    worktree?: string;
    branch?: string;
    blockers: ReleaseBlocker[];
    detail: string;
}

function addAllowed(pid: number, allowed: Set<number>, ppids: Map<number, number>): void {
    if (pid <= 0) return;
    for (const child of processTree(pid, ppids)) allowed.add(child);
}

function headOf(worktree: string): string | null {
    const r = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: worktree, encoding: 'utf8', stdio: 'pipe' });
    return r.status === 0 ? (r.stdout ?? '').trim() || null : null;
}

const CONFIRM_TIMEOUT_MS = 120_000;
const CONFIRM_MARKER = 'xt-release-confirmed';

/**
 * `-p` is a tmux FORMAT: `#(cmd)` in the prompt text runs a shell command at draw time.
 * So every `#` in caller-supplied text is doubled and newlines collapse to spaces.
 */
export function escapePromptText(value: string): string {
    return value.replace(/[\r\n]+/g, ' ').replace(/#/g, '##');
}

function shellQuote(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
}

export type ConfirmVerdict = 'confirmed' | 'declined';
export type ConfirmFn = (input: { client: string; prompt: string }) => ConfirmVerdict;

/**
 * Show the prompt and wait for the answer. `confirm-before` without `-b` blocks the
 * invoking client and exits 0 only when the operator confirms (1 for n, Esc, or a client
 * that went away), so the answer comes back to THIS process: no ticket, no second
 * invocation, nothing on disk that could be written by hand.
 */
export function confirmWith(
    spawn: typeof spawnSync,
    { client, prompt }: { client: string; prompt: string },
): ConfirmVerdict {
    // `confirm-before` takes ONE command argument: passing the command as separate argv
    // elements fails with "too many arguments" and the prompt never appears — every press
    // then reads as a decline. spawnSync also blocks this process while the prompt is open,
    // so the prompt must be shown by the xt process itself, never inside a loop that has
    // other work to do.
    const command = `display-message -p ${CONFIRM_MARKER}`;
    const result = spawn('tmux', ['confirm-before', '-t', client, '-p', prompt, command], {
        encoding: 'utf8', stdio: 'pipe', timeout: CONFIRM_TIMEOUT_MS,
    });

    if (result.error || result.status !== 0) return 'declined';
    // rc alone distinguishes y from n; the marker also proves the confirmed command ran,
    // so a tmux that returns 0 for another reason cannot pass as a confirmation.
    return (result.stdout ?? '').includes(CONFIRM_MARKER) ? 'confirmed' : 'declined';
}

export const confirmRelease: ConfirmFn = input => confirmWith(spawnSync, input);

/**
 * Whether the worktree's index tracks this launcher-link path. A repo may commit
 * `.specialists/<name>` as a symlink (mercury/market-data does), and then the link is a
 * tracked entry of the worktree, not scaffolding git ignores.
 */
function trackedInWorktree(worktree: string, relPath: string): boolean {
    const result = spawnSync('git', ['-C', worktree, 'ls-files', '--error-unmatch', '--', relPath], {
        encoding: 'utf8', stdio: 'pipe',
    });
    return result.status === 0;
}

/**
 * The one removal call, never forced. A helper so the caller's `let` keeps the `utf8`
 * overload and its stderr stays a string.
 */
function runGitRemove(repoRoot: string, worktree: string) {
    return spawnSync('git', ['worktree', 'remove', worktree], {
        cwd: repoRoot, encoding: 'utf8', stdio: 'pipe',
    });
}

export interface ReleaseOptions {
    paneId: string;
    client?: string;
    /**
     * Non-interactive confirmation (XTRM-1078): the actor that answered in its own UI. The
     * predicate and the liveness guard still decide; this only replaces the tmux prompt
     * with a recorded assertion, validated like a client name.
     */
    confirmedBy?: string;
    dryRun: boolean;
    procRoot?: string;
    /** Test seam: the prompt is otherwise shown with `tmux confirm-before`. */
    confirm?: ConfirmFn;
    /** Test seam: the pane record is otherwise read with `tmux display-message` (CORE-2825). */
    readPane?: typeof readPaneInfo;
    /** Test seam: the nudge is otherwise typed into the live pane (CORE-2825). */
    nudge?: typeof nudgePane;
    /** Test seam: the recorded-socket probe, bounded in production (CORE-2840). */
    probe?: (socket: string) => SocketProbe | boolean;
    /** Test seams for stopping the recorded agent tree after the respawn (CORE-2841). */
    stopWaitMs?: number;
    killWaitMs?: number;
    sleep?(ms: number): void;
    signal?(pid: number, signal: NodeJS.Signals): void;
}

/**
 * The press. Every early return is deliberate: the removal is the last statement, and
 * nothing before it can be skipped by a flag.
 */
export async function releasePane(opts: ReleaseOptions): Promise<ReleaseOutcome> {
    // `--confirmed-by` is the non-interactive confirmation (XTRM-1078). It replaces the tmux
    // prompt and nothing else: the same predicate, the same liveness guard and the same
    // removal sequence run, and every row this call writes names the actor.
    const actor = opts.confirmedBy?.trim() || undefined;
    let socketArgs: string[] = [];

    // Every refusal leaves a log row: the operator pressed a key that could have deleted
    // a tree, so "why nothing happened" must survive the press. A dry run asked a question
    // and must not answer it in the pane or the ledger (CORE-2851), including refusals that
    // happen before the predicate runs.
    const refuse = (detail: string, worktree?: string): ReleaseOutcome => {
        if (!opts.dryRun) {
            notify(detail, opts.paneId, socketArgs);
            logEvent({ action: 'refused', pane: opts.paneId, actor, worktree, detail });
        }
        return { action: 'refused', paneId: opts.paneId, ...(worktree ? { worktree } : {}), blockers: [], detail };
    };

    const paneError = validatePaneId(opts.paneId);
    if (paneError) return refuse(`release refused: ${paneError}`);

    if (actor) {
        const actorError = validateActorName(actor);
        if (actorError) return refuse(`release refused: ${actorError}`);
        // Two confirmations for one release: the prompt would block for an answer the
        // caller already gave, and the ledger would name two authorities.
        // One action, one authority: an empty --client is still a supplied flag (CORE-2839).
        if (opts.client !== undefined) return refuse('release refused: pass --client or --confirmed-by, not both');
    } else if (opts.client !== undefined && opts.client !== '') {
        const clientError = validateClientName(opts.client);
        if (clientError) return refuse(`release refused: ${clientError}`);
    }

    const server = resolveReleaseServer({ nonInteractive: Boolean(actor), probe: opts.probe });
    if (server.error) return refuse(server.error);
    socketArgs = server.socketArgs;

    const info = (opts.readPane ?? readPaneInfo)(opts.paneId, socketArgs);
    if (!info.pane) {
        return refuse(`cannot read pane ${opts.paneId}: ${info.error ?? 'unknown error'}`);
    }
    const pane = info.pane;

    if (pane.dead) return refuse('pane is dead; nothing to release', pane.worktree);
    // CORE-2816: the pane option is the documented authority; the agent's own
    // environment is frozen at launch and seeds only an EMPTY option. A disagreement
    // means one of the two is stale, and a stale path is exactly what must not be
    // removed, so the operator gets a refusal instead of a guess. No identity at all
    // means the pane was not started by this code: name the migration path.
    const agent = readAgentIdentity(pane.panePid, opts.procRoot ?? '/proc');
    const labelled = pane.worktree;
    const exported = agent.worktree;
    if (!labelled && !exported) {
        return refuse('pane has no agent identity — start it with `xt` for this checkout, or run `xt attach <slug>` to restore it');
    }
    if (labelled && exported && resolve(labelled) !== resolve(exported)) {
        return refuse(`identity-mismatch: option=${labelled} agent=${exported}`, labelled);
    }
    pane.worktree = labelled || (exported as string);
    pane.branch = pane.branch || agent.branch || '';

    const repoRoot = mainRootFor(pane.worktree);
    if (!repoRoot) {
        return refuse(`cannot resolve the main checkout for ${pane.worktree}`, pane.worktree);
    }

    // CORE-2842 ruling: a release started inside the pane cannot stop the agent it lives in.
    // It refuses before the respawn, because respawning first would orphan the agent and then
    // decline to stop it — a stuck pane with a removed-but-kept tree.
    if (callerIsInsidePane(pane.panePid, readPpidMap(opts.procRoot ?? '/proc'))) {
        return refuse(
            'this process runs inside the pane it would release — release this pane from outside it (prefix+X, the threads app, or another pane)',
            pane.worktree,
        );
    }

    // A fresh exempt set per check: the pane's process tree and our own ancestry are
    // legitimate holders of this tree, and nothing is cached between the calls.
    const exemptPids = (): Set<number> => {
        const pids = new Set<number>();
        try {
            const ppids = readPpidMap(opts.procRoot ?? '/proc');
            addAllowed(pane.panePid, pids, ppids);
            for (const pid of selfAncestry(ppids)) pids.add(pid);
        } catch {
            // checkRelease reports an unreadable table as a blocker; nothing to add here.
        }
        return pids;
    };

    const check = checkRelease({
        worktree: pane.worktree,
        repoRoot,
        allowedPids: exemptPids(),
        procRoot: opts.procRoot,
    });

    const base = {
        paneId: opts.paneId,
        worktree: pane.worktree,
        branch: check.facts.branch ?? pane.branch ?? undefined,
        blockers: check.blockers,
    };

    // A dry run is a question, not a press: report the predicate's verdict and touch
    // nothing — no nudge, no status-line notice, no ledger row (CORE-2825). It comes
    // before the blocker branch because that branch nudges the agent.
    if (opts.dryRun) {
        if (!check.ok) {
            const summary = check.blockers.map(blocker => `${blocker.kind}: ${blocker.detail}`).join('; ');
            return { ...base, action: 'refused', detail: summary };
        }
        const head = check.facts.head ?? headOf(pane.worktree);
        if (!head) return { ...base, action: 'refused', detail: 'cannot read HEAD' };
        return { ...base, action: 'checked', detail: `ready at ${head.slice(0, 12)}` };
    }

    if (!check.ok) {
        const summary = check.blockers.map(blocker => `${blocker.kind}: ${blocker.detail}`).join('; ');
        const workBlockers = check.blockers.filter(blocker => NUDGEABLE_KINDS.has(blocker.kind));
        // A caller that confirmed in its own UI (the app) is closing the session and is not
        // the agent's operator: a work order typed into that pane would come from the wrong
        // source. The blockers are reported to the caller instead.
        if (workBlockers.length > 0 && !actor) {
            const nudge = (opts.nudge ?? nudgePane)(pane, renderNudge({ branch: check.facts.branch, blockers: workBlockers }), socketArgs);
            if (nudge.ok) {
                notify(`release blocked (${check.blockers.length}): nudge sent — press prefix+X again when the agent is done`, opts.paneId, socketArgs);
                logEvent({
                    action: 'nudged', pane: opts.paneId, worktree: pane.worktree,
                    branch: check.facts.branch, head: check.facts.head, detail: summary,
                });
                return { ...base, action: 'nudged', detail: summary };
            }
            notify(`release blocked: ${summary} (nudge not sent: ${nudge.detail})`, opts.paneId, socketArgs);
            logEvent({
                action: 'refused', pane: opts.paneId, worktree: pane.worktree,
                branch: check.facts.branch, head: check.facts.head,
                detail: `${summary}; nudge skipped: ${nudge.detail}`,
            });
            return { ...base, action: 'refused', detail: `${summary}; nudge skipped: ${nudge.detail}` };
        }

        // Nothing to fix by working: report and stop. The directory is no longer a git
        // worktree, so nothing was removed — and that is not a release, so it gets its own
        // action and a ledger row naming who asked (CORE-2839: a UI caller reaches this).
        if (check.blockers.some(blocker => blocker.kind === 'not-registered')) {
            const detail = 'not a git worktree — nothing to release';
            notify(`release: ${pane.worktree} is not a git worktree — nothing to release`, opts.paneId, socketArgs);
            logEvent({
                action: 'not-a-worktree', pane: opts.paneId, actor, worktree: pane.worktree,
                branch: check.facts.branch, head: check.facts.head, detail,
            });
            return { ...base, action: 'not-a-worktree', detail };
        }

        notify(`release refused: ${summary}`, opts.paneId, socketArgs);
        logEvent({
            action: 'refused', pane: opts.paneId, actor, worktree: pane.worktree,
            branch: check.facts.branch, head: check.facts.head, detail: summary,
        });
        return { ...base, action: 'refused', detail: summary };
    }

    const head = check.facts.head ?? headOf(pane.worktree);
    if (!head) {
        const detail = 'cannot read HEAD';
        notify(`release refused: ${detail}`, opts.paneId, socketArgs);
        return { ...base, action: 'refused', detail };
    }

    // --- confirmation ---------------------------------------------------------
    // One phase. Interactive: the prompt is shown by THIS process and blocks it until the
    // operator answers, so nothing downstream needs a receipt. Non-interactive: the caller
    // already confirmed in its own UI, and the ledger records which actor said so.
    if (actor) {
        logEvent({
            action: 'confirmed', pane: opts.paneId, actor, worktree: pane.worktree,
            branch: check.facts.branch, head, detail: `confirmed by ${actor} outside tmux`,
        });
    } else if (!opts.client) {
        const detail = 'needs confirmation: press prefix+X from the tmux client (or pass --client, or --confirmed-by from a UI)';
        notify(`release-ready: ${check.facts.branch ?? 'detached'} — ${detail}`, opts.paneId, socketArgs);
        logEvent({
            action: 'refused', pane: opts.paneId, worktree: pane.worktree,
            branch: check.facts.branch, head, detail,
        });
        return { ...base, action: 'checked', detail };
    } else {
        const prompt = `release ${escapePromptText(check.facts.branch ?? 'detached')} and move this pane to the main checkout? its .specialists runtime state goes too. y/n`;
        logEvent({
            action: 'prompted', pane: opts.paneId, client: opts.client, worktree: pane.worktree,
            branch: check.facts.branch, head, detail: 'prompt shown to the pressing client',
        });

        const verdict = (opts.confirm ?? confirmRelease)({ client: opts.client, prompt });
        if (verdict === 'declined') {
            const detail = 'not confirmed — nothing removed';
            notify(`release ${detail}`, opts.paneId, socketArgs);
            logEvent({
                action: 'declined', pane: opts.paneId, client: opts.client, worktree: pane.worktree,
                branch: check.facts.branch, head, detail,
            });
            return { ...base, action: 'refused', detail };
        }

        logEvent({
            action: 'confirmed', pane: opts.paneId, client: opts.client, worktree: pane.worktree,
            branch: check.facts.branch, head, detail: 'operator answered y',
        });
    }

    // The tree could have changed while the prompt was open: the whole predicate runs
    // again, with HEAD pinned, before anything is touched.
    const reconfirm = checkRelease({
        worktree: pane.worktree,
        repoRoot,
        expectHead: head,
        allowedPids: exemptPids(),
        procRoot: opts.procRoot,
    });
    if (!reconfirm.ok) {
        const summary = reconfirm.blockers.map(blocker => `${blocker.kind}: ${blocker.detail}`).join('; ');
        const detail = actor
            ? `state changed before removal (${summary}); nothing removed`
            : `state changed while the prompt was open (${summary}); nothing removed`;
        notify(`release refused: ${detail}`, opts.paneId, socketArgs);
        logEvent({
            action: 'refused', pane: opts.paneId, client: opts.client, actor, worktree: pane.worktree,
            branch: check.facts.branch, head, detail,
        });
        return { ...base, blockers: reconfirm.blockers, action: 'refused', detail };
    }

    // --- confirmed path -------------------------------------------------------
    // Everything that can refuse has run: the predicate twice, the HEAD pin, the liveness
    // guard. The respawn is the point of no return, so the agent's process tree is recorded
    // NOW, while the pane is still its root. A descendant that starts its own session (the
    // MCP launchers do) is unreachable from the pane once the pty is hung up, and its parent
    // may exit first, so there may be no second chance to find it (CORE-2841).
    const agentTree = snapshotAgentTree(pane.panePid, opts.procRoot ?? '/proc');

    // The respawn is what makes the removal safe on both paths: the pane's own process
    // tree is exempt from the liveness guard, so its shell must move out of the tree
    // before the tree goes. A non-interactive caller closes the pane afterwards.
    const respawn = tmux(['respawn-pane', '-k', '-t', opts.paneId, '-c', repoRoot], socketArgs);
    if (!respawn.ok) {
        const detail = `respawn-pane failed: ${respawn.err || 'unknown error'}; nothing removed`;
        notify(`release failed: ${detail}`, opts.paneId, socketArgs);
        logEvent({ action: 'failed', pane: opts.paneId, actor, worktree: pane.worktree, head, detail });
        return { ...base, action: 'refused', detail };
    }

    // The pty hangup does not reach the agent process itself — pi is its own session leader
    // — nor anything it started in its own session, and they keep the tree busy for seconds
    // after the respawn (measured: up to 6.4 s). Stop exactly the tree recorded above:
    // TERM, a bounded wait, then KILL the survivors. Only pids from the snapshot are
    // signalled, and only while their start time still matches, so nothing outside the
    // agent's own tree is ever touched.
    const stopped = stopAgentTree(agentTree, {
        procRoot: opts.procRoot,
        termWaitMs: opts.stopWaitMs,
        killWaitMs: opts.killWaitMs,
        sleep: opts.sleep,
        signal: opts.signal,
    });
    if (stopped.terminated.length > 0 || stopped.killed.length > 0 || stopped.survived.length > 0) {
        logEvent({
            action: 'stopped-agent', pane: opts.paneId, actor, worktree: pane.worktree, head,
            detail: `agent tree: ${stopped.terminated.length} terminated, ${stopped.killed.length} killed, ${stopped.survived.length} survived`,
        });
    }

    // The stop is bounded and best effort: a pid it could not stop still holds the tree, and
    // so does any process that is not a descendant of the agent (a user inside the tree). That
    // is a refusal AFTER the respawn, so it must say so: the agent is already stopped and the
    // tree is kept, and the outcome names the retry that reaches it.
    const verifyDeadline = Date.now() + 2_000;
    let verify = checkRelease({ worktree: pane.worktree, repoRoot, expectHead: head, allowedPids: exemptPids(), procRoot: opts.procRoot });
    while (!verify.ok && Date.now() < verifyDeadline && verify.blockers.every(blocker => blocker.kind === 'held-by-process')) {
        sleep(250);
        verify = checkRelease({ worktree: pane.worktree, repoRoot, expectHead: head, allowedPids: exemptPids(), procRoot: opts.procRoot });
    }

    if (!verify.ok) {
        const summary = verify.blockers.map(blocker => `${blocker.kind}: ${blocker.detail}`).join('; ');
        const detail = `agent stopped, tree kept: re-check after the stop failed (${summary}) — retry with xt worktree release --worktree ${pane.worktree} --confirmed-by <actor>`;
        notify(`release stopped, tree kept: ${summary}`, opts.paneId, socketArgs);
        logEvent({
            action: 'stopped-not-removed', pane: opts.paneId, actor, worktree: pane.worktree,
            branch: check.facts.branch, head, detail,
        });
        return { ...base, blockers: verify.blockers, action: 'stopped-not-removed', detail };
    }

    // Everything that can take something out of the tree goes through one helper, so the two
    // paths cannot drift: the lock, the stash, the links, the removal, and the restore of
    // whatever a kept tree still needs (CORE-2842). It also restores on a throw and on an
    // interrupt, which a bare respawn-then-remove sequence did not.
    const removal = removePreparedTree({
        worktree: pane.worktree,
        repoRoot,
        paneId: opts.paneId,
        actor,
        branch: check.facts.branch,
        head,
        xtState: verify.facts.xtState,
        prefix: 'agent stopped, tree kept: ',
        retryHint: `xt worktree release --worktree ${pane.worktree} --confirmed-by <actor>`,
    });
    if (!removal.removed) {
        const reason = removal.detail.replace(/^agent stopped, tree kept: /, '').split(' — retry')[0];
        notify(`release stopped, tree kept: ${reason}`, opts.paneId, socketArgs);
        return { ...base, action: 'stopped-not-removed', detail: removal.detail };
    }

    for (const option of ['@agent_worktree', '@agent_branch', '@agent_bead']) {
        tmux(['set-option', '-p', '-u', '-t', opts.paneId, option], socketArgs);
    }

    notify(`released ${pane.worktree} (${check.facts.branch ?? 'detached'}); branch kept, .specialists runtime state removed with the tree`, opts.paneId, socketArgs);
    logEvent({
        action: 'released', pane: opts.paneId, actor, worktree: pane.worktree,
        branch: check.facts.branch, head, detail: 'removed; branch kept; .specialists runtime state removed',
    });
    const audit = actor ? `; confirmed by ${actor}` : '';
    return { ...base, action: 'released', detail: `removed ${pane.worktree}; branch ${check.facts.branch ?? '(detached)'} kept${audit}` };
}

export interface ReleaseWorktreeOptions {
    /** The tree to remove. It no longer needs a pane, so a kept tree stays reachable. */
    worktree: string;
    /** Required: with no pane there is no operator to prompt, so the caller names itself. */
    confirmedBy: string;
    dryRun?: boolean;
    procRoot?: string;
    /** Test seam: a path release need not touch tmux. Production clears stale pane options. */
    panePointers?: boolean;
}

/**
 * Release a worktree by path, with no pane and no tmux.
 *
 * This is the retry path CORE-2841 requires: after `respawn-pane -k` the pane runs a fresh
 * agent in the main checkout, so its worktree identity no longer points at a tree that was
 * stopped but kept. The kept tree is still on disk and still registered with git, so the
 * caller names it directly. Every guard is the same as the pane path — the predicate, the
 * HEAD pin, the liveness check (no pane exemption here), the launch links, xt's own state —
 * and only the confirmation differs: a path caller must name itself.
 */
export async function releaseWorktree(opts: ReleaseWorktreeOptions): Promise<ReleaseOutcome> {
    const actor = opts.confirmedBy.trim();
    // git reports a worktree by its real path, so a caller that names a symlinked or relative
    // path must be read the same way; otherwise a valid tree looks unregistered.
    const requested = resolve(opts.worktree);
    let worktree = requested;
    try {
        worktree = realpathSync(requested);
    } catch {
        // Missing path: reported as its own refusal below.
    }
    const refuse = (detail: string, blockers: ReleaseBlocker[] = [], branch?: string): ReleaseOutcome => {
        logEvent({ action: 'refused', actor, worktree, branch, detail });
        return { action: 'refused', paneId: '', worktree, ...(branch ? { branch } : {}), blockers, detail };
    };

    const actorError = validateActorName(actor);
    if (actorError) return refuse(`release refused: ${actorError}`);

    if (!existsSync(worktree) || !statSync(worktree).isDirectory()) {
        return refuse(`no such directory: ${requested}`);
    }

    // The by-path shape of the in-pane case: checkRelease exempts the caller's ancestry from
    // liveness, so without this refusal an agent could remove the tree its own cwd sits in
    // (CORE-2842). Refuse before the tree is locked, stashed or touched.
    if (callerInsideWorktree(worktree, opts.procRoot)) {
        return refuse('this process runs inside the worktree it would release — release this worktree from outside it');
    }

    const repoRoot = mainRootFor(worktree);
    if (!repoRoot) return refuse(`cannot resolve the main checkout for ${worktree}`);

    const check = checkRelease({ worktree, repoRoot, procRoot: opts.procRoot });
    const outcomeBase = {
        paneId: '',
        worktree,
        branch: check.facts.branch ?? undefined,
        blockers: check.blockers,
    };

    if (!check.ok) {
        const summary = check.blockers.map(blocker => `${blocker.kind}: ${blocker.detail}`).join('; ');
        if (check.blockers.some(blocker => blocker.kind === 'not-registered')) {
            const detail = 'not a git worktree — nothing to release';
            logEvent({ action: 'not-a-worktree', actor, worktree, detail });
            return { ...outcomeBase, action: 'not-a-worktree', detail };
        }
        logEvent({ action: 'refused', actor, worktree, branch: check.facts.branch, head: check.facts.head, detail: summary });
        return { ...outcomeBase, action: 'refused', detail: summary };
    }

    const head = check.facts.head ?? headOf(worktree);
    if (!head) return refuse('cannot read HEAD');
    if (opts.dryRun) return { ...outcomeBase, action: 'checked', detail: `ready at ${head.slice(0, 12)}` };

    logEvent({
        action: 'confirmed', actor, worktree, branch: check.facts.branch, head,
        detail: `confirmed by ${actor} outside tmux (by path)`,
    });

    const reconfirm = checkRelease({ worktree, repoRoot, expectHead: head, procRoot: opts.procRoot });
    if (!reconfirm.ok) {
        const summary = reconfirm.blockers.map(blocker => `${blocker.kind}: ${blocker.detail}`).join('; ');
        const detail = `state changed before removal (${summary}); nothing removed`;
        logEvent({ action: 'refused', actor, worktree, branch: check.facts.branch, head, detail });
        return { ...outcomeBase, blockers: reconfirm.blockers, action: 'refused', detail };
    }

    // Same helper as the pane path, so the two releases cannot drift (CORE-2842).
    const removal = removePreparedTree({
        worktree,
        repoRoot,
        paneId: '',
        actor,
        branch: check.facts.branch,
        head,
        xtState: reconfirm.facts.xtState,
        retryHint: `xt worktree release --worktree ${worktree} --confirmed-by <actor>`,
    });
    if (!removal.removed) {
        return { ...outcomeBase, action: 'stopped-not-removed', detail: removal.detail };
    }

    // A pane still carrying the identity of a tree that is gone would point a later release at
    // nothing, so clear it now when this process can name the server (CORE-2842).
    if (opts.panePointers !== false) clearPanePointers(worktree);
    logEvent({
        action: 'released', actor, worktree, branch: check.facts.branch, head,
        detail: 'removed by path; branch kept',
    });
    return {
        ...outcomeBase,
        action: 'released',
        detail: `removed ${worktree}; branch ${check.facts.branch ?? '(detached)'} kept; confirmed by ${actor}`,
    };
}

export interface RemovePreparedTreeOptions {
    worktree: string;
    repoRoot: string;
    /** The pane the release came from; '' for a release by path. */
    paneId: string;
    actor?: string;
    branch: string | null;
    head: string;
    /** Paths the caller's predicate classified as xt's own runtime state. */
    xtState: string[];
    /** Prefix for a refusal detail, e.g. `agent stopped, tree kept: ` on the pane path. */
    prefix?: string;
    /** What the caller does next when the tree is kept. */
    retryHint: string;
    /** Test seams: the removal call, the tracked-link check and the interrupt handlers. */
    /** Only the fields the failure path reads: a test can return a bare refusal. */
    runRemove?(repoRoot: string, worktree: string): { status: number | null; stderr?: string | Buffer | null };
    /** A test's own answer for "does this tree track the link"; real git otherwise. */
    isTracked?(worktree: string, relPath: string): boolean;
    handleSignals?: boolean;
}

export interface RemovePreparedTreeResult {
    removed: boolean;
    detail: string;
    unlinked: number;
    restored: number;
    stateBack: number;
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * Take a confirmed tree out of the world, or leave it whole.
 *
 * Both release paths end here. The order matters: the stash goes aside before the launch
 * links are cut, so a stash that fails leaves the tree untouched; the tree goes with
 * `git worktree remove` and never `--force`; and every exit that is not a removal puts the
 * links and xt's state back, including a throw and an interrupt. A kept tree must keep its
 * agent's session state and its wiring to the main checkout's skills (CORE-2841, CORE-2842).
 *
 * Only one release runs per tree: the lock is taken first, so a concurrent release is
 * refused rather than allowed to share one stash directory.
 */
export function removePreparedTree(opts: RemovePreparedTreeOptions): RemovePreparedTreeResult {
    const prefix = opts.prefix ?? '';
    const log = (action: ReleaseLogFields['action'], detail: string): void => {
        logEvent({
            action, pane: opts.paneId, actor: opts.actor, worktree: opts.worktree,
            branch: opts.branch, head: opts.head, detail,
        });
    };

    const lock = acquireReleaseLock(opts.repoRoot, opts.worktree);
    if (!lock.ok) {
        const detail = `${prefix}${lock.detail} — retry with ${opts.retryHint}`;
        log('stopped-not-removed', detail);
        return { removed: false, detail, unlinked: 0, restored: 0, stateBack: 0 };
    }

    let stash: XtStateStash | undefined;
    let unlinked: UnlinkedLauncherLink[] = [];

    /** Put back everything this attempt took out of the tree. */
    const putBack = (): { restored: number; stateBack: number } => {
        const restored = restoreLauncherLinks(unlinked);
        const stateBack = stash ? restoreXtState(opts.worktree, stash) : 0;
        stash = undefined;
        unlinked = [];
        return { restored, stateBack };
    };

    const kept = (reason: string): RemovePreparedTreeResult => {
        const links = unlinked.length;
        const moved = stash?.moved.length ?? 0;
        const { restored, stateBack } = putBack();
        const linksNote = links > 0 ? `; ${restored}/${links} launch links restored` : '';
        const stateNote = moved > 0 ? `; ${stateBack}/${moved} xt state file(s) restored` : '';
        const detail = `${prefix}${reason}${linksNote}${stateNote} — retry with ${opts.retryHint}`;
        log('stopped-not-removed', detail);
        return { removed: false, detail, unlinked: links, restored, stateBack };
    };

    // An interrupt must not strand the stash: put the tree back, release the lock, then let
    // the signal take its normal course (CORE-2842).
    const handlers = new Map<NodeJS.Signals, () => void>();
    let interrupted = false;
    if (opts.handleSignals !== false) {
        for (const signal of ['SIGINT', 'SIGTERM'] as const) {
            const handler = (): void => {
                if (!interrupted) {
                    interrupted = true;
                    putBack();
                    dropReleaseLock(lock.lock);
                }
                // Re-raise with the default disposition for this handler alone: other modules'
                // SIGINT/SIGTERM cleanup keeps running, and the timer (deliberately not
                // unref'd) still guarantees exit 128+n when a host swallows the signal
                // (CORE-2842).
                process.removeListener(signal, handler);
                setTimeout(() => process.exit(128 + (signal === 'SIGINT' ? 2 : 15)), 100);
                process.kill(process.pid, signal);
            };
            handlers.set(signal, handler);
            process.on(signal, handler);
        }
    }

    try {
        try {
            stash = stashXtState(opts.worktree, opts.repoRoot, opts.xtState);
        } catch (error) {
            return kept(`xt state could not be stashed (${messageOf(error)}); nothing was removed`);
        }

        // Unlink only the launcher's own links, re-verified now, and say so: an operator who
        // looks after a failed removal must know the tree is no longer wired to the main
        // checkout's skills. A link the tree TRACKS is left alone: the removal deletes it inside
        // the tree and never touches the main checkout's directory, while unlinking it leaves a
        // pending deletion that the never-forced removal refuses — a deadlock for every repo that
        // commits `.specialists/<name>` (one market-data worktree, rev 2220, hit exactly this).
        const isTracked = opts.isTracked ?? trackedInWorktree;
        for (const name of launcherLinks(opts.worktree, opts.repoRoot)) {
            const linkPath = join(opts.worktree, '.specialists', name);
            if (isTracked(opts.worktree, join('.specialists', name))) continue;
            try {
                // Remembered so a failed removal can put the tree back the way it was.
                const target = readlinkSync(linkPath);
                unlinkSync(linkPath);
                unlinked.push({ linkPath, target });
                log('released', `unlinked ${linkPath}`);
            } catch (error) {
                log('failed', `could not unlink ${linkPath}: ${messageOf(error)}`);
            }
        }

        // Never forced: if git still sees something, the tree stays and the operator keeps the
        // work. A throw from the call is treated like a refusal.
        let remove: { status: number | null; stderr?: string | Buffer | null };
        try {
            remove = (opts.runRemove ?? runGitRemove)(opts.repoRoot, opts.worktree);
        } catch (error) {
            return kept(`git worktree remove did not run (${messageOf(error).replace(/\n/g, ' ')})`);
        }
        if (remove.status !== 0) {
            const reason = String(remove.stderr ?? '').trim() || 'unknown error';
            return kept(`git worktree remove refused (${reason.replace(/\n/g, ' ')})`);
        }

        const links = unlinked.length;
        if (stash) dropXtStateStash(stash);
        stash = undefined;
        unlinked = [];
        return { removed: true, detail: 'removed; branch kept', unlinked: links, restored: 0, stateBack: 0 };
    } finally {
        // A signal that arrived while the synchronous removal blocked is delivered only on the
        // next event-loop turn. Removing these listeners here would swallow it and let a
        // half-done release look complete, so they stay one more turn (CORE-2842).
        for (const [signal, handler] of handlers) {
            setImmediate(() => process.removeListener(signal, handler));
        }
        dropReleaseLock(lock.lock);
    }
}

/**
 * Clear the agent options of any pane that still points at a tree this process removed by
 * path. Read-only when no server is named, so a path release from a plain shell stays tmux
 * free (CORE-2842).
 */
export interface PanePointerOptions {
    /** Test seam: run one tmux command instead of spawning it. */
    run?(args: string[], socketArgs: string[]): { ok: boolean; out: string; err: string };
}

/**
 * The server a path release talks to when it clears a stale pane: `$TMUX` when this process is
 * a tmux client, else the recorded socket. Null means no server is named, so nothing is touched.
 */
export function panePointerServer(env: NodeJS.ProcessEnv = process.env): { socketArgs: string[] } | null {
    if (tmuxClientSocket(env)) return { socketArgs: [] };
    const recorded = (env[XTRM_SESSION_SOCKET_VAR] ?? '').trim();
    return recorded ? { socketArgs: ['-S', recorded] } : null;
}

export function clearPanePointers(worktree: string, opts: PanePointerOptions = {}): number {
    const server = panePointerServer();
    if (!server) return 0;
    const socketArgs = server.socketArgs;
    const run = opts.run ?? tmux;
    const listed = run(['list-panes', '-a', '-F', `#{q:pane_id}${TMUX_FIELD_SEP}#{q:@agent_worktree}`], socketArgs);
    if (!listed.ok) return 0;
    let cleared = 0;
    for (const line of listed.out.split('\n')) {
        if (line.trim() === '') continue;
        const { fields, ok } = splitTmuxFields(line);
        const [paneId, target] = fields;
        // Only an exact match is cleared: a stale option that names a different tree is that
        // tree's business, and rewriting it would hand one release another release's pane.
        if (!ok || !paneId || (target ?? '').trim() !== worktree) continue;
        for (const option of ['@agent_worktree', '@agent_branch', '@agent_bead']) {
            run(['set-option', '-p', '-u', '-t', paneId, option], socketArgs);
        }
        cleared += 1;
        logEvent({
            action: 'released', pane: paneId, worktree,
            detail: 'unset the pane options that pointed at the removed tree',
        });
    }
    return cleared;
}

export interface UnlinkedLauncherLink {
    linkPath: string;
    target: string;
}

/**
 * Undo the unlink when the removal still fails: a tree that stays must stay wired to the
 * main checkout's skills. Returns how many links were recreated.
 */
export function restoreLauncherLinks(unlinked: UnlinkedLauncherLink[]): number {
    let restored = 0;
    for (const { linkPath, target } of unlinked) {
        try {
            if (!existsSync(linkPath) && lstatSync(dirname(linkPath)).isDirectory()) {
                symlinkSync(target, linkPath);
                restored += 1;
            }
        } catch {
            // A link that cannot be restored is reported by the caller; the tree is intact.
        }
    }
    return restored;
}

/** The prefix checkbox, before anything is written. */
function existingPrefixXBinding(): string | null {
    const result = tmux(['list-keys', '-T', 'prefix', 'X']);
    if (!result.ok) return null;
    return result.out;
}

export interface InstallKeybindingResult {
    snippetPath: string;
    tmuxConfPath: string;
    written: string[];
    messages: string[];
}

/**
 * Write the managed snippet and make ~/.tmux.conf source it.
 *
 * Refuses when prefix X is already bound to something else: silently replacing a binding
 * the operator wrote would be worse than not installing.
 */
export async function installKeybinding(opts: { dryRun: boolean; yes: boolean }): Promise<InstallKeybindingResult> {
    const paths = keybindingPaths();
    const snippet = renderKeybindingSnippet();
    const written: string[] = [];
    const messages: string[] = [];

    const existing = existingPrefixXBinding();
    if (existing && existing.trim() && !existing.includes('worktree release')) {
        throw new Error(`prefix X is already bound: ${existing.split('\n')[0]}`);
    }
    if (existing && existing.includes('worktree release') && !opts.dryRun) {
        messages.push('prefix X already bound to xt worktree release — rewriting the snippet only');
    }

    if (opts.dryRun) return { snippetPath: paths.snippetPath, tmuxConfPath: paths.tmuxConfPath, written: [], messages: [snippet] };

    if (!opts.yes) {
        const { confirmDestructiveAction } = await import('../utils/confirmation.js');
        const proceed = await confirmDestructiveAction({
            yes: false,
            message: `Write ${paths.snippetPath} and add its source line to ${paths.tmuxConfPath}?`,
            initial: false,
        });
        if (!proceed) {
            messages.push('cancelled — nothing written');
            return { snippetPath: paths.snippetPath, tmuxConfPath: paths.tmuxConfPath, written, messages };
        }
    }

    mkdirSync(dirname(paths.snippetPath), { recursive: true, mode: 0o755 });
    writeFileSync(paths.snippetPath, snippet, 'utf8');
    chmodSync(paths.snippetPath, 0o644);
    written.push(paths.snippetPath);

    const tmuxConf = readTextIfExists(paths.tmuxConfPath);
    if (tmuxConf === null) {
        writeFileSync(paths.tmuxConfPath, `${TMUX_SOURCE_MARKER}\n${sourceLine(paths)}\n`, 'utf8');
        chmodSync(paths.tmuxConfPath, 0o644);
        written.push(paths.tmuxConfPath);
    } else if (!configSourcesSnippet(tmuxConf, paths)) {
        const separator = tmuxConf.endsWith('\n') || tmuxConf.length === 0 ? '' : '\n';
        writeFileSync(paths.tmuxConfPath, `${tmuxConf}${separator}\n${TMUX_SOURCE_MARKER}\n${sourceLine(paths)}\n`, 'utf8');
        written.push(paths.tmuxConfPath);
    } else {
        messages.push(`${paths.tmuxConfPath} already sources the snippet`);
    }

    if (process.env.TMUX) {
        const loaded = tmux(['source-file', paths.snippetPath]);
        messages.push(loaded.ok ? 'snippet loaded into the running server' : `source-file failed: ${loaded.err}`);
    } else {
        messages.push('not inside tmux — the snippet loads with the next server start');
    }

    return { snippetPath: paths.snippetPath, tmuxConfPath: paths.tmuxConfPath, written, messages };
}

/** Probe whether `xt` resolves inside tmux's own environment. */
function xtOnTmuxPath(): boolean | null {
    let dir: string;
    try {
        dir = mkdtempSync(join(tmpdir(), 'xt-tmux-path-'));
    } catch {
        return null;
    }
    const probe = join(dir, 'value');
    const run = tmux(['run-shell', '-b', `command -v xt > ${shellQuote(probe)} 2>/dev/null || echo MISSING > ${shellQuote(probe)}`]);
    if (!run.ok) return null;

    const deadline = Date.now() + 1_500;
    while (Date.now() < deadline) {
        if (existsSync(probe)) {
            const value = (readTextIfExists(probe) ?? '').trim();
            const found = value.length > 0 && value !== 'MISSING';
            try {
                rmSync(dir, { recursive: true, force: true });
            } catch {
                // best effort
            }
            return found;
        }
        sleep(100);
    }
    try {
        rmSync(dir, { recursive: true, force: true });
    } catch {
        // best effort
    }
    return null;
}

export function gatherKeybindingProbes(): KeybindingProbe[] {
    const paths = keybindingPaths();
    const snippet = readTextIfExists(paths.snippetPath);
    const tmuxConf = readTextIfExists(paths.tmuxConfPath);
    const binding = process.env.TMUX ? existingPrefixXBinding() : null;

    return keybindingProbes({
        snippetExists: snippet !== null,
        snippetHasBinding: Boolean(snippet && snippet.includes('bind X') && snippet.includes('worktree release')),
        tmuxConfExists: tmuxConf !== null,
        tmuxConfSources: tmuxConf !== null && configSourcesSnippet(tmuxConf, paths),
        binding,
        xtOnPath: process.env.TMUX ? xtOnTmuxPath() : null,
    });
}

