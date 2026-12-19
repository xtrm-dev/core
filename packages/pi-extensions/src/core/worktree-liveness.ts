/**
 * Worktree liveness and removal-command parsing for the Pi Bash guard
 * (CORE-2814).
 *
 * A worktree is live when a process's cwd is inside it, or a tmux pane on any
 * reachable server reports `pane_current_path` or `@agent_worktree` inside it.
 * The plain-ESM twin in `.xtrm/hooks/worktree-liveness.mjs` and the TypeScript
 * implementation in `cli/src/core/worktree-liveness.ts` carry the same
 * algorithm; the Pi package cannot import either, because it ships on its own.
 *
 * Failure policy: an unreadable /proc entry counts as not live and a failed
 * tmux query is a warning, never a block by itself. Nothing here throws.
 */

import { spawnSync } from 'node:child_process';
import type { Dirent } from 'node:fs';
import { appendFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

export interface WorktreeHolder {
    kind: 'process' | 'pane';
    pid: number;
    /** Process command line, or the pane's current command. */
    command: string;
    /** tmux pane id (for example `%12`) when the holder is a pane. */
    pane?: string;
    /** Observed cwd, or the pane path that named this worktree. */
    path: string;
    /** tmux socket the pane was read from. */
    socket?: string;
}

export interface WorktreeLiveness {
    path: string;
    live: boolean;
    holders: WorktreeHolder[];
    /** Detection problems (a tmux server that did not answer). Never a blocker by itself. */
    warnings: string[];
}

export interface PaneRecord {
    paneId: string;
    panePid: number;
    paneCommand: string;
    panePath: string;
    agentWorktree: string;
    socket: string;
}

export interface WorktreeInUseOptions {
    procRoot?: string;
    /** Pre-read process table; when given, /proc is not read again. */
    cwds?: Map<string, number[]>;
    /** Pre-read panes; when given, tmux is not queried. */
    panes?: PaneRecord[];
    /** Explicit tmux sockets. Disables discovery, so tests never touch the live server. */
    tmuxSockets?: string[];
    skipTmux?: boolean;
    /** Total budget for every tmux query; a DoS bound, not a tuning knob. */
    tmuxBudgetMs?: number;
    env?: NodeJS.ProcessEnv;
    uid?: number;
    readCommand?: (pid: number) => string;
    commandTimeoutMs?: number;
    /** Holders whose presence is legitimate (a release's own pane and ancestry). */
    exemptPids?: Iterable<number>;
}

const PANE_FORMAT = ['#{pane_id}', '#{pane_pid}', '#{pane_current_command}', '#{pane_current_path}', '#{@agent_worktree}'].join('\t');

function isInside(child: string, parent: string): boolean {
    return child === parent || child.startsWith(`${parent}${sep}`);
}

function resolvePath(value: string): string {
    return resolve(value);
}


/** Map every readable process cwd on this host. Unreadable entries are skipped. */
export function readProcessCwds(procRoot = '/proc'): Map<string, number[]> {
    const cwds = new Map<string, number[]>();
    let entries: string[];
    try {
        entries = readdirSync(procRoot);
    } catch {
        return cwds;
    }
    for (const entry of entries) {
        if (!/^\d+$/.test(entry)) continue;
        const pid = Number(entry);
        let target: string;
        try {
            target = readlinkSync(join(procRoot, entry, 'cwd'));
        } catch {
            continue;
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

/** Read a process command line for a holder message. Best effort and bounded. */
export function isDirectory(path: string): boolean {
    try {
        return statSync(path).isDirectory();
    } catch {
        return false;
    }
}

export function readProcessCommand(pid: number, procRoot = '/proc'): string {
    try {
        const raw = readFileSync(join(procRoot, String(pid), 'cmdline'), 'utf8');
        const command = raw.replace(/\0/g, ' ').trim();
        if (command) return command.slice(0, 160);
    } catch {
        // fall through to comm
    }
    try {
        return readFileSync(join(procRoot, String(pid), 'comm'), 'utf8').trim().slice(0, 160);
    } catch {
        return '(unknown)';
    }
}

/** Total time a hook may spend asking tmux. Three hung sockets stay bounded. */
export const TMUX_QUERY_BUDGET_MS = 40;
/** Slice per socket, so several sockets still get an answer inside the budget. */
const TMUX_SOCKET_SLICE_MS = 15;

/** A socket this process may trust: it is a socket, this uid owns it, and its
 * directory is owner-only. A world-writable directory can point a guard at a
 * server someone else controls, and a scan of /tmp at large is the DoS the
 * audit found. */
function trustedSocket(socket: string, uid: number): boolean {
    try {
        const stat = lstatSync(socket);
        if (!stat.isSocket()) return false;
        if (typeof stat.uid === 'number' && stat.uid !== uid) return false;
        return trustedOwnerOnlyDir(dirname(socket), uid);
    } catch {
        return false;
    }
}

function trustedOwnerOnlyDir(dir: string, uid: number): boolean {
    try {
        const stat = statSync(dir);
        if (!stat.isDirectory()) return false;
        if (typeof stat.uid === 'number' && stat.uid !== uid) return false;
        return (stat.mode & 0o077) === 0;
    } catch {
        return false;
    }
}

/**
 * Sockets of every tmux server this user can reach.
 *
 * `$TMUX` names the server hosting the caller. Everything else is discovered by
 * listing `<TMUX_TMPDIR>/tmux-<uid>` (tmux's own layout), so a server started
 * with `-S <full path>` is found when its socket lives there. A private
 * `TMUX_TMPDIR` is scanned as given: that is where a test puts a socket.
 *
 * A directory is only scanned when this uid owns it and its mode is 0700. That
 * rule alone keeps a scan out of /tmp at large, where any user may leave a
 * socket that makes the guard wait on a server it does not control.
 */
export function discoverTmuxSockets(
    env: NodeJS.ProcessEnv = process.env,
    uid = typeof process.getuid === 'function' ? process.getuid() : 0,
): string[] {
    const base = env.TMUX_TMPDIR && env.TMUX_TMPDIR.length > 0 ? env.TMUX_TMPDIR : '/tmp';
    const tmuxEnv = env.TMUX?.split(',')[0];

    // The cheap, bounded set first: the caller's own server and this uid's
    // default server. Scanning every socket in the tmp dir means one tmux spawn
    // per stale test socket (~150 on this host) for no liveness gain, because a
    // stale socket cannot host a pane.
    const preferred: string[] = [];
    if (tmuxEnv && trustedSocket(tmuxEnv, uid)) preferred.push(tmuxEnv);
    const defaultSocket = join(base, `tmux-${uid}`, 'default');
    if (trustedSocket(defaultSocket, uid)) preferred.push(defaultSocket);
    if (preferred.length > 0) return [...new Set(preferred)];

    // No live server in the bounded set: fall back to the owner-only directories
    // for a private socket, capped so a directory full of dead probes cannot
    // dominate a call. /tmp itself (mode 1777) is never scanned unless the caller
    // set TMUX_TMPDIR to a directory only they can write.
    const sockets: string[] = [];
    const addSocketEntries = (dir: string): void => {
        if (!trustedOwnerOnlyDir(dir, uid)) return;
        let entries: Dirent[];
        try {
            entries = readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            if (sockets.length >= 20) return;
            const full = join(dir, entry.name);
            if (trustedSocket(full, uid)) sockets.push(full);
        }
    };
    addSocketEntries(join(base, `tmux-${uid}`));
    if (base !== '/tmp') addSocketEntries(base);

    return [...new Set(sockets)];
}

/** Free text from a pane, safe to print in a refusal: no control characters,
 * bounded length. */
export function sanitizeHolderText(value: string, max = 120): string {
    const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

/** Read every pane on every reachable server. The whole read has one deadline:
 * a hung socket costs its slice, never the hook's patience. A failed or skipped
 * server becomes a warning. */
export function readTmuxPanes(options: WorktreeInUseOptions = {}): { panes: PaneRecord[]; warnings: string[] } {
    if (options.panes) return { panes: options.panes, warnings: [] };
    if (options.skipTmux) return { panes: [], warnings: [] };

    const sockets = options.tmuxSockets ?? discoverTmuxSockets(options.env ?? process.env, options.uid);
    const panes: PaneRecord[] = [];
    const warnings: string[] = [];
    const deadline = Date.now() + (options.tmuxBudgetMs ?? TMUX_QUERY_BUDGET_MS);

    const readSocket = (socket: string, slice: number) => spawnSync('tmux', ['-S', socket, 'list-panes', '-a', '-F', PANE_FORMAT], {
        encoding: 'utf8',
        timeout: slice,
        env: { ...(options.env ?? process.env), TMUX: '' },
    });

    for (const socket of sockets) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
            warnings.push(`tmux query budget of ${options.tmuxBudgetMs ?? TMUX_QUERY_BUDGET_MS} ms exhausted; ${socket} not queried`);
            continue;
        }
        const slice = Math.min(options.commandTimeoutMs ?? TMUX_SOCKET_SLICE_MS, remaining);
        let result = readSocket(socket, slice);
        // A real server can miss a 20 ms slice on a loaded host, so one retry may use
        // the rest of the budget: a cold server answers, a hung one is reported as a
        // warning when the budget runs out. The deadline still caps the whole read.
        if (result.error && (result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT' && slice >= TMUX_SOCKET_SLICE_MS) {
            const again = deadline - Date.now();
            if (again > 0) result = readSocket(socket, again);
        }
        if (result.error || result.status !== 0) {
            const detail = result.error?.message
                ?? (result.stderr ?? '').trim()
                ?? `exit ${result.status ?? 'unknown'}`;
            warnings.push(`tmux list-panes on ${socket} failed: ${sanitizeHolderText(detail.split('\n')[0])}`);
            continue;
        }

        for (const line of (result.stdout ?? '').split('\n')) {
            if (!line.trim()) continue;
            const [paneId = '', panePid = '', paneCommand = '', panePath = '', agentWorktree = ''] = line.split('\t');
            panes.push({
                paneId: sanitizeHolderText(paneId, 32),
                panePid: Number.parseInt(panePid, 10) || 0,
                paneCommand: sanitizeHolderText(paneCommand, 80),
                panePath: sanitizeHolderText(panePath, 240),
                agentWorktree: sanitizeHolderText(agentWorktree, 240),
                socket,
            });
        }
    }

    return { panes, warnings };
}

/**
 * Find the processes and panes that live inside `worktreePath`.
 *
 * It answers "does another process use this tree". It is not an identity authority:
 * whether a pane owns a tree stays with `readAgentIdentity` in
 * `worktree-release-pane.ts`. `exemptPids` names the holders whose presence is
 * legitimate — `xt worktree release` runs while its pane's agent and its own ancestry
 * sit inside — and only the remaining holders make the tree live.
 *
 * Passing `cwds` and `panes` makes the answer depend only on that evidence, which
 * is what tests use. A probe created once and reused for many paths is the cheap
 * shape for `clean` and `reap`; a removal re-reads right before it acts.
 */
export function worktreeInUse(worktreePath: string, options: WorktreeInUseOptions = {}): WorktreeLiveness {
    // /proc/<pid>/cwd is kernel-real; a repo root reached through a symlink would
    // otherwise never match a holder.
    const path = canonicalPath(worktreePath);
    const cwds = options.cwds ?? readProcessCwds(options.procRoot ?? '/proc');
    const readCommand = options.readCommand ?? ((pid: number) => readProcessCommand(pid, options.procRoot ?? '/proc'));
    const { panes, warnings } = readTmuxPanes(options);

    const holders: WorktreeHolder[] = [];
    const seen = new Set<string>();

    for (const [cwd, pids] of cwds) {
        if (!isInside(cwd, path)) continue;
        for (const pid of pids) {
            const key = `process:${pid}`;
            if (seen.has(key)) continue;
            seen.add(key);
            holders.push({ kind: 'process', pid, command: readCommand(pid), path: cwd });
        }
    }

    for (const pane of panes) {
        const panePath = pane.panePath && isInside(resolvePath(pane.panePath), path) ? pane.panePath : '';
        const agentPath = pane.agentWorktree && isInside(resolvePath(pane.agentWorktree), path) ? pane.agentWorktree : '';
        if (!panePath && !agentPath) continue;
        const key = `pane:${pane.socket}:${pane.paneId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        holders.push({
            kind: 'pane',
            pid: pane.panePid,
            command: pane.paneCommand || 'tmux',
            pane: pane.paneId,
            path: panePath || agentPath,
            socket: pane.socket,
        });
    }

    const exempt = options.exemptPids ? new Set(options.exemptPids) : null;
    const blocking = exempt && exempt.size > 0 ? holders.filter(holder => !exempt.has(holder.pid)) : holders;
    blocking.sort((a, b) => a.pid - b.pid || a.kind.localeCompare(b.kind));
    return { path, live: blocking.length > 0, holders: blocking, warnings };
}

/** One human line per holder, for a refusal message that names who is there. */
export function formatWorktreeHolders(holders: readonly WorktreeHolder[]): string[] {
    return holders.map(holder => {
        if (holder.kind === 'pane') {
            return `tmux pane ${sanitizeHolderText(holder.pane ?? '(unknown)', 32)} (pid ${holder.pid}, ${sanitizeHolderText(holder.command)}) at ${sanitizeHolderText(holder.path, 240)}`;
        }
        return `pid ${holder.pid} (${sanitizeHolderText(holder.command)}) cwd ${sanitizeHolderText(holder.path, 240)}`;
    });
}

export function describeLiveness(liveness: WorktreeLiveness): string {
    return [`${liveness.path} is in use:`, ...formatWorktreeHolders(liveness.holders).map(line => `  - ${line}`)].join('\n');
}

/**
 * Pids on the caller's ancestry chain (self, shell, agent). `xt end` runs inside
 * the worktree it removes, so its own chain is the caller, not another user.
 */
export function callerProcessIds(start = process.pid, procRoot = '/proc'): Set<number> {
    const ids = new Set<number>();
    let pid = start;

    for (let depth = 0; depth < 64 && pid > 0; depth += 1) {
        if (ids.has(pid)) break;
        ids.add(pid);
        let stat: string;
        try {
            stat = readFileSync(join(procRoot, String(pid), 'stat'), 'utf8');
        } catch {
            break;
        }
        // comm may contain spaces and parentheses, so parse after the last ')'.
        const tail = stat.slice(stat.lastIndexOf(')') + 1).trim();
        const ppid = Number.parseInt(tail.split(/\s+/)[1] ?? '', 10);
        if (!Number.isFinite(ppid) || ppid <= 0) break;
        pid = ppid;
    }

    return ids;
}

/** Holders that are not the caller's own process chain. */
export function otherHolders(liveness: WorktreeLiveness, ownPids: ReadonlySet<number>): WorktreeHolder[] {
    return liveness.holders.filter(holder => !ownPids.has(holder.pid));
}

/**
 * Append an override record before a live worktree is removed anyway.
 *
 * Deliberately a plain JSONL file under the repo's `.xtrm/logs`: the CLI runs on
 * Node 18, where `node:sqlite` (the hooks' debug.db) is not available. Logging
 * failure never blocks the removal the operator asked for.
 */
export function logLivenessOverride(input: {
    repoRoot: string;
    command: string;
    path: string;
    holders: readonly WorktreeHolder[];
    warnings?: readonly string[];
}): string | null {
    const logPath = join(input.repoRoot, '.xtrm', 'logs', 'worktree-liveness-overrides.jsonl');
    try {
        mkdirSync(dirname(logPath), { recursive: true });
        appendFileSync(logPath, `${JSON.stringify({
            timestamp: new Date().toISOString(),
            component: 'xt.worktree.liveness-override',
            command: input.command,
            path: input.path,
            holders: input.holders,
            warnings: input.warnings ?? [],
        })}\n`);
        return logPath;
    } catch {
        return null;
    }
}

/** A probe that reads the process table and tmux panes once, then answers per path. */
export function createLivenessProbe(options: WorktreeInUseOptions = {}): (path: string) => WorktreeLiveness {
    const cwds = options.cwds ?? readProcessCwds(options.procRoot ?? '/proc');
    const { panes, warnings } = readTmuxPanes(options);
    return (path: string) => {
        const answer = worktreeInUse(path, { ...options, cwds, panes, skipTmux: true });
        return warnings.length > 0 ? { ...answer, warnings: [...warnings, ...answer.warnings] } : answer;
    };
}

/**
 * Root of the worktree the caller is standing in. `xt end` removes that tree and
 * the guards must not refuse it for the caller's own shell; every other live
 * holder still blocks. Returns null when git cannot answer.
 */
export function callerWorktreeRoot(cwd = process.cwd()): string | null {
    const result = spawnSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
        encoding: 'utf8',
        timeout: 1500,
    });
    if (result.error || result.status !== 0) return null;
    const root = (result.stdout ?? '').trim();
    return root ? resolve(root) : null;
}

/** True only for the caller's own worktree — never for a parent that contains it. */
export function isCallerWorktree(path: string, callerRoot: string | null): boolean {
    return callerRoot !== null && resolve(path) === callerRoot;
}

/** Holder rows plus read warnings, one string per line for a refusal message. */
export function livenessReport(liveness: WorktreeLiveness): string[] {
    return [
        ...formatWorktreeHolders(liveness.holders),
        ...liveness.warnings.map((warning) => `warning: ${warning}`),
    ];
}

// ---------------------------------------------------------------------------
// Removal-command parsing
//
// The CLI needs the same answer as the two agent guards for its own tests and
// for the parity check; the hook and Pi copies are byte-equivalent algorithms.
// ---------------------------------------------------------------------------

/**
 * How deep a nested program is followed: `bash -c "bash -c '...'"`. Past this
 * depth the text is not parsed again, so a removal verb in it blocks as an
 * unbounded target: the parser cannot see what it names (audit round 3).
 */
export function canonicalPath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

/** One removal the guard can see in a command, with the targets it names. */
export type RemovalOperation = {
    kind: 'git-worktree-remove' | 'rm' | 'find-delete' | 'warning';
    targets: string[];
    raw: string;
    /** `null` when the directory could not be resolved: never fall back to the caller's cwd. */
    cwd?: string | null;
    warning?: string;
};

/** The git global options that matter before a subcommand. */
interface GitPrefix {
    subcommandAt: number;
    aliases: Map<string, string>;
    envAliases: Set<string>;
    /** The `-C` operands, in order: each one changes the directory (N2). */
    chdirs: string[];
}

/** Shared parse budget, so a fan-out of scripts cannot run long (N7, R4). */
interface ParseContext {
    visited: Set<string>;
    deadline: number;
    unchecked?: number;
    expired: boolean;
}

interface ParseState {
    cwd: string | null;
    ctx: ParseContext;
    /** Expands `~` for the command being parsed: `export HOME=` changes it. */
    env: NodeJS.ProcessEnv;
    /** What a nested program (shell, script, find -exec) sees. */
    childEnv: NodeJS.ProcessEnv;
    /** Files an install/cp earlier in this command writes: dest -> source (CORE-2969). */
    installed?: Map<string, string>;
}

type RecordOperation = (
    kind: 'git-worktree-remove' | 'rm' | 'find-delete',
    targets: string[],
    extra?: Record<string, unknown>,
    at?: string | null,
) => void;

const MAX_NESTING = 3;
const MAX_SCRIPT_BYTES = 64 * 1024;
/** Total time spent following script files in one command: a fan-out of scripts
 * that each source the next must not turn the hook into a scanner (N7). */
const PARSE_BUDGET_MS = 40;
/** Scripts a spent fan-out budget may still check for a verb before it blocks
 * the unknown remainder instead (R4). */
const MAX_UNCHECKED_SCRIPTS = 8;
/** Git subcommands that are not aliases: a lookup runs only for an unknown one,
 * so `git status` never costs a spawn (R8). */
const KNOWN_GIT_SUBCOMMANDS = new Set<string>([
  'add', 'am', 'apply', 'archive', 'bisect', 'blame', 'branch', 'bundle', 'checkout',
  'cherry-pick', 'clean', 'clone', 'commit', 'config', 'describe', 'diff', 'fetch',
  'format-patch', 'fsck', 'gc', 'grep', 'help', 'init', 'log', 'ls-files', 'maintenance',
  'merge', 'mv', 'notes', 'prune', 'pull', 'push', 'range-diff', 'rebase', 'reflog', 'remote',
  'reset', 'restore', 'revert', 'rev-parse', 'rm', 'shortlog', 'show', 'sparse-checkout',
  'stash', 'status', 'submodule', 'switch', 'symbolic-ref', 'tag', 'update-index',
  'update-ref', 'version', 'whatchanged', 'worktree',
]);
const SHELL_KEYWORDS = new Set<string>(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '!', '{', '}', 'done', 'fi']);
/** Wrappers that run another command; the real command follows them. */
const WRAPPERS = new Set<string>([
  'command', 'builtin', 'nohup', 'time', 'exec', 'env', 'sudo', 'xargs', 'nice', 'timeout',
  'stdbuf', 'ionice', 'setsid', 'flock', 'parallel',
]);
const SHELLS = new Set<string>(['sh', 'bash', 'dash', 'zsh', 'ksh']);
/** Wrapper options that take a separate value, per wrapper: `sudo -p prompt` takes
 * one, `command -p` does not, so a shared table hides the wrapped command. */
const WRAPPER_OPERAND_FLAGS: Record<string, Set<string>> = {
  command: new Set<string>(),
  builtin: new Set<string>(),
  exec: new Set<string>(['-a']),
  nohup: new Set<string>(),
  time: new Set<string>(['-f', '-o', '--format', '--output']),
  env: new Set<string>(['-u', '--unset', '-C', '--chdir', '-S', '--split-string']),
  sudo: new Set<string>(['-u', '-g', '-p', '-C', '-h', '-r', '-t', '-U', '-T', '-D', '-R', '-a', '--user', '--group', '--prompt', '--close-from', '--host', '--role', '--type', '--other-user', '--chdir', '--auth-type']),
  xargs: new Set<string>(['-a', '-d', '-E', '-I', '-L', '-n', '-P', '-s', '--arg-file', '--delimiter', '--eof', '--replace', '--max-lines', '--max-args', '--max-procs', '--max-chars']),
  nice: new Set<string>(['-n', '--adjustment']),
  timeout: new Set<string>(['-s', '-k', '--signal', '--kill-after']),
  stdbuf: new Set<string>(['-i', '-o', '-e', '--input', '--output', '--error']),
  ionice: new Set<string>(['-c', '-n', '-p', '-P', '-u']),
  setsid: new Set<string>(),
  flock: new Set<string>(['-w', '-E', '--timeout', '--conflict-exit-code']),
  parallel: new Set<string>(['-j', '--jobs', '-S', '--sshlogin', '--sshloginfile', '--colsep', '--delimiter', '-n', '--max-args', '-L', '--max-lines', '--header', '--results', '--tmpdir', '--joblog', '--timeout', '--retries', '--delay', '--load', '--memfree', '-I', '--replace', '--block', '-N']),
};

/** GNU rm accepts every unambiguous abbreviation of `--recursive` (R2). */
function isRecursiveFlag(arg: string): boolean {
  if (/^-[A-Za-z]*[rR]/.test(arg)) return true;
  return arg.length >= 4 && arg.startsWith('--') && '--recursive'.startsWith(arg);
}

/** A combined short-option cluster of env or sudo (`env -iC dir`, `sudo -bD dir`):
 * the first letter that takes a value ends it, and the value is the rest of the
 * token or the next token. */
function wrapperCluster(wrapper: string, token: string): { letter: string; value: string | null } | null {
  if (wrapper !== 'env' && wrapper !== 'sudo') return null;
  if (!/^-[A-Za-z]{2,}/.test(token)) return null;
  const flags = WRAPPER_OPERAND_FLAGS[wrapper];
  for (let j = 1; j < token.length && /[A-Za-z]/.test(token[j]); j += 1) {
    const letter = token[j];
    if (letter === 'C' || letter === 'D' || flags.has(`-${letter}`)) return { letter, value: token.slice(j + 1) || null };
  }
  return null;
}

function wrapperSkipsOperand(wrapper: string, token: string): boolean {
  const cluster = wrapperCluster(wrapper, token);
  if (cluster) return cluster.value === null;
  // A directory flag takes a value on every wrapper, so the value is not the
  // command word (audit round 3).
  if (token === '-C' || token === '--chdir' || token === '-D') return true;
  const flags: Set<string> | undefined = WRAPPER_OPERAND_FLAGS[wrapper];
  return flags ? flags.has(token) : false;
}
/** A redirection token consumes its operand, which is a file, never a target:
 * `git worktree remove 2>/dev/null --force <path>` removes <path>. */
const REDIRECTION = /^(\d*|&)(>>?|<<?)(.*)$/;
/** find actions that run a command; a `rm` inside one removes the searched tree. */
const EXEC_ACTIONS = new Set<string>(['-exec', '-execdir', '-ok', '-okdir']);
/** Commands that delete the file they are given, so `find ... -exec <word>` still
 * removes the tree's contents even without a recursive flag (R3). */
const DELETE_WORDS = new Set<string>(['rm', 'rmdir', 'unlink', 'shred', 'srm', 'trash', 'trash-put']);
function isDeleteWord(word: string): boolean {
  return DELETE_WORDS.has(word.split('/').pop() ?? word);
}
/** True when text names a removal, matched at token level: a raw-text scan
 * blocks `git push --delete`, `git branch --delete` and a quoted argument that
 * happens to say "worktree remove" (N3). */
export function hasRemovalVerb(text: string): boolean {
  return removalOperations(String(text ?? ''), MAX_NESTING, null).some(op => op.kind !== 'warning');
}

/** The escapes `$'...'` decodes; enough that a removal verb and a path inside
 * one survive, and every other escape keeps its character. */
function ansiEscape(ch: string): string {
  switch (ch) {
    case 'n': return '\n';
    case 't': return '\t';
    case 'r': return '\r';
    case 'a': return '\x07';
    case 'b': return '\b';
    case 'f': return '\f';
    case 'v': return '\v';
    case 'e': return '\x1b';
    default: return ch;
  }
}

function tokenize(command: string): string[][] {
  const segments: string[][] = [];
  let tokens: string[] = [];
  let token = '';
  let hasToken = false;
  let quote = null;
  let quoteAnsi = false;
  let i = 0;

  const pushToken = () => {
    if (hasToken) {
      tokens.push(token);
      token = '';
      hasToken = false;
    }
  };
  const pushSegment = () => {
    pushToken();
    if (tokens.length) segments.push(tokens);
    tokens = [];
  };

  while (i < command.length) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
        quoteAnsi = false;
      } else if (ch === '\\' && (quote === '"' || quoteAnsi) && i + 1 < command.length) {
        // A backslash-newline in double quotes is a line continuation: bash
        // removes both characters (CORE-2986). In $'...' it is an escaped
        // newline and stays.
        if (!(quote === '"' && command[i + 1] === '\n')) token += quoteAnsi ? ansiEscape(command[i + 1]) : command[i + 1];
        i += 1;
      } else {
        token += ch;
      }
      i += 1;
      continue;
    }
    // `$'...'` (ANSI-C) and `$"..."` (locale) are one quoted word, and the
    // prefix is not part of its text: reading `$'...'` as a word beginning with
    // `$` let `bash -c $'git worktree remove --force <live>'` through.
    if (ch === '$' && (command[i + 1] === "'" || command[i + 1] === '"')) {
      quote = command[i + 1];
      quoteAnsi = quote === "'";
      hasToken = true;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      i += 1;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      // A backslash-newline outside quotes is a line continuation: bash removes
      // both characters, joining the lines into one word (CORE-2986). Keeping
      // the newline put it inside the target, where it matched no worktree.
      if (command[i + 1] === '\n') { i += 2; continue; }
      token += command[i + 1];
      hasToken = true;
      i += 2;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      pushToken();
      i += 1;
      continue;
    }
    // An extglob group `@(...)`, `!(...)`, `+(...)`, `?(...)`, `*(...)` glued to
    // a path is one word, not a subshell: splitting at the paren truncated the
    // target to a junk literal (`.../worktrees/@`) that matched no worktree
    // (CORE-2969). A bare `!` is subshell negation (`!(cmd)`), not a pattern,
    // so the glue needs a path or a longer word before the operator.
    if (ch === '(' && hasToken && /[?*+@!]$/.test(token) && token.length > 1) {
      let depth = 0;
      let j = i;
      for (; j < command.length; j += 1) {
        if (command[j] === '(') depth += 1;
        else if (command[j] === ')') { depth -= 1; if (depth === 0) break; }
      }
      if (j < command.length) { token += command.slice(i, j + 1); i = j + 1; continue; }
    }
    if (ch === '\n' || ch === ';' || ch === '|' || ch === '&' || ch === '(' || ch === ')') {
      pushSegment();
      i += 1;
      continue;
    }
    if (ch === '#' && !hasToken) {
      while (i < command.length && command[i] !== '\n') i += 1;
      continue;
    }
            // `$(...)` is one word of the outer command, not a subshell of it: keep it
        // whole so the command word and target stay recognisable.
        if (ch === '$' && command[i + 1] === '(') {
            let depth = 0;
            let j = i + 1;
            for (; j < command.length; j += 1) {
                if (command[j] === '(') depth += 1;
                else if (command[j] === ')') {
                    depth -= 1;
                    if (depth === 0) break;
                }
            }
            if (j < command.length) {
                token += command.slice(i, j + 1);
                hasToken = true;
                i = j + 1;
                continue;
            }
        }
token += ch;
    hasToken = true;
    i += 1;
  }
  pushSegment();
  return segments;
}

/** Program text of `$(...)` and backtick substitutions: they run before the
 * command that contains them, so a removal inside one still removes. */
function substitutionPrograms(command: string): string[] {
  const programs: string[] = [];
  let i = 0;
  while (i < command.length) {
    if (command[i] === '`') {
      const end = command.indexOf('`', i + 1);
      if (end < 0) break;
      programs.push(command.slice(i + 1, end));
      i = end + 1;
      continue;
    }
    if (command[i] === '$' && command[i + 1] === '(') {
      let depth = 0;
      let j = i + 1;
      for (; j < command.length; j += 1) {
        if (command[j] === '(') depth += 1;
        else if (command[j] === ')') {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      if (j >= command.length) break;
      programs.push(command.slice(i + 2, j));
      i = j + 1;
      continue;
    }
    i += 1;
  }
  return programs;
}

/** Process substitutions `<(...)` / `>(...)` outside quotes: the program text
 * runs as a command, and its output goes to (or comes from) a pipe-like file.
 * Balanced-paren scan; parens inside quotes in the program may end it early,
 * which only ever parses less of a program the guard already treats as code. */
function processSubstitutions(command: string) {
  const found = [];
  let quote = null;
  for (let i = 0; i + 1 < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"') i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if ((ch === '<' || ch === '>') && command[i + 1] === '(') {
      let depth = 0;
      let j = i + 1;
      for (; j < command.length; j += 1) {
        if (command[j] === '(') depth += 1;
        else if (command[j] === ')') { depth -= 1; if (depth === 0) break; }
      }
      if (j < command.length) { found.push({ kind: ch, program: command.slice(i + 2, j), at: i }); i = j; }
    }
  }
  return found;
}

/** The shell/source name a token list runs with no program of its own (no `-c`,
 * no script operand): such a command reads its stdin as code. Null otherwise. */
function bareShellName(tokens: string[]) {
  const stripped = stripRedirections(tokens);
  const start = commandIndex(stripped);
  const name = (stripped[start] ?? '').split('/').pop() ?? '';
  if (!SHELLS.has(name) && name !== 'source' && name !== '.') return null;
  const rest = stripped.slice(start + 1);
  if (SHELLS.has(name) && rest.some(token => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(token))) return null;
  if (rest.some(token => !token.startsWith('-'))) return null;
  return name;
}

/** True when the shell, not the text, decides the path (`$w`, `$(...)`, a glob). */
export function targetIsUnresolved(target: string | undefined): boolean {
  if (!target) return true;
  // An extglob group, and the single-char operator a split left as the whole
  // final component (`.../worktrees/@` from `@(w)` before the tokenizer glued
  // it), are paths the shell decides (CORE-2969).
  return /[$`*?[\]{}~]/.test(target) || /[?*+@!]\(/.test(target) || /(?:^|\/)\[@!+]/.test(target);
}

/** The bound of a target the shell expands: the directory of its complete
 * literal components. `build/$CONFIG` bounds to `build`, `dist/*` to `dist`,
 * `out/x$Y` to `out`, `.xtrm/worktrees/*` to `.xtrm/worktrees`. Null means
 * unbounded: a bare `$X`, `~` or a path with no known cwd could be anything.
 * A partial last component is dropped, never used as the bound (N5). */
/**
 * The directory a final-component glob searches: `*` and `./*` bound to the
 * working directory, so `rm -rf *` has a bound even though it starts unresolved
 * (F-1). null when the directory part is itself unresolved.
 */
export function globBoundDir(target: string, cwd: string | null): string | null {
  const cleaned = target.replace(/\/+$/, '') || '/';
  const slash = cleaned.lastIndexOf('/');
  const dirPart = slash < 0 ? '.' : cleaned.slice(0, slash) || '/';
  if (targetIsUnresolved(dirPart)) return null;
  if (isAbsolute(dirPart)) return canonicalPath(dirPart);
  return cwd ? canonicalPath(resolve(cwd, dirPart)) : null;
}

export function targetBound(target: string | undefined, cwd: string | null): string | null {
  if (!target) return cwd ?? null;
  const unresolvedAt = target.search(/[$`*?[\]{}~]|[?*+@!]\(|(?:^|\/)\[@!+]/);
  if (unresolvedAt === 0) return null;
  const literal = unresolvedAt < 0 ? target : target.slice(0, unresolvedAt);
  const base = /\/$/.test(literal) ? literal : literal.slice(0, literal.lastIndexOf('/') + 1);
  if (base === '') return cwd ?? null;
  if (base.startsWith('/')) return canonicalPath(base.replace(/\/+$/, '') || '/');
  if (!cwd) return null;
  return canonicalPath(resolve(cwd, base.replace(/\/+$/, '') || '.'));
}

/** The directory a `git -C` / `env -C` / `sudo -D` operand names; null when it
 * cannot be known, so everything after it is unresolvable too (N2). */
function changeDirectory(cwd: string | null, dir: string | undefined, env: NodeJS.ProcessEnv = process.env): string | null {
  const expanded = expandHome(dir, env);
  if (!expanded || targetIsUnresolved(expanded)) return null;
  if (expanded.startsWith('/')) return canonicalPath(expanded);
  return cwd ? canonicalPath(resolve(cwd, expanded)) : null;
}

/** `$HOME` and `~` come from the environment, so they resolve rather than
 * leaving every target unbounded (N4). */
export function expandHome(token: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const home = env.HOME;
  if (!home || typeof token !== 'string') return token;
  if (token === '~') return home;
  if (token.startsWith('~/')) return `${home}/${token.slice(2)}`;
  if (token === '$HOME' || token === '${HOME}') return home;
  if (token.startsWith('$HOME/')) return `${home}/${token.slice(6)}`;
  if (token.startsWith('${HOME}/')) return `${home}/${token.slice(8)}`;
  return token;
}

function stripRedirections(tokens: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === '&>' || token === '&>>') {
      i += 1;
      continue;
    }
    const match = REDIRECTION.exec(token);
    if (match) {
      if (!match[3] && i + 1 < tokens.length) i += 1;
      continue;
    }
    out.push(token);
  }
  return out;
}

/** The file a redirection reads as the program: `bash < script.sh`. */
function inputRedirect(tokens: string[]): string | null {
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === '<') return tokens[i + 1] ?? null;
    const match = /^<(.+)$/.exec(token);
    if (match) return match[1];
  }
  return null;
}

/** Index of the command word after wrappers, their options and assignments. */
function commandIndex(tokens: string[]): number {
  let start = 0;
  let flockOperand = false;
  for (;;) {
    if (start >= tokens.length) return start;
    const base = tokens[start].split('/').pop() ?? tokens[start];
    if (!WRAPPERS.has(base)) break;
    if (base === 'flock') flockOperand = true;
    start += 1;
    while (start < tokens.length) {
      const token = tokens[start];
      if (/^\d+[smhd]?$/.test(token) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
        start += 1;
        continue;
      }
      if (!token.startsWith('-')) break;
      start += wrapperSkipsOperand(base, token) ? 2 : 1;
    }
    // flock's next positional is the lock file, not the command.
    if (flockOperand && start < tokens.length && !tokens[start].startsWith('-')) {
      start += 1;
      flockOperand = false;
    }
  }
  while (start < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[start])) start += 1;
  return start;
}

/** The git config key that defines an alias: `alias.<name>`, or a qualified form. */
const ALIAS_KEY = /^(?:.*\.)?alias\.([^.=]+)$/;
/** Git global options that take a separate value before the subcommand. */
const GIT_GLOBAL_OPERAND_FLAGS = new Set<string>(['-c', '--config', '--config-env', '-C', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--shallow-file', '--attr-source']);

function addGitAlias(config: string, aliases: Map<string, string>, envAliases: Set<string>, fromEnv = false): void {
  const eq = config.indexOf('=');
  if (eq <= 0) return;
  const match = ALIAS_KEY.exec(config.slice(0, eq));
  if (!match) return;
  if (fromEnv) {
    envAliases.add(match[1]);
    return;
  }
  aliases.set(match[1], config.slice(eq + 1));
}

/** Walk the git global options; return the subcommand position and alias table. */
function parseGitPrefix(tokens: string[], from: number): GitPrefix {
  const aliases = new Map<string, string>();
  const envAliases = new Set<string>();
  const chdirs: string[] = [];
  let i = from;
  while (i < tokens.length) {
    const token = tokens[i];
    if (token === '-C') {
      chdirs.push(tokens[i + 1] ?? '');
      i += 2;
      continue;
    }
    if (token === '-c' || token === '--config') {
      addGitAlias(tokens[i + 1] ?? '', aliases, envAliases);
      i += 2;
      continue;
    }
    if (token.startsWith('-c') && token.length > 2) {
      addGitAlias(token.slice(2), aliases, envAliases);
      i += 1;
      continue;
    }
    if (token === '--config-env') {
      addGitAlias(tokens[i + 1] ?? '', aliases, envAliases, true);
      i += 2;
      continue;
    }
    if (token.startsWith('--config-env=')) {
      addGitAlias(token.slice('--config-env='.length), aliases, envAliases, true);
      i += 1;
      continue;
    }
    if (!token.startsWith('-')) break;
    i += GIT_GLOBAL_OPERAND_FLAGS.has(token) ? 2 : 1;
  }
  return { subcommandAt: i, aliases, envAliases, chdirs };
}

function gitRemovalOperations(
    tokens: string[],
    start: number,
    record: RecordOperation,
    operations: RemovalOperation[],
    depth: number,
    cwd: string | null,
    ctx: ParseContext | null,
    env: NodeJS.ProcessEnv = process.env,
): RemovalOperation[] {
  const { subcommandAt, aliases, envAliases, chdirs } = parseGitPrefix(tokens, start + 1);
  // `git -C <dir> worktree remove <relative>` removes a path relative to <dir>.
  let gitCwd = cwd;
  for (const dir of chdirs) gitCwd = changeDirectory(gitCwd, dir, env);
  const subcommand = tokens[subcommandAt] ?? '';
  const args = tokens.slice(subcommandAt + 1);
  const aliasValue = aliases.get(subcommand);
  if (aliasValue !== undefined) {
    const program = aliasValue.startsWith('!')
      ? `${aliasValue.slice(1)} ${args.join(' ')}`
      : `git ${aliasValue} ${args.join(' ')}`;
    operations.push(...removalOperations(program, depth + 1, gitCwd, ctx));
    return operations;
  }
  if (envAliases.has(subcommand)) {
    record('git-worktree-remove', args.filter(token => !token.startsWith('-')), {}, gitCwd);
    return operations;
  }
  if (subcommand !== 'worktree' || args[0] !== 'remove') {
    // A persisted alias is authoritative too: `git rmlive <path>` in a repo that
    // sets `alias.rmlive` (R8). Only an unknown subcommand costs a lookup, and
    // the lookup is bounded by the parse budget.
    if (ctx && subcommand && !KNOWN_GIT_SUBCOMMANDS.has(subcommand) && Date.now() <= ctx.deadline) {
      const key = `git-alias\0${gitCwd ?? ''}\0${subcommand}`;
      if (!ctx.visited.has(key)) {
        ctx.visited.add(key);
        const value = gitIn(gitCwd, ['config', '--get', `alias.${subcommand}`]);
        const alias = value ? value.trim() : '';
        if (alias) {
          const program = alias.startsWith('!')
            ? `${alias.slice(1)} ${args.join(' ')}`
            : `git ${alias} ${args.join(' ')}`;
          operations.push(...removalOperations(program, depth + 1, gitCwd, ctx));
        }
      }
    }
    return operations;
  }
  const target = args.slice(1).find(token => !token.startsWith('-'));
  record('git-worktree-remove', target ? [target] : [], {}, gitCwd);
  return operations;
}

/** A script the parser can read is parsed as its own program; one it cannot read
 * (a missing file, a non-shell binary, an executable the guard cannot name) is
 * allowed, never guessed at (N4). */
function readScript(path: string | null): string | null {
  if (!path) return null;
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > MAX_SCRIPT_BYTES) return null;
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** Read a script once, inside the parse budget. A second read of the same path
 * would only repeat its operations, and a fan-out past the deadline stops the
 * walk with one warning (N7). */
function readScriptProgram(
    token: string | undefined,
    cwd: string | null,
    state: ParseState,
    operations: RemovalOperation[],
): string | null {
  const path = localScript(expandHome(token), cwd);
  if (!path) {
    const source = installedSourceFor(token, cwd, state);
    return source !== null ? readScriptProgram(source, cwd, state, operations) : null;
  }
  if (state.ctx.visited.has(path)) return null;
  state.ctx.visited.add(path);
  const program = readScript(path);
  if (program === null) {
    // The file does not exist yet because this command writes it first
    // (`install -m 755 src dst && dst`, `cp src dst && dst`): read the source
    // it is copied from (CORE-2969).
    const source = installedSourceFor(token, cwd, state);
    return source !== null ? readScriptProgram(source, cwd, state, operations) : null;
  }
  if (Date.now() > state.ctx.deadline) {
    state.ctx.unchecked = (state.ctx.unchecked ?? 0) + 1;
    if (!state.ctx.expired) {
      state.ctx.expired = true;
      // The budget is spent, so the rest is not parsed. It is still checked for a
      // removal verb, and a chain longer than MAX_UNCHECKED_SCRIPTS blocks the
      // unknown remainder instead of allowing it (R4).
      operations.push({
        kind: 'warning',
        targets: [],
        raw: '',
        warning: `script fan-out budget spent (${PARSE_BUDGET_MS} ms): remaining scripts were checked for a removal verb only`,
      });
    }
    if (mentionsRemovalVerb(program) || state.ctx.unchecked > MAX_UNCHECKED_SCRIPTS) {
      operations.push({ kind: 'rm', targets: [], raw: '', cwd: state.cwd ?? undefined });
    }
    return null;
  }
  return program;
}

/** The source path an earlier `install`/`cp` in this command writes to the
 * token's path, or null. A glob token matches the written path it could name. */
function installedSourceFor(token: string | undefined, cwd: string | null, state: ParseState): string | null {
  const installed = state.installed;
  if (!installed || installed.size === 0) return null;
  if (!token) return null;
  const expanded = expandHome(token);
  if (!expanded) return null;
  const absolute = expanded.startsWith('/') ? expanded : (cwd ? resolve(cwd, expanded) : expanded);
  for (const [dest, source] of installed) {
    if (absolute === dest) return source;
    if ((absolute.includes('*') || absolute.includes('?')) && globMatch(absolute, dest)) return source;
  }
  return null;
}

/** Record what an `install` or `cp` writes, so a later run of the destination
 * in the same command is read through its source (CORE-2969). Flag values are
 * skipped in their separate and joined forms; `-t DIR` names the directory. */
function recordInstall(name: string, rest: string[], cwd: string | null, state: ParseState): void {
  const operands = [];
  let targetDir = null;
  let isDirectory = false;
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === '--') { operands.push(...rest.slice(i + 1)); break; }
    if (name === 'install' && (token === '-d' || token === '--directory')) { isDirectory = true; continue; }
    if (token === '-t' || token === '--target-directory') { targetDir = rest[i + 1] ?? null; i += 1; continue; }
    const dirJoined: RegExpExecArray | null = /^-([a-zA-Z]*t)(.+)$/.exec(token);
    if (dirJoined && !token.startsWith('--')) { targetDir = dirJoined[2]; continue; }
    if (token.startsWith('--target-directory=')) { targetDir = token.slice('--target-directory='.length); continue; }
    if (/^--(mode|owner|group)=/.test(token)) continue;
    if (/^--(mode|owner|group)$/.test(token)) { i += 1; continue; }
    if (/^-[a-zA-Z]*[mog][a-zA-Z]*$/.test(token) && token.length === 2) { i += 1; continue; }
    if (token.startsWith('-')) continue;
    operands.push(token);
  }
  if (isDirectory || operands.length === 0) return;
  const resolvePath = (value: string): string => {
    const expanded = expandHome(value) ?? value;
    return expanded.startsWith('/') ? expanded : (cwd ? resolve(cwd, expanded) : expanded);
  };
  const base = (value: string): string => (value.split('/').pop() ?? value);
  state.installed ??= new Map();
  if (targetDir !== null) {
    for (const source of operands) state.installed.set(resolvePath(`${targetDir}/${base(source)}`), resolvePath(source));
    return;
  }
  if (operands.length === 1) return;
  const dest = operands[operands.length - 1];
  const sources = operands.slice(0, -1);
  if (sources.length === 1) state.installed.set(resolvePath(dest), resolvePath(sources[0]));
  else for (const source of sources) state.installed.set(resolvePath(`${dest}/${base(source)}`), resolvePath(source));
}

function localScript(token: string | undefined, cwd: string | null): string | null {
  if (!token || targetIsUnresolved(token)) return null;
  if (token.startsWith('/')) return token;
  return cwd ? resolve(cwd, token) : null;
}

/** Track `cd` / `pushd` through `&&`, `;` and `||`: a relative target after a
 * `cd` is relative to the new directory, and an unresolvable `cd` makes it
 * unknown. */
function trackDirectory(rest: string[], state: ParseState): void {
  const target = rest.find(token => token !== '-P' && token !== '-L' && !token.startsWith('-'));
  if (!target || target === '-') {
    state.cwd = null;
    return;
  }
  const expanded = expandHome(target) ?? target;
  if (targetIsUnresolved(expanded)) {
    state.cwd = null;
    return;
  }
  if (expanded.startsWith('/')) {
    state.cwd = resolve(expanded);
    return;
  }
  state.cwd = state.cwd ? resolve(state.cwd, expanded) : null;
}

function operationsFromSegment(raw: string[], depth: number, state: ParseState): RemovalOperation[] {
  const operations: RemovalOperation[] = [];
  const filtered = raw.filter(token => !SHELL_KEYWORDS.has(token));
  // A here-string `cmd <<< word` feeds word to cmd's stdin. Pull it (and its
  // glued forms: `bash<<<word`, `cmd <<<word`, a digit fd prefix) out of the
  // token list before redirections are stripped, which would drop it
  // (CORE-2986). What the word is -- code, data, or ignored stdin -- depends
  // on the command that reads it, decided below where the command is known.
  let hereWord = null;
  let effectiveRaw = filtered;
  for (let i = 0; i < filtered.length; i += 1) {
    const at = filtered[i].indexOf('<<<');
    if (at < 0) continue;
    const left = filtered[i].slice(0, at);
    hereWord = filtered[i].slice(at + 3) || filtered[i + 1] || null;
    effectiveRaw = [...filtered.slice(0, i), ...(left && !/^\d+$/.test(left) ? [left] : [])];
    break;
  }
  const unfiltered = stripRedirections(effectiveRaw);

  // `parallel rm -rf {} ::: a b`: each `:::`-separated group is a command.
  const leading = unfiltered[0] ?? '';
  if (leading === 'parallel' || leading.endsWith('/parallel')) {
    const groups: string[][] = [[]];
    for (const token of unfiltered.slice(1)) {
      if (token === ':::') groups.push([]);
      else groups[groups.length - 1].push(token);
    }
    // The first group is the command; `{}` stands for each argument of the
    // others, so `parallel rm -rf {} ::: <live>` removes <live> (R1).
    const [command, ...arguments_] = groups;
    if (command && command.length > 0) {
      const args = arguments_.flat();
      const template = command.join(' ');
      if (args.length > 0 && template.includes('{}')) {
        for (const arg of args) {
          operations.push(...removalOperations(template.split('{}').join(arg), depth + 1, state.cwd, state.ctx, state.childEnv));
        }
      } else {
        operations.push(...removalOperations(template, depth + 1, state.cwd, state.ctx, state.childEnv));
      }
    }
    return operations;
  }

  // `HOME=/x rm -rf ~` sets the environment of the child only: `~` in this
  // command still expands with the shell's own HOME, while a nested
  // `bash -c 'rm -rf ~'` inherits the new one (F-3). A segment that is only
  // assignments changes the shell itself, so `HOME=/x; rm -rf ~/live` removes
  // `/x/live` (F-3 follow-up).
  let assignmentsOnly = unfiltered.length > 0;
  let assignedHome: string | null = null;
  for (const token of unfiltered) {
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(token);
    if (!assignment) {
      assignmentsOnly = false;
      break;
    }
    if (assignment[1] === 'HOME') {
      state.childEnv = { ...state.childEnv, HOME: assignment[2] };
      assignedHome = assignment[2];
    }
  }
  if (assignmentsOnly && assignedHome !== null) state.env = { ...state.env, HOME: assignedHome };

  // `env -S "<command>"` runs the string as a command, so the string is the
  // command word and the flags before it are env's own (R5).
  if ((unfiltered[0] ?? '').split('/').pop() === 'env') {
    for (let i = 1; i < unfiltered.length; i += 1) {
      const token = unfiltered[i];
      const cluster = wrapperCluster('env', token);
      const program = token === '-S' || token === '--split-string'
        ? unfiltered[i + 1]
        : (cluster !== null && cluster.letter === 'S'
          ? (cluster.value ?? unfiltered[i + 1])
          : (token.startsWith('-S') && token.length > 2 ? token.slice(2) : null));
      if (program) {
        operations.push(...removalOperations(program, depth + 1, state.cwd, state.ctx, state.childEnv));
        return operations;
      }
      if (!token.startsWith('-') && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) break;
    }
  }

  const start = commandIndex(unfiltered);
  const commandName = unfiltered[start];
  if (!commandName) return operations;
  const name = commandName.split('/').pop() ?? commandName;
  const rest = unfiltered.slice(start + 1);
  // `env -C dir cmd` and `sudo -D dir cmd` change the directory the wrapped
  // command runs in, so a relative target after them is relative to dir (N2).
  let opCwd = state.cwd;
  let wrapperName = '';
  for (let i = 0; i < start; i += 1) {
    const token = unfiltered[i];
    const base = token.split('/').pop() ?? token;
    if (WRAPPERS.has(base)) {
      wrapperName = base;
      continue;
    }
    const cluster = wrapperCluster(wrapperName, token);
    if (cluster) {
      const value = cluster.value ?? unfiltered[i + 1];
      if (cluster.letter === 'C' || (cluster.letter === 'D' && wrapperName === 'sudo')) {
        opCwd = changeDirectory(opCwd, value, state.env);
      } else if (cluster.letter === 'S' && wrapperName === 'env' && value) {
        operations.push(...removalOperations(value, depth + 1, opCwd, state.ctx, state.childEnv));
      }
      continue;
    }
    if (token.startsWith('--chdir=')) {
      opCwd = changeDirectory(opCwd, token.slice('--chdir='.length), state.env);
      continue;
    }
    // Every wrapper may name the directory the wrapped command runs in:
    // `env -C`, `command -C`, `sudo -D`, `--chdir[=dir]`, and the joined forms
    // `env -C<dir>` / `sudo -D<dir>` (audit round 3, R6).
    if (token.startsWith('-C') && token.length > 2) {
      opCwd = changeDirectory(opCwd, token.slice(2), state.env);
      continue;
    }
    if (wrapperName === 'sudo' && token.startsWith('-D') && token.length > 2) {
      opCwd = changeDirectory(opCwd, token.slice(2), state.env);
      continue;
    }
    if (token === '-C' || token === '--chdir' || (wrapperName === 'sudo' && token === '-D')) {
      opCwd = changeDirectory(opCwd, unfiltered[i + 1], state.env);
      continue;
    }
    // `env -S "<command>"` runs the string as a command (R5).
    if (wrapperName === 'env' && (token === '-S' || token === '--split-string' || token.startsWith('-S'))) {
      const program = token === '-S' || token === '--split-string' ? unfiltered[i + 1] : token.slice(2);
      if (program) operations.push(...removalOperations(program, depth + 1, opCwd, state.ctx, state.childEnv));
    }
  }
  const record: RecordOperation = (kind, targets, extra = {}, at = opCwd) => {
    operations.push({ kind, targets: targets.map(target => expandHome(target, state.env) ?? target), raw: raw.join(' '), cwd: at, ...extra });
  };

  if (name === 'install' || name === 'cp') recordInstall(name, rest, opCwd, state);

  if (name === 'cd' || name === 'pushd') {
    trackDirectory(rest, state);
    return operations;
  }

  // `export HOME=/x` changes it for the commands that follow (R7).
  if (name === 'export') {
    for (const token of rest) {
      const assignment = /^HOME=(.*)$/.exec(token);
            if (assignment) {
                state.env = { ...state.env, HOME: assignment[1] };
                state.childEnv = { ...state.childEnv, HOME: assignment[1] };
            }
    }
    return operations;
  }

  // A command word the shell computes, such as `$(which rm) -rf live`: the
  // executable is unknown, so a removal flag in the arguments makes it a removal
  // of the literal arguments.
  if (/[$`]/.test(name) && rest.some(token => isRecursiveFlag(token))) {
    record('rm', rest.filter(token => !token.startsWith('-') && !/[$`]/.test(token)));
    return operations;
  }

  // A command word that is more than one word is a command string, not a
  // program path (`env -S "<command>"` leaves it as the command word) (R5).
  if (/\s/.test(commandName)) {
    operations.push(...removalOperations(commandName, depth + 1, opCwd, state.ctx, state.childEnv));
    return operations;
  }

  // The here-string word, when the command reads its stdin as a program: a
  // shell or source with no `-c` and no script operand parses it as shell
  // code; an interpreter with no `-c`/`-e` flag and no script operand runs it
  // as its own language, so a word naming a dangerous removal of an unknown
  // target blocks (CORE-2986). Any other reader (cat, echo, a message flag,
  // a `-c` program that ignores stdin) makes the word data or ignored.
  if (hereWord !== null) {
    const hasOperand = rest.some(token => !token.startsWith('-'));
    if (SHELLS.has(name) || name === 'source' || name === '.') {
      const hasC = SHELLS.has(name) && rest.some(token => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(token));
      if (!hasC && !hasOperand) operations.push(...removalOperations(hereWord, depth + 1, opCwd, state.ctx, state.childEnv));
    } else {
      const interp = name.replace(/[0-9.]+$/, '');
      if (DATA_READERS.has(interp) && interp !== 'cat' && interp !== 'tee'
        && !rest.some(token => token === '--eval' || /^-[a-zA-Z]*[ceEr][a-zA-Z]*$/.test(token)) && !hasOperand
        && namesDangerousRemoval(hereWord)) record('rm', []);
    }
  }

  if (SHELLS.has(name) || name === 'eval') {
    const cIndex = name === 'eval' ? -1 : rest.findIndex(token => /^-[A-Za-z]*c[A-Za-z]*$/.test(token));
    if (name === 'eval' || cIndex >= 0) {
      const program = name === 'eval' ? rest.join(' ') : rest[cIndex + 1];
      if (program) operations.push(...removalOperations(program, depth + 1, opCwd, state.ctx, state.childEnv));
      return operations;
    }
    // `bash < script`, `bash script`: the program text comes from a file.
    const scriptToken = rest.find(token => !token.startsWith('-') && !token.startsWith('<'));
    const program = readScriptProgram(inputRedirect(raw) ?? scriptToken, state.cwd, state, operations);
    if (program !== null) operations.push(...removalOperations(program, depth + 1, opCwd, state.ctx, state.childEnv));
    return operations;
  }

  if (name === 'source' || name === '.') {
    const program = readScriptProgram(rest.find(token => !token.startsWith('-')), state.cwd, state, operations);
    if (program !== null) operations.push(...removalOperations(program, depth + 1, opCwd, state.ctx, state.childEnv));
    return operations;
  }

  if (name === 'parallel') {
    // `parallel rm -rf {} ::: a b`: each `:::`-separated group is a command.
    const groups: string[][] = [[]];
    for (const token of rest) {
      if (token === ':::') groups.push([]);
      else groups[groups.length - 1].push(token);
    }
    for (const group of groups) {
      if (group.length > 0) operations.push(...removalOperations(group.join(' '), depth + 1, opCwd, state.ctx, state.childEnv));
    }
    return operations;
  }

  // An interpreter program given on the command line (`python3 -c`, `node -e`)
  // is text no shell reads: when it names a dangerous removal its target is
  // unknown, and unknown blocks (CORE-2988). A program that names none is
  // untouched, so `python3 -c "print(1)"` stays allowed.
  {
    const interp = name.replace(/[0-9.]+$/, '');
    if (DATA_READERS.has(interp) && interp !== 'cat' && interp !== 'tee') {
      let program: string | null = null;
      if (interp === 'deno' && rest[0] === 'eval') program = rest[1] ?? null;
      else {
        const flagAt = rest.findIndex(token => token === '--eval' || /^-[a-zA-Z]*[ceEr][a-zA-Z]*$/.test(token));
        if (flagAt >= 0) program = rest[flagAt + 1] ?? null;
      }
      if (program && namesDangerousRemoval(program)) record('rm', []);
    }
  }

  if (name === 'git') return gitRemovalOperations(unfiltered, start, record, operations, depth, opCwd, state.ctx, state.env);

  if (name === 'rm') {
    const args = rest;
    const recursive = args.some(arg => isRecursiveFlag(arg));
    if (recursive) record('rm', args.filter(arg => !arg.startsWith('-')));
    return operations;
  }

  if (name === 'find') {
    const args = rest;
    const root = args.find(token => !token.startsWith('-') && !token.startsWith('(')) ?? '.';
    if (args.includes('-delete')) record('find-delete', [root]);
    for (let i = 0; i < args.length; i += 1) {
      if (!EXEC_ACTIONS.has(args[i])) continue;
      // The payload is a command, parsed the same way as any other. `{}` is the
      // file find selected, so it stands for find's start path: the search root
      // is what a removal there would destroy (R3).
      const payload: string[] = [];
      for (let j = i + 1; j < args.length; j += 1) {
        const token = args[j];
        if (token === ';' || token === '+' || token === '\\;') break;
        payload.push(token.split('{}').join(root));
      }
      if (payload.length === 0) continue;
      const nested = operationsFromSegment(payload, depth, { cwd: opCwd, ctx: state.ctx, env: state.childEnv, childEnv: state.childEnv });
      if (nested.some(op => op.kind !== 'warning') || payload.some(isDeleteWord)) record('find-delete', [root]);
    }
  }

  // An executable the parser cannot name, such as `./script.sh`: read it as a
  // script. This runs AFTER the known verbs, so `/usr/bin/git worktree remove`
  // and `/bin/rm -rf` are recognised by their basename, never read as a script.
  // One it cannot read is allowed: an unknown executable is not a removal (N4).
  if (commandName.includes('/')) {
    const program = readScriptProgram(commandName, state.cwd, state, operations);
    if (program !== null) operations.push(...removalOperations(program, depth + 1, opCwd, state.ctx, state.childEnv));
  }
  return operations;
}

interface HeredocOpener {
    delimiter: string;
    prefix: string;
    suffix: string;
    /** True when the delimiter was quoted (`<<'EOF'` or `<<\EOF`): the shell expands nothing in the body. */
    quoted: boolean;
}

/** A heredoc body is code unless it is plainly data (CORE-2911). Five rounds of
  * naming the data readers (python, node, ...) each left a reader the guard had
  * misjudged, so the rule is conservative: a body that names a removal is code, a
  * body that can run a command is code, a reader outside a short list is code, and
  * nothing in the command may be able to hand a body to a shell. Code is parsed in
  * place, where its `cd` and its holders are known; a target it computes is
  * unknown, and unknown blocks. */
/** Text that names a removal: the words the guard treats as a delete, the
  * `-delete` action of find, `git worktree remove`, and the library forms of
  * python, node, ruby, perl and deno. */
const REMOVAL_TEXT = /\b(rm|srm)\b|rm_rf|rm_r\b|rmdir|unlink|shred|trash|rmtree|rimraf|removedirs|remove_dir|remove_tree|Deno\.remove|FileUtils|rmSync|-delete\b|worktree\s+remove/;
/** Text that can run a command, so a body holding it is not data: calls that start
  * a process, a command substitution, a backtick. */
const RUNS_COMMANDS = /\b(system\w*|popen\w*|subprocess|spawn\w*|exec\w*|eval|child_process|shell_exec|passthru|proc_open|qx|ProcessBuilder)\b|`|\$[({]|%x/;
/** Text outside a body that can make a body shell input, or rebind the name of the
  * program that reads it: a shell, eval, source, exec, a wrapper, a function, an
  * alias, a link, a changed PATH, a dot-source, arithmetic. When the command holds
  * any of them, no body in it is data. */
const SHELLISH = /\b(sh|bash|dash|zsh|ksh\d*|mksh|ash|fish|csh|tcsh|busybox|eval|source|exec|xargs|parallel|function|alias|unalias|hash|ln|let|env|sudo|su|ssh|nohup|setsid|builtin|enable|declare|typeset|readonly|PATH|BASH_ENV)\b|\(\)|\(\(|\$\[|(^|[;&|]\s*|\n\s*)\.\s/;
/** The programs whose stdin may be data: cat and tee copy it, the others read it as
  * a program in their own language. Any other reader (make, at, crontab, a script)
  * may run its stdin as commands. A trailing version, as in `python3.11`, is
  * ignored. */
const DATA_READERS = new Set([
    'cat', 'tee', 'python', 'pypy', 'node', 'nodejs', 'deno', 'bun', 'tsx', 'ts-node',
    'perl', 'ruby', 'php', 'lua', 'luajit', 'Rscript', 'R', 'julia',
]);
/** What an interpreter may be given: flags that leave the program on stdin. */
const STDIN_PROGRAM_FLAGS = new Set(['-', '--', '-u', '-I', '-q', '-s', '-S']);
/** Wrappers that run their command unchanged: no shell, no change of directory. */
const DATA_WRAPPERS = new Set(['timeout', 'nice', 'nohup', 'command']);
/** A reader is named bare or by a system path: any other path can be a link to a
  * shell. */
const SYSTEM_READER_PATH = /^(\/usr\/local\/bin\/|\/usr\/bin\/|\/bin\/|\/opt\/homebrew\/bin\/)?[^/]+$/;

/** True when the text names a removal, as written or with quotes and backslashes
  * removed, so `r""m` is `rm`. */
function namesRemoval(text: string): boolean {
    return REMOVAL_TEXT.test(text) || REMOVAL_TEXT.test(text.replace(/['"\\]/g, ''));
}

/** The `<<` heredoc operators on one line, outside quotes, for a line that starts
  * inside `startQuote` (a quote left open by an earlier line). A here-string `<<<`
  * is no heredoc. `ambiguous` is set when a delimiter is not a plain word that bash
  * reads the same way (`<<P'Y'`, `<<P.Y`, an empty one). `quote` is the quote still
  * open at the line end. */
function heredocOpeners(line: string, startQuote: string | null): { openers: HeredocOpener[]; ambiguous: boolean; quote: string | null } {
    const openers: HeredocOpener[] = [];
    let ambiguous = false;
    let quote: string | null = startQuote;
    for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (quote) {
            if (ch === quote) quote = null;
            else if (ch === '\\' && quote === '"') i += 1;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            continue;
        }
        if (ch === '\\') {
            i += 1;
            continue;
        }
        if (ch !== '<' || line[i + 1] !== '<') continue;
        if (line[i + 2] === '<') {
            i += 2;
            continue;
        }
        let j = i + 2;
        if (line[j] === '-') j += 1;
        while (line[j] === ' ' || line[j] === '\t') j += 1;
        let delimiter = '';
        let escaped = false;
        const quoteChar = line[j] === "'" || line[j] === '"' ? line[j] : null;
        if (quoteChar) {
            j += 1;
            while (j < line.length && line[j] !== quoteChar) {
                delimiter += line[j];
                j += 1;
            }
            if (j >= line.length) ambiguous = true;
            j += 1;
        } else {
            if (line[j] === '\\') { escaped = true; j += 1; }
            while (j < line.length && /[A-Za-z0-9_-]/.test(line[j])) {
                delimiter += line[j];
                j += 1;
            }
        }
        if (!delimiter || (j < line.length && !/[\s;&|<>()]/.test(line[j]))) ambiguous = true;
        openers.push({ delimiter, prefix: line.slice(0, i), suffix: line.slice(j), quoted: quoteChar !== null || escaped });
        i = j - 1;
    }
    return { openers, ambiguous, quote };
}

/** The known data reader on the line and the file names it is given, or null when
  * the command is not one: a reader outside the list, or an argument that could hand
  * it code of its own (`python3 -c`, a script name, a variable word). cat and tee
  * take any file name. The names include a redirect target before the heredoc
  * (`cat > F <<'EOF'`), which stripRedirections drops. */
function dataReader(prefix: string): { reader: string; names: string[] } | null {
    const segments = tokenize(prefix);
    if (segments.length === 0) return null;
    const raw = segments[segments.length - 1];
    const tokens = stripRedirections(raw);
    const pool = [...tokens];
    const redirects: string[] = [];
    for (const token of raw) {
        const at = pool.indexOf(token);
        if (at >= 0) pool.splice(at, 1);
        else redirects.push(token);
    }
    const basename = (token: string): string => (token.split('/').pop() ?? token);
    let k = 0;
    while (k < tokens.length && DATA_WRAPPERS.has(basename(tokens[k]))) {
        k += 1;
        while (k < tokens.length && /^(-.*|\d+(\.\d+)?[smhd]?)$/.test(tokens[k])) k += 1;
    }
    if (k >= tokens.length || !SYSTEM_READER_PATH.test(tokens[k])) return null;
    const reader = basename(tokens[k]).replace(/[0-9.]+$/, '');
    if (!DATA_READERS.has(reader)) return null;
    const operands = tokens.slice(k + 1);
    if (reader === 'cat' || reader === 'tee') {
        if (operands.some((arg: string) => arg.includes('$'))) return null;
        return { reader, names: [...operands.filter((arg: string) => !arg.startsWith('-')), ...redirects] };
    }
    return operands.every((arg: string) => STDIN_PROGRAM_FLAGS.has(arg)) ? { reader, names: redirects } : null;
}

/** The data reader and the names a plain heredoc line writes or reads, or null
  * when the line is not plain: one heredoc, a known data reader, and nothing around
  * it that chains, pipes, groups, comments or continues it. Only that shape can hold
  * a data body. A redirect target after the delimiter counts as a name. */
function plainHeredoc(opener: HeredocOpener, openerCount: number): { reader: string; names: string[] } | null {
    const suffix = opener.suffix.replace(/\d*>&\d+/g, '');
    if (openerCount !== 1 || /[()`#\\]/.test(opener.prefix) || /[;&|]\s*$/.test(opener.prefix) || /[;&|()`#\\]/.test(suffix)) return null;
    const found = dataReader(opener.prefix);
    if (found === null) return null;
    const targets = tokenize(suffix).flat();
    const names = [...found.names, ...targets].map((name: string) => name.replace(/^\d*>{1,2}/, '')).filter((name: string) => name.length >= 2 && !/^[<>&0-9]+$/.test(name));
    return { reader: found.reader, names };
}

/** True when the body names no removal and cannot run a command. The text is
  * checked as written and with quotes and backslashes removed, so `r""m` is `rm`. */
function isDataBody(body: string[]): boolean {
    const text = body.join('\n');
    const flat = text.replace(/['"\\]/g, '');
    return !namesRemoval(text) && !RUNS_COMMANDS.test(text) && !RUNS_COMMANDS.test(flat);
}

/** True when the command that owns a heredoc carries a directory flag (`env -C`,
  * `sudo -D`, `--chdir`): its body runs somewhere the guard does not track. */
function changesDirectory(prefix: string): boolean {
    return tokenize(prefix).some((segment: string[]) => segment.some((token: string) => /^(--chdir|-[A-Za-z]*[CD])/.test(token)));
}

/** True when the text names a removal that can destroy a tree: a recursive
 * `rm`, `git worktree remove`, `find -delete`, or a library form. A bare `rm -f`
 * or `rmdir` names no such removal (CORE-2988): a direct `rm -f file` is allowed,
 * so the same words in a shell-read body or a multi-line `bash -c` program are too. */
function namesDangerousRemoval(text: string): boolean {
    const raw = String(text ?? '');
    const flat = raw.replace(/['"\\]/g, '');
    const hit = /rmtree|remove_tree|removeTree|removedirs|remove_dir|Deno\.remove|FileUtils|rmSync|rimraf|rm_rf|rm_r\b|srm\b|shred|trash-put/.test(flat)
        || /worktree\s+remove\b/.test(flat)
        || /\brm\s+-[a-zA-Z]*[rR]/.test(flat)
        || /\brm\s+--recursive\b/.test(flat)
        || /\bfind\b[^\n]*-delete\b/.test(flat);
    return hit || /worktree\s+remove\b/.test(raw) || /\brm\s+-[a-zA-Z]*[rR]/.test(raw) || /\brm\s+--recursive\b/.test(raw);
}

/** A target a string-building expression left behind (`%s`, `{}.format`): it is
 * not a path the author wrote, so a removal naming only such targets is unknown. */
function isJunkTarget(target: string): boolean {
    return /%[sd(%]|\{[^}]*\}/.test(String(target ?? '')) || String(target ?? '').startsWith('+');
}

/** The words of a command prefix, quotes stripped, for the message checks. */
function prefixWords(text: string): string[] {
    return String(text ?? '').split(/\s+/).filter(Boolean).map((word: string) => word.replace(/^["']|["']$/g, ''));
}

/** True when the words hold `git ... commit` or a `gh` invocation carrying a
 * `--body`/`--body-file` flag: the text it carries is a message, never a program. */
function messageCommandWords(words: string[]): boolean {
    const base = (word: string): string => (word.split('/').pop() ?? word);
    const gitAt = words.findIndex((word: string) => base(word) === 'git');
    const commitAt = words.findIndex((word: string, index: number) => index > gitAt && base(word) === 'commit');
    const gitCommit = gitAt >= 0 && commitAt > gitAt && words.some((word: string) => word === '-m' || word === '--message' || word.startsWith('--message=') || word === '-F' || word === '--file' || word.startsWith('--file=') || /^-[a-zA-Z]*[mF][a-zA-Z]*$/.test(word));
    const ghAt = words.findIndex((word: string) => base(word) === 'gh');
    const ghBody = ghAt >= 0 && words.some((word: string) => word === '--body' || word.startsWith('--body=') || word === '--body-file' || word.startsWith('--body-file='));
    return gitCommit || ghBody;
}

/** True when a heredoc's owner takes its body as a message: `git commit -F -` or
 * `gh ... --body-file -` reads it from stdin, and `git commit -m "$(cat <<EOF"`
 * / `gh ... --body "$(cat <<EOF"` captures a cat/tee body into the message. The
 * body is data in every case (CORE-2988). */
function messageHeredoc(prefix: string): boolean {
  // Only the last command segment owns the heredoc: `git commit -F - ; bash
  // <<EOF` feeds bash, not git, so a flat scan of the whole prefix must not
  // credit the earlier segment's message flag (CORE-2988 review F1).
  const segments = tokenize(prefix);
  const words = stripRedirections(segments[segments.length - 1] ?? []).map((token: string) => token.replace(/^["']|["']$/g, ''));
  const subAt = words.findIndex((word: string) => /^\$\((cat|tee)\b/.test(word) || /^`(cat|tee)\b/.test(word));
  if (subAt >= 0) return messageCommandWords(words.slice(0, subAt));
  const flagAt = words.findIndex((word: string) => word === '-F' || word === '--file' || word === '--file=-' || word === '-F-' || word === '--body-file' || word === '--body-file=-');
  if (flagAt < 0) return false;
  const joined = words[flagAt].endsWith('=-') || words[flagAt].endsWith('F-');
  return (joined || words[flagAt + 1] === '-') && messageCommandWords(words);
}

/** The text after the last top-level `;`, `&` or `|` (outside quotes and
 * substitutions): the command segment a `$(cat <<EOF` opener belongs to. */
function lastSegmentText(text: string): string {
  let quote = null;
  let depth = 0;
  let cut = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"') i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '$' && text[i + 1] === '(') { depth += 1; i += 1; continue; }
    if (ch === '(' && depth > 0) depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
    else if (depth === 0 && (ch === ';' || ch === '&' || ch === '|')) cut = i + 1;
  }
  return text.slice(cut);
}

/** A `$(cat <<EOF` opener inside a double-quoted message argument: the quote
 * scanner cannot see it (bash resets quoting inside `$( )`), so the split scan
 * synthesizes the opener when the text before `$(` is a message command. */
function messageSubstitutionOpener(line: string): HeredocOpener | null {
    const match = /\$\(\s*(cat|tee)\b[^<\n]*?<<(-)?[ \t]*(['"]?)([A-Za-z0-9_-]+)\3|`\s*(cat|tee)\b[^<\n]*?<<(-)?[ \t]*(['"]?)([A-Za-z0-9_-]+)\7/.exec(line);
    if (!match) return null;
    if (!messageCommandWords(prefixWords(lastSegmentText(line.slice(0, match.index))))) return null;
    const delimiter = match[4] ?? match[8];
    const quoted = (match[3] ?? match[7] ?? '') !== '';
    const at = line.indexOf('<<', match.index);
    return { delimiter, prefix: line.slice(0, at), suffix: line.slice(match.index + match[0].length), quoted };
}

/** True when a segment is a message command (`git commit -m/-F ...`, `gh ...
 * --body/--body-file ...`): its multi-line quoted argument is a message body. */
function isMessageSegment(raw: string[]): boolean {
    const tokens = stripRedirections(raw.filter((token: string) => !SHELL_KEYWORDS.has(token)));
    const start = commandIndex(tokens);
    if (start >= tokens.length) return false;
    return messageCommandWords(tokens.slice(start));
}

/** True when any segment in the text is a message command and every segment is. */
function allSegmentsMessage(text: string): boolean {
    const segments = tokenize(text).filter((segment: string[]) => segment.length > 0);
    return segments.length > 0 && segments.every((segment: string[]) => isMessageSegment(segment));
}

/** True when the program that reads a heredoc body is a shell: its body is shell
 * code parsed in place, so an empty parse means no dangerous removal, not an
 * unknown one. */
function shellReadsBody(prefix: string): boolean {
    const segments = tokenize(prefix);
    if (segments.length === 0) return false;
    const tokens = stripRedirections(segments[segments.length - 1]);
    const start = commandIndex(tokens);
    const name = (tokens[start] ?? '').split('/').pop() ?? '';
    return SHELLS.has(name);
}

/** True when a file a heredoc writes is consumed in the command outside its own
 * opener line: named again (or by a glob one of the names matches), except as a
 * message file (`git commit -F F`, `gh --body-file F`), or under a name a later
 * command runs by convention (a Makefile `make` runs, a git hook `git commit` fires). */
function fileConsumed(names: string[], lines: string[], openerLine: number, inBody: Set<number>): boolean {
  if (names.length === 0) return false;
  const outsideLines = lines.filter((_, index) => index !== openerLine && !inBody.has(index));
  // Dot segments and a relative run after a literal `cd` name the same file
  // (`/tmp/./note`, `cd /tmp; ./note`): resolve `.`/`..` lexically and track
  // absolute `cd` targets through the outside segments (CORE-2988 review F3).
  const normalize = (value: string): string => {
    const absolute = value.startsWith('/');
    const parts = [];
    for (const part of value.split('/')) {
      if (part === '' || part === '.') continue;
      if (part === '..') {
        if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop();
        else if (!absolute) parts.push('..');
        continue;
      }
      parts.push(part);
    }
    return (absolute ? '/' : '') + parts.join('/');
  };
  const base = (name: string): string => (name.split('/').pop() ?? name);
  const RUNNERS = new Set<string>(['bash', 'sh', 'dash', 'zsh', 'ksh', 'source', '.', 'eval', 'env', 'sudo', 'xargs', 'python', 'python3', 'node', 'perl']);
  const tokens = [];
  let dir = null;
  for (const segment of tokenize(outsideLines.join('\n'))) {
    const segTokens = stripRedirections(segment.filter((token: string) => !SHELL_KEYWORDS.has(token)));
    const start = commandIndex(segTokens);
    const cmdBase = (segTokens[start] ?? '').split('/').pop() ?? '';
    for (let i = 0; i < segTokens.length; i += 1) {
      const token = segTokens[i];
      tokens.push(token);
      const prev = (segTokens[i - 1] ?? '').split('/').pop() ?? '';
      const messageUse = (i > start && (segTokens[i - 1] === '-F' || segTokens[i - 1] === '--file' || segTokens[i - 1] === '--body-file'))
        || /^--(file|body-file)=/.test(token) || /^-F.+/.test(token);
      if (messageUse && names.some((name: string) => token === name || token.endsWith(`=${name}`) || token.slice(token.startsWith('-F') ? 2 : 0) === name)) continue;
      // A resolved (dot-segment / after-cd) match counts where the file would
      // run: command position or behind a runner. An exact token anywhere
      // counts as before, as does a glob anywhere.
      const runnable = i === start || RUNNERS.has(prev);
      for (const name of names) {
        if (token === name) return true;
        if (runnable) {
          if (normalize(token) === normalize(name)) return true;
          if (dir !== null && !token.startsWith('/') && normalize(`${dir}/${token}`) === normalize(name)) return true;
        }
        if ((token.includes('*') || token.includes('?')) && (globMatch(token, name) || globMatch(token.split('/').pop() ?? token, base(name)))) return true;
      }
    }
    if (cmdBase === 'cd' || cmdBase === 'pushd') {
      const target = segTokens.slice(start + 1).find((token: string) => !token.startsWith('-'));
      if (!target || target === '-') dir = null;
      else if (target.startsWith('/')) dir = normalize(target);
      else dir = dir !== null ? normalize(`${dir}/${target}`) : null;
    }
  }
  const wordIs = (word: string) => (token: string): boolean => base(token) === word;
  if (names.some((name: string) => ['Makefile', 'makefile', 'GNUmakefile'].includes(base(name))) && tokens.some(wordIs('make'))) return true;
  if (names.some((name: string) => name.includes('/.git/hooks/'))) {
    const gitAt = tokens.findIndex(wordIs('git'));
    if (gitAt >= 0 && tokens.slice(gitAt).some(wordIs('commit'))) return true;
  }
  return false;
}

/** Blank the heredoc bodies that are plainly data, so prose in them is never
  * parsed as a command line (CORE-2911). Every other body stays in the text and is
  * parsed in place, with the `cd` before it. A cat or tee body is data only when
  * the guard's own parse of it finds no removal either (`bodyHasRemoval`): the
  * regexes miss a split git alias and a computed command word. A body whose command
  * carries a directory flag is parsed as if a `cd` to an unknown directory came
  * first. `named` lists the bodies that stay in the text and name a removal, so the
  * caller can tell whether a shell reads one. A line the scan may read differently
  * from bash (a quote left open, `$'`, a continued line, an ambiguous delimiter)
  * returns the command unchanged and `bailed`: nothing is blanked. */
function splitDataHeredocs(command: string, bodyHasRemoval: (body: string) => boolean): { command: string; named: Array<{ text: string; shell: boolean }>; bailed: boolean } {
    const unchanged = { command, named: [] as Array<{ text: string; shell: boolean }>, bailed: true };
    // A `$'` on a scanned line makes the quote scan unreliable from there on, so
    // the scan bails at that line. A `$'` inside a heredoc body is never scanned:
    // body lines are consumed by the delimiter search below, so prose quoting
    // `$'` in a message or a notes file does not bail the whole command (CORE-2988).
    const lines = command.split('\n');
    const kept = [...lines];
    const heredocs: Array<{ opener: HeredocOpener; line: number; start: number; end: number; plain: { reader: string; names: string[] } | null }> = [];
    let quote: string | null = null;
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        if (line.includes("$'")) return unchanged;
        const scan = heredocOpeners(line, quote);
        quote = scan.quote;
        let { openers } = scan;
        if (openers.length === 0) {
            const synthesized = messageSubstitutionOpener(line);
            if (synthesized) openers = [synthesized];
        }
        if (scan.ambiguous || line.endsWith('\\') || (scan.openers.length > 0 && quote !== null)) return unchanged;
        if (openers.length === 0) {
            i += 1;
            continue;
        }
        const openerLine = i;
        i += 1;
        for (const opener of openers) {
            const start = i;
            while (i < lines.length && lines[i].trim() !== opener.delimiter) i += 1;
            heredocs.push({ opener, line: openerLine, start, end: i, plain: plainHeredoc(opener, openers.length) });
            if (i < lines.length) i += 1;
        }
    }
    const candidates = heredocs.filter(heredoc => heredoc.plain !== null && heredoc.end > heredoc.start);
    const inBody = new Set<number>();
    for (const heredoc of candidates) for (let k = heredoc.start; k < heredoc.end; k += 1) inBody.add(k);
    const outside = lines.filter((_: string, index: number) => !inBody.has(index)).join('\n');
    const canBeData = !SHELLISH.test(outside);
    const named: Array<{ text: string; shell: boolean }> = [];
    for (const heredoc of heredocs) {
        const body = lines.slice(heredoc.start, heredoc.end);
        const text = body.join('\n');
        const copier = heredoc.plain !== null && (heredoc.plain.reader === 'cat' || heredoc.plain.reader === 'tee');
        // A file the heredoc writes must not be consumed in the command: it may be
        // run or sourced there, and its body is then a program. A message file
        // (`git commit -F F`) is consumed as text, not as a program (CORE-2988).
        const written = heredoc.plain !== null && fileConsumed(heredoc.plain.names, lines, heredoc.line, inBody);
        // A body handed to git/gh as a message is data whatever it names -- unless
        // the delimiter is unquoted and the body carries a substitution the shell
        // expands (and runs) before git ever reads it (CORE-2988 review F1). The
        // same quoted-or-no-substitution rule as copierFile below.
        const message = body.length > 0 && messageHeredoc(heredoc.opener.prefix)
            && (heredoc.opener.quoted || (!text.includes('$(') && !text.includes('`')));
        // A cat/tee body copied into a file nothing runs is data even when its prose
        // names a removal (CORE-2988), unless an unquoted delimiter lets the shell
        // expand a substitution in it before the copy.
        const copierFile = copier && heredoc.plain !== null && heredoc.plain.names.length > 0 && (heredoc.opener.quoted || (!text.includes('$(') && !text.includes('`')));
        if (body.length > 0 && (message || (canBeData && heredoc.plain !== null && !written && (copierFile || (isDataBody(body) && !(copier && bodyHasRemoval(text))))))) {
            for (let k = heredoc.start; k < heredoc.end; k += 1) kept[k] = '';
            if (heredoc.end < lines.length) kept[heredoc.end] = '';
            continue;
        }
        if (body.length === 0) continue;
        if (changesDirectory(heredoc.opener.prefix)) kept[heredoc.start] = `cd "$XTRM_HEREDOC_DIR"; ${kept[heredoc.start]}`;
        if (namesRemoval(text)) named.push({ text, shell: shellReadsBody(heredoc.opener.prefix) });
    }
    return { command: kept.join('\n'), named, bailed: false };
}

/**
 * Removal operations in a shell command, in execution order.
 * `targets` is always an array; an empty array or an unresolved entry means the
 * path is not statically known, and `cwd` says what a relative one is relative to.
 */
export function removalOperations(
    command: string,
    depth = 0,
    cwd: string | null = null,
    ctx: ParseContext | null = null,
    env: NodeJS.ProcessEnv | null = null,
): RemovalOperation[] {
  const context: ParseContext = ctx ?? { visited: new Set<string>(), deadline: Date.now() + PARSE_BUDGET_MS, expired: false };
  const operations: RemovalOperation[] = [];
  // Past the cap the text is checked for a removal verb but not parsed, so a
  // literal target deeper than the cap blocks as an unbounded one instead of
  // slipping through (audit round 3).
  if (depth > MAX_NESTING) {
    if (mentionsRemovalVerb(command)) {
      operations.push({ kind: 'rm', targets: [], raw: String(command), cwd: cwd ?? undefined });
    }
    return operations;
  }
  const inherited = env ?? { ...process.env };
    // `env` expands `~` for this shell; `childEnv` is what a nested program sees.
    const state: ParseState = { cwd, ctx: context, env: inherited, childEnv: inherited };
  let text = command;
  let named: Array<{ text: string; shell: boolean }> = [];
  let bailed = false;
  if (typeof text === 'string' && text.includes('<<')) {
    // A cat or tee body is data only when the guard's own parse finds no removal in
    // it: parse it on a fresh visited set so that probing does not hide a script
    // from the parse in place.
    const bodyHasRemoval = (body: string): boolean => {
      const probe: ParseContext = { ...context, visited: new Set<string>() };
      const found = removalOperations(body, depth + 1, null, probe, state.childEnv);
      context.expired = context.expired || probe.expired;
      return found.length > 0;
    };
    const split = splitDataHeredocs(text, bodyHasRemoval);
    text = split.command;
    named = split.named;
    bailed = split.bailed;
  }
  // Text that names a removal no shell reads (a library call, a string built to be
  // run later) is a removal of an unknown target, and unknown blocks.
  const unknownRemoval = (raw: string, at: string | null): RemovalOperation => ({ kind: 'rm', targets: [], raw: String(raw), cwd: at ?? undefined });
  for (const raw of tokenize(text)) {
    // A quoted string that spans lines and names a removal is code: it may be fed
    // to a shell later (`eval "$x"`), so it is parsed with the cwd in effect here.
    for (const token of raw) {
      // A message argument (`git commit -m`, `gh --body`) is text even when it
      // spans lines and names a removal (CORE-2988).
      if (token.includes('\n') && namesRemoval(token) && !isMessageSegment(raw)) {
        const own = removalOperations(token, depth + 1, state.cwd, context, state.childEnv);
        operations.push(...own);
        if (own.length === 0 && namesDangerousRemoval(token)) operations.push(unknownRemoval(token, state.cwd));
      }
    }
    operations.push(...operationsFromSegment(raw, depth, state));
  }
  for (const entry of named) {
    const own = removalOperations(entry.text, depth + 1, cwd, context, state.childEnv);
    // Text no shell reads that names a dangerous removal is an unknown target
    // (CORE-2988): an empty parse, or one whose only targets are string-built
    // junk. A shell-read body is parsed in place above, so its empty parse is
    // authoritative -- `rm -f`/`rmdir` there is not a removal of a tree.
    if (!entry.shell && namesDangerousRemoval(entry.text)
      && (own.length === 0 || own.every(op => op.kind === 'warning' || op.targets.length === 0 || op.targets.every(isJunkTarget)))) {
      operations.push(unknownRemoval(entry.text, cwd));
    }
  }
  if (bailed && operations.length === 0 && namesDangerousRemoval(String(text)) && !allSegmentsMessage(text)) operations.push(unknownRemoval(text, cwd));
  for (const program of substitutionPrograms(text)) {
    operations.push(...removalOperations(program, depth + 1, cwd, context, state.childEnv));
  }
  // A process substitution runs its program (parsed above), and when a shell
  // with no program of its own reads it -- `source <(...)`, `bash < <(...)`,
  // `tee >(bash)` -- the program's output is shell code whose text the guard
  // cannot see: unknown, and unknown blocks (CORE-2986).
  for (const sub of processSubstitutions(text)) {
    const inner = removalOperations(sub.program, depth + 1, cwd, context, state.childEnv);
    operations.push(...inner);
    const before = tokenize(text.slice(0, sub.at));
    const outerShell = sub.kind === '<' ? bareShellName(before[before.length - 1] ?? []) : null;
    const programSegments = tokenize(sub.program);
    const innerShell = bareShellName(programSegments[0] ?? []);
    if ((outerShell !== null || innerShell !== null) && inner.length === 0) operations.push(unknownRemoval(sub.program, cwd));
  }
  return operations;
}

/** Token-level removal check on text that is not parsed further (the nesting
 * cap). It asks whether the words name a removal, so a quoted argument still
 * does not count (N3). */
function mentionsRemovalVerb(text: string): boolean {
  let remaining = String(text ?? '');
  // A `bash -c` at the cap hides one more level, so follow the wrapper chain a
  // bounded number of rounds without parsing the rest of the command.
  for (let round = 0; round < 8 && remaining; round += 1) {
    let program = null;
    for (const raw of tokenize(remaining)) {
      const tokens = stripRedirections(raw);
      const start = commandIndex(tokens);
      const name = (tokens[start] ?? '').split('/').pop() ?? '';
      const rest = tokens.slice(start + 1);
      if (name === 'rm' && rest.some(arg => isRecursiveFlag(arg))) return true;
      if (name === 'find' && (rest.includes('-delete') || (rest.includes('rm') && rest.some(arg => EXEC_ACTIONS.has(arg))))) return true;
      if (name === 'git' && rest.some((arg, index) => arg === 'worktree' && rest[index + 1] === 'remove')) return true;
      if (SHELLS.has(name) || name === 'eval') {
        const cIndex = name === 'eval' ? -1 : rest.findIndex(arg => /^-[A-Za-z]*c[A-Za-z]*$/.test(arg));
        const nested = name === 'eval' ? rest.join(' ') : rest[cIndex + 1];
        if (nested) program = nested;
      }
    }
    if (!program) return false;
    remaining = program;
  }
  return false;
}

function gitIn(cwd: string | null, args: string[]): string | null {
  if (!cwd) return null;
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 1500 } as const);
  if (result.error || result.status !== 0) return null;
  return result.stdout ?? '';
}

/** Every worktree the repository the command runs in registers. Used only to
 * bound a target whose path the shell decides; a literal target is judged
 * against the holders themselves, whatever repo they work in (R1). */
function registeredWorktrees(cwd: string | null): string[] {
  const output = cwd ? gitIn(cwd, ['worktree', 'list', '--porcelain']) : null;
  if (!output) return [];
  return output.split('\n')
    .filter(line => line.startsWith('worktree '))
    .map(line => canonicalPath(line.slice('worktree '.length).trim()))
    .filter(Boolean);
}

/** Match one path component against a `*`/`?` pattern, without building a
 * RegExp from file-system text. Linear backtracking, no nested quantifiers, so a
 * hostile file name cannot stall the guard. */
function globMatch(pattern: string, name: string): boolean {
	let p = 0;
	let n = 0;
	let star = -1;
	let resume = 0;
	while (n < name.length) {
		if (p < pattern.length && (pattern[p] === '?' || pattern[p] === name[n])) {
			p += 1;
			n += 1;
		} else if (p < pattern.length && pattern[p] === '*') {
			star = p;
			p += 1;
			resume = n;
		} else if (star >= 0) {
			p = star + 1;
			resume += 1;
			n = resume;
		} else {
			return false;
		}
	}
	while (p < pattern.length && pattern[p] === '*') p += 1;
	return p === pattern.length;
}
/**
 * A target whose only unresolved part is a glob in its final component is
 * expanded against the filesystem, so `./*.log` is judged by the files it
 * matches while `.xtrm/worktrees/*` still matches a live tree (R1). null means
 * it is not that shape and the bound rule applies.
 */
export function expandTrailingGlob(target: string, cwd: string | null): string[] | null {
    // `<d>/out/*/` names directories: expanding the cleaned target and resolving
    // each match through realpath follows any symlinked match (F-4).
    const cleaned = target.replace(/\/+$/, '') || '/';
    if (!/[*?]/.test(cleaned)) return null;
    const slash = cleaned.lastIndexOf('/');
    const dirPart = slash < 0 ? '.' : (cleaned.slice(0, slash) || '/');
    const pattern = cleaned.slice(slash + 1);
  if (!pattern || targetIsUnresolved(dirPart) || /[$`[\]{}]/.test(pattern)) return null;
  const dir = isAbsolute(dirPart) ? canonicalPath(dirPart) : (cwd ? canonicalPath(resolve(cwd, dirPart)) : null);
  if (!dir) return null;
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return null;
  }
	return entries.filter((entry) => globMatch(pattern, entry)).map((entry) => canonicalPath(`${dir}/${entry}`));
}

