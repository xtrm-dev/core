// Placement rule for a launch (CORE-2776, CORE-2802; docs/tmux-placement.md).
//
// The target session of a launch is resolved in one order: the explicit --session flag,
// the caller's own session taken from its identity, the configured default session in
// ~/.xtrm/config/launch.json, and a new session only as a last resort, announced on
// stderr. The caller's identity is not only $TMUX: a process without $TMUX (a dispatched
// agent, an in-process specialist, the app) still names its session through its pane id
// or the launcher's exports.
//
// Every probe is bound to the socket the identity came from (CORE-2802 review). A pane id
// or a session id is only unique per tmux server, so resolving `%0` against whichever
// server tmux would pick by default can land a launch in a stranger's session. The socket
// is `$TMUX`'s first field, else the socket the launcher recorded in
// `XTRM_SESSION_SOCKET`; when neither is known the identity is not trusted at all and the
// launcher says so. A recorded socket that no server answers on is dropped rather than
// used: `tmux -S <dead path> new-session` would start a second, invisible server there.
// The binding is part of the resolution result (`ResolvedPlacement.socketArgs`), so every
// later call for that seat uses the socket the decision was made on.
import os from 'node:os';
import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { TMUX_FIELD_SEP, splitTmuxFields, tmuxField } from '../core/tmux-format.js';

export type PlacementKind = 'current' | 'session' | 'window' | 'named-window' | 'pane' | 'workers' | 'refused';

/**
 * The workers-window listing (CORE-2811): '|' and not a TAB, because tmux rewrites a
 * control character inside a format argument to '_'. Every field is quoted because a
 * window name may contain the separator, and this listing is matched on the name.
 */
export const WINDOWS_LISTING_FORMAT = [tmuxField('window_id'), tmuxField('window_name'), tmuxField('window_panes')].join(TMUX_FIELD_SEP);

/**
 * The one refusal a `--window` launch can give (CORE-2802): pi, claude and codex all resolve
 * the target session with `resolvePlacement`, so the message is stated once and cannot drift
 * between runtimes.
 */
export const WINDOW_REQUIRES_SESSION =
    '--window requires a tmux session: run inside tmux, launch from an agent whose session is known, or set "session" in the launch config';

/**
 * The refusal a `--pane` launch can give (CORE-2826 review). A bare window name means a
 * window of a session, and with no session to place it in the launch has no target: creating
 * a new session instead would be the silent substitution this issue removed for
 * `<session>:<window>`. Stated once, with a stable reason code, because pi, claude and codex
 * all resolve their placement here.
 */
export const PANE_TARGET_REQUIRES_SESSION =
    '--pane requires a tmux session: pass <session>:<window>, or set "session" in the launch config';
export const PANE_TARGET_REQUIRES_SESSION_CODE = 'pane_target_requires_session';

/**
 * The refusal a `--workers` launch can give (CORE-2826 review). The workers window is a
 * window of a session, so with no session resolved there is nothing to place — the same
 * substitution, and the same reason, as a bare `--pane <window>`.
 */
export const WORKERS_REQUIRES_SESSION =
    '--workers requires a tmux session: run inside tmux, launch from an agent whose session is known, or set "session" in the launch config';
export const WORKERS_REQUIRES_SESSION_CODE = 'workers_requires_session';

/**
 * The refusal a `--window-name` launch can give (CORE-2843). A named window is a window of a
 * session, so with no session resolved there is nothing to join or create.
 */
export const WINDOW_NAME_REQUIRES_SESSION =
    '--window-name requires a tmux session: run inside tmux, launch from an agent whose session is known, or set "session" in the launch config';
export const WINDOW_NAME_REQUIRES_SESSION_CODE = 'window_name_requires_session';
const WINDOW_REQUIRES_SESSION_CODE = 'window_requires_session';

export interface LaunchPlacementConfig {
    version: 1;
    session?: string;
    workersMaxPanes: number;
    /** Whether an interactive launch switches the client to the placed pane (default true). */
    follow?: boolean;
    placement: Record<string, string>;
}

export interface PlacementOptions {
    role?: string;
    pane?: string;
    workers?: boolean;
    window?: boolean;
    windowName?: string;
    session?: string;
    layout?: string;
    newSession?: boolean;
    /** Explicit `--no-follow` opt-out; undefined keeps the config default. */
    follow?: boolean;
    insideTmux: boolean;
}

export interface ResolvedPlacement {
    kind: PlacementKind;
    session?: string;
    target?: string;
    windowName?: string;
    layout?: string;
    maxPanes: number;
    existingWindow?: boolean;
    /** Whether an interactive targeted launch may switch the client to the placed pane. */
    follow: boolean;
    /**
     * `-S <socket>` of the server this decision was made on (CORE-2802 review). Every call
     * for this seat must use it: the create verb, the pane options, the identity publish,
     * the layout and — above all — the failure cleanup. Empty means the default server.
     */
    socketArgs: string[];
    /**
     * Set only when the requested placement cannot be made at all (CORE-2826 review). The
     * launcher stops on it before it provisions anything, so a refusal costs no side effect.
     */
    refusal?: PlacementRefusal;
}

export interface PlacementRefusal {
    /** Stable snake_case code for the --json outcome; never a rendered message. */
    reasonCode: string;
    /** One line for the operator, the same one every runtime prints. */
    message: string;
    /**
     * The resource the refused flag asked for, so the outcome names it. A refused
     * `--workers` asked for a window in a session it cannot find, not a pane.
     */
    placement: 'session' | 'window' | 'pane';
}

export interface PlacementDeps {
    home?: string;
    readFile?: (file: string) => string;
    exists?: (file: string) => boolean;
    tmux?: (args: string[]) => { status: number | null; stdout?: string; stderr?: string };
    /**
     * CORE-2802: the environment that carries the caller's tmux identity. It defaults to
     * process.env; pass `env: {}` to state that the caller has no identity at all, so a
     * test never depends on the host it runs on.
     */
    env?: NodeJS.ProcessEnv;
}

const DEFAULT_MAX_PANES = 4;
const CONFIG_ENV = 'XTRM_LAUNCH_CONFIG';
/** CORE-2802: the tmux socket the recorded identity belongs to (set by the launcher). */
export const TMUX_SOCKET_ENV = 'XTRM_SESSION_SOCKET';
const PLACEMENT_VALUES = new Set(['workers', 'window', 'session', 'current']);
const LAYOUT_RE = /^[a-z][a-z0-9-]*$/;
/** An exact tmux session id (`$N`): the only form a probe result is trusted in. */
const SESSION_ID_RE = /^\$\d+$/;
/** A caller-supplied or inherited tmux target this module is willing to hand to tmux. */
const TARGET_RE = /^[A-Za-z0-9_.%$-]+$/;
const PANE_ID_RE = /^%\d+$/;
/**
 * The caller's own session, in identity order: what the launcher exported at launch,
 * then the dispatcher relation it recorded (CORE-2801). Every name already exists; the
 * dispatcher's pane (XTRM_PARENT_PANE_ID) is the one that survives when a worker shell
 * keeps no session of its own.
 */
const CALLER_SESSION_ENV = ['XTRM_SESSION_ID', 'XTRM_SESSION_NAME', 'XTRM_PARENT_SESSION_ID', 'XTRM_PARENT_PANE_ID'] as const;

export function launchConfigPath(home = os.homedir()): string {
    return process.env[CONFIG_ENV] || path.join(home, '.xtrm', 'config', 'launch.json');
}

function invalid(file: string, detail: string): never {
    throw new Error(`invalid launch config ${file}: ${detail}`);
}

export function parseLaunchPlacementConfig(raw: unknown, file = '<launch.json>'): LaunchPlacementConfig {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid(file, 'expected an object');
    const value = raw as Record<string, unknown>;
    if (value.version !== 1) invalid(file, 'version must be 1');
    const max = value.workersMaxPanes === undefined ? DEFAULT_MAX_PANES : value.workersMaxPanes;
    if (!Number.isInteger(max) || (max as number) < 1) invalid(file, 'workersMaxPanes must be a positive integer');
    if (value.session !== undefined && (typeof value.session !== 'string' || !value.session.trim())) invalid(file, 'session must be a non-empty string');
    if (value.follow !== undefined && typeof value.follow !== 'boolean') invalid(file, 'follow must be a boolean');
    if (!value.placement || typeof value.placement !== 'object' || Array.isArray(value.placement)) invalid(file, 'placement must be an object');
    const placement: Record<string, string> = {};
    for (const [role, rawValue] of Object.entries(value.placement as Record<string, unknown>)) {
        if (typeof rawValue !== 'string' || !rawValue.trim()) invalid(file, `placement.${role} must be a non-empty string`);
        const selected = rawValue.trim();
        const isPane = selected.startsWith('pane:');
        const isNamedWindow = selected.startsWith('window:');
        if (!PLACEMENT_VALUES.has(selected) && !isPane && !isNamedWindow) invalid(file, `placement.${role} has unsupported value '${selected}'`);
        if (isPane && !selected.slice(5).trim()) invalid(file, `placement.${role} pane target is empty`);
        if (isNamedWindow && !selected.slice(7).trim()) invalid(file, `placement.${role} window name is empty`);
        placement[role] = selected;
    }
    return {
        version: 1,
        session: typeof value.session === 'string' ? value.session.trim() : undefined,
        workersMaxPanes: max as number,
        follow: value.follow as boolean | undefined,
        placement,
    };
}

export function loadLaunchPlacementConfig(deps: PlacementDeps = {}): LaunchPlacementConfig | null {
    const file = launchConfigPath(deps.home);
    const exists = deps.exists ?? existsSync;
    if (!exists(file)) return null;
    const read = deps.readFile ?? ((p: string) => readFileSync(p, 'utf8'));
    let parsed: unknown;
    try {
        parsed = JSON.parse(read(file));
    } catch (error) {
        throw new Error(`invalid launch config ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return parseLaunchPlacementConfig(parsed, file);
}

/**
 * The socket a `$TMUX` value names (its first comma-separated field) (CORE-2802 review).
 * No socket is inferred from the uid or the system default: an inferred socket would be
 * exactly the guess that lets a private server's `%0` collide with the default one's.
 *
 * Exported because a release resolves its server by the same rule and the two decisions
 * must move together (CORE-2839); only the failure semantics differ.
 */
export function tmuxClientSocket(env: NodeJS.ProcessEnv): string | undefined {
    const [socket] = (env.TMUX ?? '').trim().split(',');
    return socket || undefined;
}

/**
 * A probe that cannot answer in this window is not a live server (CORE-2840 review):
 * without a bound, a wedged server hangs the caller instead of refusing it.
 */
export const SOCKET_PROBE_TIMEOUT_MS = 15_000;

export type SocketProbe = 'alive' | 'dead' | 'timeout';

/**
 * Ask one question of one socket: does a server answer there, and did it answer at all?
 * Three verdicts, not two, because a timeout is a refusal the release path must report and
 * a dead path is a fallback the launch path may drop (CORE-2839).
 */
export function probeSocket(socket: string, deps: PlacementDeps = {}, timeoutMs = SOCKET_PROBE_TIMEOUT_MS): SocketProbe {
    const result = tmuxRun(['-S', socket, 'display-message', '-p', '#{pid}'], deps, timeoutMs);
    if ((result as { error?: { code?: string } }).error?.code === 'ETIMEDOUT') return 'timeout';
    if (result.status !== 0) return 'dead';
    return (result.stdout ?? '').trim() ? 'alive' : 'dead';
}

/** Whether a server answers at this socket path. One question, so a dead path is never
 * mistaken for a live server by either caller of the shared policy; a timeout is not a
 * live server either. */
export function socketAnswers(socket: string, deps: PlacementDeps = {}): boolean {
    return probeSocket(socket, deps) === 'alive';
}

/** One tmux call with the argv the binary receives, so `-S` is visible to every caller. */
function tmuxRun(args: string[], deps: PlacementDeps, timeoutMs?: number): { status: number | null; stdout?: string; stderr?: string } {
    const run = deps.tmux
        ?? ((argv: string[]) => spawnSync('tmux', argv, {
            encoding: 'utf8', stdio: 'pipe',
            ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
        }));
    try {
        return run(args) ?? { status: null };
    } catch {
        // A missing server or binary is an absent answer, never a failed launch decision.
        return { status: null };
    }
}

function tmuxCall(socketArgs: string[], args: string[], deps: PlacementDeps): string {
    const result = tmuxRun([...socketArgs, ...args], deps);
    if (result.status !== 0) return '';
    return (result.stdout ?? '').trim();
}

/** The socket binding a launch resolved, and the stale socket it had to drop. */
export interface SocketBinding {
    /** `-S <socket>` for every tmux call of this launch; empty when it may use the default server. */
    args: string[];
    /** A recorded socket that no server answered on: dropped for this launch, said so on stderr. */
    stale?: string;
}

/**
 * Bind a launch to the tmux server its identity belongs to (CORE-2802 review). `$TMUX` is
 * a live client, so its socket is live by definition. `XTRM_SESSION_SOCKET` is only a
 * record, so it is confirmed first: a dead path would either abort the launch or — for
 * `new-session` — start a second server at that path, invisible to the caller and to the
 * operator. A recorded socket that does not answer is dropped with one note.
 */
export function resolveSocketBinding(deps: PlacementDeps = {}, announce = true): SocketBinding {
    const env = deps.env ?? process.env;
    const client = tmuxClientSocket(env);
    if (client) return { args: ['-S', client] };
    const recorded = (env[TMUX_SOCKET_ENV] ?? '').trim();
    if (!recorded) return { args: [] };
    if (socketAnswers(recorded, deps)) return { args: ['-S', recorded] };
    if (announce) {
        process.stderr.write(`warning: ${recorded} is recorded as this seat's tmux server, but nothing answers there; creating on the default server\n`);
    }
    return { args: [], stale: recorded };
}

/**
 * The session id of one tmux target, or undefined when the target is unsafe, absent or
 * gone. A value that no longer resolves (a recycled pane id, a closed session) is not
 * an identity: the caller falls through to the next source.
 */
function sessionIdOf(target: string | undefined, socketArgs: string[], deps: PlacementDeps): string | undefined {
    if (target !== undefined && !TARGET_RE.test(target)) return undefined;
    const args = target === undefined
        ? ['display-message', '-p', '#{session_id}']
        : ['display-message', '-p', '-t', target, '#{session_id}'];
    const id = tmuxCall(socketArgs, args, deps);
    return SESSION_ID_RE.test(id) ? id : undefined;
}

/**
 * The tmux session the caller belongs to (CORE-2802). `$TMUX` alone is not enough: a
 * dispatched agent, an in-process specialist and the app can lack it while their pane
 * id or their exported identity still names the session they live in.
 *
 * Order: the caller's own pane (which works without `$TMUX`), the current session of the
 * tmux server the caller talks to, then the identity the launcher exported. Every source
 * is validated against the live server, so a stale variable never places a launch.
 */
function callerSessionOn(socket: SocketBinding, deps: PlacementDeps, announce: boolean): string | undefined {
    const env = deps.env ?? process.env;
    if (socket.args.length === 0) {
        // A pane id or an exported id names a session on one server only. Without the socket
        // that id came from, confirming it would confirm whichever server tmux defaults to,
        // so the identity is not trusted and the reason is announced (CORE-2802 review).
        // After a dropped stale socket the reason is already on stderr, so it is said once.
        const claim = [env.TMUX_PANE, ...CALLER_SESSION_ENV.map(key => env[key])]
            .map(value => (value ?? '').trim())
            .find(Boolean);
        if (claim && announce) {
            process.stderr.write(`warning: ${claim} names a tmux session, but the server it belongs to is unknown; not placing this launch in it (set $TMUX or ${TMUX_SOCKET_ENV})\n`);
        }
        return undefined;
    }
    const paneId = (env.TMUX_PANE ?? '').trim();
    if (PANE_ID_RE.test(paneId)) {
        const fromPane = sessionIdOf(paneId, socket.args, deps);
        if (fromPane) return fromPane;
    }
    if (env.TMUX) {
        const live = sessionIdOf(undefined, socket.args, deps);
        if (live) return live;
    }
    for (const key of CALLER_SESSION_ENV) {
        const value = (env[key] ?? '').trim();
        if (!value) continue;
        const resolved = sessionIdOf(value, socket.args, deps);
        if (resolved) return resolved;
    }
    return undefined;
}

/**
 * The last resort (CORE-2802). When a flag or a role rule asked for a session and none
 * resolved, the fallback is announced. A plain launch that asked for nothing keeps its
 * silent new session: outside tmux that session is the product, not a fallback.
 */
function newSessionPlacement(session: string | undefined, maxPanes: number, socketArgs: string[], announce = true, follow = true): ResolvedPlacement {
    if (announce) process.stderr.write('warning: no tmux session to place this launch in; launching a new session instead\n');
    return { kind: 'session', session, maxPanes, follow, socketArgs };
}

function resolvePaneTarget(target: string, session: string | undefined, deps: PlacementDeps): string {
    if (/^%\d+$/.test(target)) return target;
    if (target.includes(':') || !session) return target;
    return `${session}:${target}`;
}

/**
 * The session a `<session>:<window>` pane target names (CORE-2826), or undefined when the
 * target names no session of its own (`%7`, a bare window name). tmux target syntax puts the
 * session before the first `:`; the part must also be a target this module hands to tmux.
 */
function paneTargetSession(target: string): string | undefined {
    if (!target.includes(':')) return undefined;
    const [session] = target.split(':');
    return session && TARGET_RE.test(session) ? session : undefined;
}

/** The socket path tmux derives from a socket directory: `<dir>/tmux-<uid>/default`. */
function tmuxSocketPath(socketDir: string): string {
    return path.join(socketDir, `tmux-${process.getuid?.() ?? -1}`, 'default');
}

/**
 * The socket of the server a launch uses when it carries no `-S` (CORE-2837): the default
 * server of `$TMUX_TMPDIR`, else of `$TMPDIR`, else of `/tmp` — the directory tmux derives
 * it from. A refusal names this path, so a socket mismatch is visible instead of the bare
 * phrase "the default tmux server".
 */
export function defaultTmuxSocketPath(env: NodeJS.ProcessEnv = process.env): string {
    const dir = (env.TMUX_TMPDIR ?? '').trim() || (env.TMPDIR ?? '').trim() || '/tmp';
    return tmuxSocketPath(dir);
}

/** The socket this placement is bound to, as a path for a refusal message. */
function boundSocketPath(placement: ResolvedPlacement, env: NodeJS.ProcessEnv): string {
    const socket = placement.socketArgs[0] === '-S' ? placement.socketArgs[1] : undefined;
    return socket ?? defaultTmuxSocketPath(env);
}

/**
 * The sockets the target may live on when this launch is bound elsewhere (CORE-2837): the
 * default server this environment resolves and the one of `/tmp`. Only read to explain a
 * target the bound server does not hold; a placement never moves to them.
 */
function otherSocketPaths(bound: string, env: NodeJS.ProcessEnv): string[] {
    const candidates = [defaultTmuxSocketPath(env), tmuxSocketPath('/tmp')];
    return [...new Set(candidates)].filter(socket => socket !== bound);
}

/** The socket of a server that does hold this target, or undefined when none does. */
function targetSocketElsewhere(target: string, sockets: string[], deps: PlacementDeps): string | undefined {
    for (const socket of sockets) {
        const probe = tmuxRun(['-S', socket, 'list-panes', '-t', target, '-F', '#{pane_id}'], deps);
        if (probe.status === 0 && (probe.stdout ?? '').trim()) return socket;
    }
    return undefined;
}

/**
 * The refusal for a target the bound server says it cannot find. A target another server
 * holds is a socket mismatch rather than an absent target: the refusal names the socket
 * this launch checked and the one that holds the target, so an `XTRM_SESSION_SOCKET` or
 * `TMUX_TMPDIR` that points at another server is visible (CORE-2837).
 */
function missingTargetRefusal(placement: ResolvedPlacement, target: string, deps: PlacementDeps): string {
    const env = deps.env ?? process.env;
    const socket = boundSocketPath(placement, env);
    const found = targetSocketElsewhere(target, otherSocketPaths(socket, env), deps);
    if (found) {
        return `tmux target '${target}' is not on the socket this launch is bound to (${socket}); it is on the tmux server at ${found}; nothing was created; check ${TMUX_SOCKET_ENV} and TMUX_TMPDIR`;
    }
    return `tmux target '${target}' does not exist on the tmux server at ${socket}; nothing was created`;
}

/**
 * Why this placement cannot be created, or null when its target exists (CORE-2827).
 *
 * A placement that names a session, window or pane is only creatable when that target is
 * still on the server the launch is bound to. Discovering that at the create verb costs
 * the worktree and branch the launch already made; this probe runs before either exists,
 * so an unsupported target is refused with nothing to roll back. A new session needs no
 * probe: the launcher suffixes its name until it is free.
 */
export function placementTargetRefusal(placement: ResolvedPlacement, deps: PlacementDeps = {}): string | null {
    if (placement.kind === 'pane' && placement.target) {
        const target = placement.target;
        const server = `the tmux server at ${boundSocketPath(placement, deps.env ?? process.env)}`;
        const probe = tmuxRun([...placement.socketArgs, 'list-panes', '-t', target, '-F', '#{pane_id}'], deps);
        if (probe.status !== 0) {
            const detail = (probe.stderr ?? '').trim().split('\n')[0] ?? '';
            // tmux answers a missing session, window or pane with its own wording, and that
            // wording is the only evidence the target is gone rather than unreachable
            // (CORE-2827 review). An absent server, a transient error or a missing binary
            // answers nothing, so it gets a distinct reason and never claims the target is
            // missing.
            if (/can't find (session|window|pane)|no such (session|window|pane)/i.test(detail)) {
                return missingTargetRefusal(placement, target, deps);
            }
            return `could not inspect tmux target '${target}' on ${server}${detail ? `: ${detail}` : ''}; nothing was created`;
        }
        if (!(probe.stdout ?? '').trim()) {
            return missingTargetRefusal(placement, target, deps);
        }
    }
    // Only an explicit pane target is probed here. A window or workers placement resolves its
    // session from the caller's identity, which the placement rule has already verified on the
    // same socket; a create that still fails there is taken back by the launcher's rollback
    // (CORE-2827), so an unreliable probe never refuses a launch that would have worked.
    return null;
}

/**
 * Window-group membership without building a regex from a caller-supplied name
 * (CORE-2843 review: `new RegExp(baseName)` is a ReDoS-shaped construct even when
 * escaped). `<base>` belongs to the group, and so does `<base>-<digits>`.
 */
function windowGroupMembership(baseName: string, name: string): { member: boolean; index: number } {
    if (name === baseName) return { member: true, index: 1 };
    const prefix = `${baseName}-`;
    if (!name.startsWith(prefix)) return { member: false, index: 0 };
    const digits = name.slice(prefix.length);
    if (!/^[0-9]+$/.test(digits)) return { member: false, index: 0 };
    return { member: true, index: Number(digits) };
}

/**
 * A family of windows that the launch treats as one pool (CORE-2811, CORE-2843): `<base>`
 * first, then `<base>-2`, `<base>-3`, … The first window with capacity takes the pane;
 * otherwise the next numbered sibling is created.
 */
function windowGroupTarget(
    session: string | undefined,
    baseName: string,
    maxPanes: number,
    socketArgs: string[],
    deps: PlacementDeps,
): { target: string; name: string } | null {
    if (!session) return null;
    const listing = tmuxCall(socketArgs, ['list-windows', '-t', session, '-F', WINDOWS_LISTING_FORMAT], deps);
    const windows = listing.split(/\r?\n/)
        .map(line => splitTmuxFields(line))
        .filter(row => row.ok && row.fields.length === 3)
        .map(row => row.fields as [string, string, string]);
    let highest = 0;
    let hasWindow = false;
    for (const [id, name, count] of windows) {
        const { member, index } = windowGroupMembership(baseName, name);
        if (!member) continue;
        hasWindow = true;
        highest = Math.max(highest, index);
        if (Number(count) < maxPanes) return { target: id, name };
    }
    return { target: `${session}:`, name: hasWindow ? `${baseName}-${highest + 1}` : baseName };
}

function workersTarget(session: string | undefined, maxPanes: number, socketArgs: string[], deps: PlacementDeps) {
    return windowGroupTarget(session, 'workers', maxPanes, socketArgs, deps);
}

export function resolvePlacement(options: PlacementOptions, deps: PlacementDeps = {}): ResolvedPlacement {
    const config = loadLaunchPlacementConfig(deps);
    const explicit = options.pane
        ? `pane:${options.pane}`
        : options.workers
            ? 'workers'
            : options.window
                ? 'window'
                : options.windowName
                    ? `window:${options.windowName}`
                    : options.newSession
                        ? 'session'
                        : undefined;
    const configured = !explicit && options.role
        ? config?.placement[options.role] ?? config?.placement.default
        : !explicit ? config?.placement.default : undefined;
    const selected = explicit ?? configured;
    const maxPanes = config?.workersMaxPanes ?? DEFAULT_MAX_PANES;
    const follow = options.follow ?? config?.follow ?? true;
    // CORE-2802: one placement-session order. The flag is explicit intent, the caller's own
    // session is where a dispatched agent belongs, and the configured session is the
    // project default. The socket is resolved first, because an id means nothing without
    // the server it belongs to; it is part of the result so the create verb and every call
    // after it use the same server. The caller's session is probed only when two of them are
    // missing, and it stays silent on the plain path: there a new session is the product,
    // so an untrusted identity is not worth a warning on a stream scripts scrape (K1).
    const socket = resolveSocketBinding(deps, Boolean(selected));
    const session = options.session ?? callerSessionOn(socket, deps, Boolean(selected) && !socket.stale) ?? config?.session;
    if (!selected) {
        if (options.insideTmux) return { kind: 'current', session, maxPanes, follow, socketArgs: socket.args };
        return session
            ? { kind: 'window', session, windowName: options.windowName, layout: options.layout, maxPanes, follow, socketArgs: socket.args }
            : newSessionPlacement(session, maxPanes, socket.args, false, follow);
    }
    if (selected === 'current') {
        // 'current' needs the caller's own pane. Without $TMUX it becomes a window of the
        // resolved session, and a new session when there is none.
        if (options.insideTmux) return { kind: 'current', session, maxPanes, follow, socketArgs: socket.args };
        return session
            ? { kind: 'window', session, windowName: options.windowName, layout: options.layout, maxPanes, follow, socketArgs: socket.args }
            : newSessionPlacement(session, maxPanes, socket.args, true, follow);
    }
    if (selected === 'session') return { kind: 'session', session, maxPanes, follow, socketArgs: socket.args };
    if (selected === 'workers') {
        const worker = workersTarget(session, maxPanes, socket.args, deps);
        if (worker) {
            return { kind: 'workers', session, target: worker.target, windowName: worker.name, layout: options.layout ?? 'tiled', maxPanes, existingWindow: worker.target.startsWith('@'), follow, socketArgs: socket.args };
        }
        // `workersTarget` answers null only when there is no session to list windows in. The
        // flag is refused (CORE-2826 review); a configured role rule keeps the announced
        // fallback, because it states a preference rather than a target the caller named.
        if (options.workers) {
            return {
                kind: 'refused',
                maxPanes,
                follow,
                socketArgs: socket.args,
                refusal: { reasonCode: WORKERS_REQUIRES_SESSION_CODE, message: WORKERS_REQUIRES_SESSION, placement: 'window' },
            };
        }
        return newSessionPlacement(session, maxPanes, socket.args, true, follow);
    }
    if (selected === 'window') {
        if (!session) {
            // `--window` names a window of a session, so a launch with none is refused. Announcing
            // a new session here would describe a launch that is then refused for the very reason
            // the announcement gave (CORE-2826 review). A configured rule keeps the announced
            // fallback, as a rule states a preference rather than a target.
            if (options.window) {
                return {
                    kind: 'refused',
                    maxPanes,
                    follow,
                    socketArgs: socket.args,
                    refusal: { reasonCode: WINDOW_REQUIRES_SESSION_CODE, message: WINDOW_REQUIRES_SESSION, placement: 'window' },
                };
            }
            return newSessionPlacement(session, maxPanes, socket.args, true, follow);
        }
        return { kind: 'window', session, windowName: options.windowName, layout: options.layout, maxPanes, follow, socketArgs: socket.args };
    }
    if (selected.startsWith('window:')) {
        // CORE-2843: a named window is a window of the resolved session, created on demand.
        // The name is a pool base like 'workers': `<name>` first, then `<name>-2`, `<name>-3`.
        const baseName = selected.slice(7).trim();
        const named = windowGroupTarget(session, baseName, maxPanes, socket.args, deps);
        if (!named) {
            // The flag names a window of a session and there is none; a role rule keeps the
            // announced fallback, exactly as configured workers/window rules do.
            if (options.windowName) {
                return {
                    kind: 'refused',
                    maxPanes,
                    follow,
                    socketArgs: socket.args,
                    refusal: { reasonCode: WINDOW_NAME_REQUIRES_SESSION_CODE, message: WINDOW_NAME_REQUIRES_SESSION, placement: 'window' },
                };
            }
            return newSessionPlacement(session, maxPanes, socket.args, true, follow);
        }
        return {
            kind: 'named-window',
            session,
            target: named.target,
            windowName: named.name,
            layout: options.layout ?? 'tiled',
            maxPanes,
            existingWindow: named.target.startsWith('@'),
            follow,
            socketArgs: socket.args,
        };
    }
    const target = selected.slice(5);
    // `<session>:<window>` names the session it lands in, exactly as an absolute pane id is
    // its own target (CORE-2826). Without this the flag was silently replaced by a new
    // session whenever the caller had no session of its own, which is the normal case for a
    // non-interactive caller (no $TMUX, no exported identity): the thread app host.
    const targetSession = paneTargetSession(target);
    const placementSession = session ?? targetSession;
    if (!placementSession && !PANE_ID_RE.test(target)) {
        // A bare window name with no session to put it in: there is no target to place, and a
        // new session is not what the flag asked for (CORE-2826 review, finding 1).
        return {
            kind: 'refused',
            maxPanes,
            follow,
            socketArgs: socket.args,
            refusal: { reasonCode: PANE_TARGET_REQUIRES_SESSION_CODE, message: PANE_TARGET_REQUIRES_SESSION, placement: 'pane' },
        };
    }
    return { kind: 'pane', session: placementSession, target: resolvePaneTarget(target, placementSession, deps), layout: options.layout ?? 'tiled', maxPanes, follow, socketArgs: socket.args };
}

export interface PlacementCreateArgs {
    /** The session the launch lands in: the resolved one, the live one, or the new one. */
    targetSession: string;
    /** Window name for a window placement. */
    windowName: string;
    /** Working directory of the new pane. */
    worktreePath: string;
    /** Session name that a last-resort `new-session` creates. */
    newSessionName: string;
}

/**
 * The tmux verb that creates the pane for a resolved placement (CORE-2776, CORE-2802).
 * Pure: the caller supplies the resolved session, so a placement into the caller's own
 * session produces the same arguments whether or not the caller has `$TMUX`. The socket
 * comes from the placement itself, never from a fresh look at the environment: a decision
 * made on one server must be executed on that server.
 */
export function placementCreateArgs(placement: ResolvedPlacement, args: PlacementCreateArgs): string[] {
    if (placement.kind === 'refused') throw new Error(placement.refusal?.message ?? 'placement refused');
    const target = placement.target ?? args.targetSession;
    const socket = placement.socketArgs;
    if (placement.kind === 'pane' || ((placement.kind === 'workers' || placement.kind === 'named-window') && placement.existingWindow)) {
        return [...socket, 'split-window', '-d', '-P', '-F', '#{pane_id}', '-t', target, '-c', args.worktreePath];
    }
    if (placement.kind === 'workers' || placement.kind === 'named-window' || placement.kind === 'window') {
        return [...socket, 'new-window', '-d', '-P', '-F', '#{pane_id}', '-t', `${args.targetSession}:`, '-n', placement.windowName ?? args.windowName, '-c', args.worktreePath];
    }
    return [...socket, 'new-session', '-d', '-s', args.newSessionName, '-c', args.worktreePath];
}

export function validateLayout(layout: string | undefined): void {
    if (layout !== undefined && !LAYOUT_RE.test(layout)) throw new Error(`invalid tmux layout '${layout}'`);
}
