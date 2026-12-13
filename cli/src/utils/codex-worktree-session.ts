import kleur from 'kleur';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

import {
    buildCodexDetachedOutcome,
    buildCodexRuntimeArgs,
    checkCodexPassthrough,
} from '../core/codex-runtime.js';
import {
    codexTrustProfile,
    ensureCodexTrustProfile,
    findCodexSession,
    removeCodexTrustProfile,
    writeCodexWorktreeSession,
    type CodexTrustProfile,
} from '../core/codex-session.js';
import { buildDispatcherEnvWithResolution, recordDispatcherBinding, type DispatcherIdentityDeps } from '../core/dispatcher-identity.js';
import { panePath } from '../core/pane-path.js';
import { preflightLaunchIdentity, resolveLaunchIdentity } from '../core/launch-identity.js';
import { resolveGitEmail } from '../core/git-identity.js';
import { buildSessionIdentityEnv, resolveCurrentTmuxSessionIdentity, type TmuxSessionIdentity } from '../core/session-identity.js';
import {
    buildRefusedLaunchOutcome,
    checkStructuredLaunchOptions,
    checkStructuredLaunchPaths,
    emitLaunchRefusal,
    LIVE_SESSION_LISTING_FORMAT,
    parseLiveTmuxSessionListing,
    sanitizeRuntimeVersion,
} from '../core/launch-outcome.js';
import { gateLaunchOnHostBudget } from '../core/host-budget.js';
import {
    buildAgentEnv,
    chooseAttachCommand,
    compactLaunchMeta,
    invalidLayoutMessage,
    isProjectPackSkillPath,
    parseSpecialistJson,
    projectPackSkillName,
    resolveRequestedSkills,
    shellQuote,
    shouldFollowPlacedPane,
    withPaneUnsets,
} from './worktree-session.js';
import { canonicalWorktreePath, removeLaunchLedger, taskForRole, writeLaunchLedger } from '../core/session-launch.js';
import { callerProcessIds, describeLiveness, worktreeInUse } from '../core/worktree-liveness.js';
import type { ExistingWorktree } from './worktree-session.js';
import { applyPaneOptions, relationshipPaneOptions } from './worktree-session.js';
import { withRestoredDispatcher } from '../core/dispatcher-identity.js';
import { ensureAgentsSkillsSymlink } from '../core/skills-scaffold.js';
import { fetchWorktreeBase } from './worktree-base.js';
import {
    dispatchedCaller,
    placementCreateArgs,
    placementTargetRefusal,
    resolvePlacement,
} from './tmux-placement.js';

export interface CodexWorktreeSessionOptions {
    /** CORE-2920: operator override of the host budget gate; the reason is journaled. */
    overrideHostBudget?: string;
    name?: string;
    role?: string;
    issue?: string;
    prompt?: string;
    model?: string;
    skills?: string[];
    attach?: boolean;
    json?: boolean;
    yolo: boolean;
    passthrough?: string[];
    /** Explicit branch start point (e.g. origin/stable). Default: fresh origin/<default>, fetched first (CORE-2340). */
    base?: string;
    /** Open as a detached new window in the caller's tmux session (CORE-2390). */
    window?: boolean;
    /** Force a fresh detached tmux session (CORE-2829). */
    newSession?: boolean;
    /** Split into an existing tmux window: session:window, window name, or pane id (CORE-2829). */
    pane?: string;
    /** Place in window <name> of the resolved session, creating it when missing (CORE-2843, CORE-2847). */
    windowName?: string;
    /** Do not switch the client to the placed pane (CORE-2851); default: an interactive targeted launch follows. */
    follow?: boolean;
    /** Place in the first workers* window with capacity, or create the next workers window (CORE-2829). */
    workers?: boolean;
    /** Tmux session used as the placement target (CORE-2829). */
    session?: string;
    /** Tmux layout for --pane/--workers (CORE-2829). */
    layout?: string;
    /**
     * Dispatcher-identity probing seam (CORE-2726), as in WorktreeSessionOptions:
     * a launcher test pins its own process table and environment readers instead
     * of depending on the host's real ancestors. Omitted in production.
     */
    dispatcherDeps?: DispatcherIdentityDeps;
    /**
     * CORE-2831: the Substrate participant this launch stamps as `@agent_dispatcher`
     * (`--dispatcher`). When absent, the caller's own `SUBSTRATE_HOLDER` is its
     * declared identity; a caller with neither leaves the dispatcher unset.
     */
    dispatcherParticipant?: string;
    /** CORE-2775: start a FRESH Codex session in this existing worktree (`xt attach --fresh`); nothing is created or removed. */
    existingWorktree?: ExistingWorktree;
    /** CORE-2792: the environment the identity resolver reads; see WorktreeSessionOptions.identityEnv. */
    identityEnv?: NodeJS.ProcessEnv;
}

const SESSION_DISCOVERY_TIMEOUT_MS = 15_000;
const SESSION_DISCOVERY_POLL_MS = 100;

function slugify(value: string): string {
    const slug = value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    return slug.slice(0, 64) || 'codex';
}

function gitRoot(cwd: string): string | null {
    const result = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, stdio: 'pipe', encoding: 'utf8' });
    return result.status === 0 ? (result.stdout ?? '').trim() || null : null;
}

function mainGitRoot(cwd: string): string | null {
    const result = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd, stdio: 'pipe', encoding: 'utf8' });
    if (result.status !== 0) return null;
    const raw = (result.stdout ?? '').trim();
    if (!raw) return null;
    const common = path.isAbsolute(raw) ? raw : path.resolve(cwd, raw);
    return common.endsWith(`${path.sep}.git`) ? path.dirname(common) : common;
}

function resolveCodexExecutable(): string | null {
    const result = spawnSync('sh', ['-c', 'command -v "$1"', 'xtrm', 'codex'], {
        stdio: 'pipe',
        encoding: 'utf8',
    });
    const executable = (result.stdout ?? '').trim();
    const absolute = executable ? path.resolve(process.cwd(), executable) : '';
    return result.status === 0 && path.basename(absolute) === 'codex'
        ? absolute
        : null;
}

/**
 * The identity of the session a `--window` worker joins (CORE-2390). A caller inside tmux
 * reports its own session; a caller outside tmux (CORE-2802) reports the session the
 * placement rule resolved from its identity, so the pane is not left anonymous.
 */
function callerSessionIdentity(session: string | undefined, socketArgs: string[]): TmuxSessionIdentity {
    // The session the launch actually lands in wins over the tmux client's session: with two
    // clients on different sessions, the pane joins the resolved one, so its identity must be
    // the exported one (CORE-2802 review). Probes carry the caller's socket, because an
    // unbound probe can answer for another server.
    const socket = socketArgs;
    const probe = (args: string[]): string => {
        const result = spawnSync('tmux', [...socket, ...args], { stdio: 'pipe', encoding: 'utf8' });
        return result.status === 0 ? (result.stdout ?? '').trim() : '';
    };
    if (session) {
        const sessionId = probe(['display-message', '-p', '-t', session, '-F', '#{session_id}']);
        const sessionName = probe(['display-message', '-p', '-t', session, '-F', '#{session_name}']);
        if (sessionId) return { sessionId, sessionName: sessionName || null, socket: socket[1] ?? null };
    }
    const current = resolveCurrentTmuxSessionIdentity();
    return current.sessionId ? { ...current, socket: socket[1] ?? null } : { sessionId: null, sessionName: null };
}

function createdPaneId(stdout: string | undefined): string {
    const lines = String(stdout ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const last = lines.at(-1) ?? '';
    return /^%\d+$/.test(last) ? last : '';
}

/** The window a placed pane belongs to (CORE-2829). Null when tmux cannot answer. */
function resolvePaneWindowId(paneId: string, socketArgs: string[]): string | null {
    if (!/^%\d+$/.test(paneId)) return null;
    const result = spawnSync('tmux', [...socketArgs, 'display-message', '-p', '-t', paneId, '#{window_id}'], {
        encoding: 'utf8', stdio: 'pipe',
    });
    const windowId = (result.stdout ?? '').trim();
    return result.status === 0 && /^@\d+$/.test(windowId) ? windowId : null;
}

function codexBufferCommand(buffer: string): string {
    const script = [
        "const { execFileSync, spawnSync } = require('node:child_process')",
        "const path = require('node:path')",
        'const buffer = process.argv[1]',
        "const cleanup = () => spawnSync('tmux', ['delete-buffer', '-b', buffer], { stdio: 'ignore' })",
        "for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => { cleanup(); process.exit(1) })",
        "execFileSync('tmux', ['wait-for', '-S', `${buffer}-consumer-ready`])",
        "execFileSync('tmux', ['wait-for', `${buffer}-ready`], { timeout: 5000, killSignal: 'SIGTERM', stdio: 'ignore' })",
        "const raw = execFileSync('tmux', ['show-buffer', '-b', buffer], { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 })",
        'cleanup()',
        'const payload = JSON.parse(raw)',
        "if (typeof payload.runtimeCmd !== 'string' || path.basename(payload.runtimeCmd) !== 'codex' || !path.isAbsolute(payload.runtimeCmd) || !Array.isArray(payload.runtimeArgs) || payload.runtimeArgs.some((arg) => typeof arg !== 'string')) process.exit(2)",
        "const result = spawnSync(payload.runtimeCmd, payload.runtimeArgs, { stdio: 'inherit' })",
        'if (result.error) throw result.error',
        'process.exit(result.status ?? 1)',
    ].join(';');
    return [process.execPath, '-e', script, buffer].map(shellQuote).join(' ');
}

function skillNames(paths: string[]): string[] {
    return paths.map((skillPath) => {
        const name = path.basename(skillPath) === 'SKILL.md'
            ? path.basename(path.dirname(skillPath))
            : path.basename(skillPath);
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)) {
            throw new Error(`invalid Codex skill name '${name}'`);
        }
        return name;
    });
}

function renderCodexTask(role: string, issue: string, cwd: string): string {
    const result = spawnSync('sp', [
        'render-task', role,
        '--issue-ref', issue,
        '--cwd', cwd,
        '--context-depth', '3',
        '--surface', 'codex',
    ], { cwd, stdio: 'pipe', encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    let parsed: unknown;
    try { parsed = JSON.parse(result.stdout ?? ''); } catch { /* handled below */ }
    const output = parsed as { ok?: unknown; initial_prompt?: unknown; error?: { code?: unknown; message?: unknown } } | undefined;
    if (result.status !== 0 || output?.ok !== true || typeof output.initial_prompt !== 'string') {
        const code = typeof output?.error?.code === 'string' ? output.error.code : 'render_failed';
        const message = typeof output?.error?.message === 'string' ? output.error.message : 'invalid Specialists response';
        throw new Error(`role '${role}': ${code}: ${message}`);
    }
    return output.initial_prompt;
}

export function cleanupCreatedLaunch(
    mainRoot: string,
    worktreePath: string,
    branchName: string,
    sessionName: string,
    socketArgs: string[],
    buffer?: string,
    profile?: CodexTrustProfile,
    // CORE-2827 review: a branch this launch did not create is not this launch's to delete,
    // the same rule the pi/claude cleanup applies.
    deleteBranch = true,
    // CORE-2829: a targeted launch removes the one pane it placed, never the session hosting it.
    paneId: string | null = null,
): void {
    // Cleanup runs on the server the seat was created on (CORE-2802 review): an unbound
    // kill-session would end a same-named session on the default server instead.
    if (buffer) spawnSync('tmux', [...socketArgs, 'delete-buffer', '-b', buffer], { stdio: 'ignore' });
    if (paneId === null) {
        spawnSync('tmux', [...socketArgs, 'kill-session', '-t', `=${sessionName}`], { stdio: 'ignore' });
    } else if (paneId) {
        spawnSync('tmux', [...socketArgs, 'kill-pane', '-t', paneId], { stdio: 'ignore' });
    }
    // CORE-2820: the ledger can be stale, and the path it names may since have been
    // reused by another session. Never force-remove a tree that still has a live
    // holder; this launch chain is exempt, everyone else is named and left in place.
    // The tree, its branch and its trust profile all stay: whoever holds the tree owns them.
    const liveness = worktreeInUse(worktreePath, { exemptPids: callerProcessIds() });
    if (liveness.live) {
        process.stderr.write(kleur.yellow(
            `  ⚠ codex launch cleanup refused; ${describeLiveness(liveness)}\n`
            + `    Left '${worktreePath}' and branch '${branchName}' in place\n`,
        ));
        return;
    }
    // Resolved before the directory goes (CORE-2792 review, item 4): the ledger is
    // keyed by the canonical path, which realpath cannot answer for a removed dir.
    const ledgerPath = canonicalWorktreePath(worktreePath);
    const removal = spawnSync('git', ['worktree', 'remove', '--force', worktreePath], { cwd: mainRoot, stdio: 'pipe' });
    if (removal.status === 0 || !existsSync(worktreePath)) removeLaunchLedger(os.homedir(), ledgerPath);
    if (deleteBranch) spawnSync('git', ['branch', '-D', branchName], { cwd: mainRoot, stdio: 'pipe' });
    if (profile) removeCodexTrustProfile(profile, worktreePath);
}

async function waitForCodexSession(sessionsRoot: string, cwd: string, launchedAfterMs: number) {
    const deadline = Date.now() + SESSION_DISCOVERY_TIMEOUT_MS;
    while (Date.now() <= deadline) {
        const session = findCodexSession({ sessionsRoot, cwd, launchedAfterMs });
        if (session) return session;
        await new Promise((resolve) => setTimeout(resolve, SESSION_DISCOVERY_POLL_MS));
    }
    return null;
}

export async function launchCodexWorktreeSession(opts: CodexWorktreeSessionOptions): Promise<void> {
    const attach = opts.attach ?? true;
    const existing = opts.existingWorktree;
    // A fresh session's branch is created below by this launch (a pre-existing one is refused);
    // a reused worktree keeps the branch it already had.
    const branchCreatedByLauncher = !existing;
    // CORE-2829: a targeted launch owns one pane, not the whole session hosting it. Cleanup
    // therefore kills the pane it created once that pane exists; only an untargeted launch
    // rolls back by killing the session it created.
    let createdPaneForCleanup: string | null = null;
    const killCreatedTarget = (sessionName: string, socketArgs: string[]): void => {
        if (createdPaneForCleanup === null) {
            spawnSync('tmux', [...socketArgs, 'kill-session', '-t', `=${sessionName}`], { stdio: 'ignore' });
            return;
        }
        if (createdPaneForCleanup) {
            spawnSync('tmux', [...socketArgs, 'kill-pane', '-t', createdPaneForCleanup], { stdio: 'ignore' });
        }
    };
    // A fresh session never created its worktree, branch or trust profile, so a failed start removes none of them.
    const cleanupLaunch = existing
        ? (_mainRoot: string, _worktreePath: string, _branchName: string, sessionName: string, socketArgs: string[], buffer?: string): void => {
            if (buffer) spawnSync('tmux', [...socketArgs, 'delete-buffer', '-b', buffer], { stdio: 'ignore' });
            killCreatedTarget(sessionName, socketArgs);
        }
        : (
            mainRoot: string,
            worktreePath: string,
            branchName: string,
            sessionName: string,
            socketArgs: string[],
            buffer?: string,
            profile?: CodexTrustProfile,
        ): void => cleanupCreatedLaunch(
            mainRoot, worktreePath, branchName, sessionName, socketArgs, buffer, profile, branchCreatedByLauncher,
            createdPaneForCleanup,
        );
    const structured = Boolean(opts.json);
    const fail: (reasonCode: string, message: string) => never = (reasonCode, message) => {
        emitLaunchRefusal({ structured, runtime: 'codex', reasonCode, summary: message });
        console.error(kleur.red(`\n  ✗ ${message}\n`));
        process.exit(1);
    };
    const optionCheck = checkStructuredLaunchOptions({
        json: structured,
        attach,
        reuse: false,
        sessionSlug: opts.name,
    });
    if (!optionCheck.ok) fail(optionCheck.reasonCode, optionCheck.error);
    if (opts.role && opts.issue && opts.prompt) fail('issue_prompt_conflict', '--issue and --prompt are mutually exclusive with --role');
    const layoutError = invalidLayoutMessage(opts.layout);
    if (layoutError) fail('invalid_layout', layoutError);
    const window = Boolean(opts.window);
    if (window && opts.newSession) fail('window_new_session_conflict', '--window cannot combine with --new-session');
    // CORE-2802: one placement rule (docs/tmux-placement.md). The target session comes from the
    // flag, the caller's own identity, then the configured default — the same order, and the
    // same function, as pi and claude. The socket that decision was made on is part of the
    // result, so every later call for this seat uses that server.
    const resolvedPlacement = resolvePlacement({
        role: opts.role,
        pane: opts.pane,
        workers: opts.workers,
        window,
        windowName: opts.windowName,
        session: opts.session,
        layout: opts.layout,
        follow: opts.follow,
        newSession: opts.newSession,
        insideTmux: Boolean(process.env.TMUX),
    });
    // CORE-2826 review: a placement the resolver refuses has no target to place. It runs
    // before repository discovery, so it costs no worktree, branch or pane.
    if (resolvedPlacement.refusal) {
        if (structured) {
            process.stdout.write(`${JSON.stringify(buildRefusedLaunchOutcome({
                runtime: 'codex',
                reasonCode: resolvedPlacement.refusal.reasonCode,
                summary: resolvedPlacement.refusal.message,
                placement: resolvedPlacement.refusal.placement,
            }))}\n`);
        }
        console.error(kleur.red(`\n  ✗ ${resolvedPlacement.refusal.message}\n`));
        process.exit(1);
    }
    const placementRefusal = placementTargetRefusal(resolvedPlacement);
    const refusalCode = resolvedPlacement.kind === 'pane'
        ? 'placement_target_unavailable'
        : 'placement_requires_session';
    if (placementRefusal) fail(refusalCode, placementRefusal);
    // Codex keeps its historical default: inside tmux a bare launch still opens its own
    // session. A current-pane placement therefore maps to a new session; the explicit
    // placement flags are unaffected.
    const placement = resolvedPlacement.kind === 'current'
        ? { ...resolvedPlacement, kind: 'session' as const }
        : resolvedPlacement;
    // CORE-2843: a named-window placement is the workers semantics on a caller-chosen
    // window, so codex treats it as window + targeted exactly like 'workers'.
    const placementWindow = placement.kind === 'window' || placement.kind === 'workers' || placement.kind === 'named-window';
    const placementTargeted = placement.kind === 'pane' || placement.kind === 'workers' || placement.kind === 'named-window';
    const effectiveWindow = window || placementWindow;
    const createsSession = placement.kind === 'session';
    // A targeted launch starts with no pane to remove and must never roll back by killing a
    // session it did not create; the empty string is the "pane not placed yet" state.
    createdPaneForCleanup = createsSession ? null : '';
    const seatSocket = placement.socketArgs;
    const callerSession = placement.session;
    // CORE-2826: the missing-session refusal (window_requires_session) and the placed-pane
    // outcome both live in the placement resolver, so neither is re-decided here.

    const passthrough = checkCodexPassthrough(opts.passthrough ?? []);
    if (!passthrough.ok) fail('passthrough_refused', passthrough.error);
    const executable = resolveCodexExecutable();
    if (!executable) fail('runtime_not_found', 'Could not resolve an absolute Codex executable');

    const cwd = process.cwd();
    const currentRoot = gitRoot(cwd);
    const mainRoot = mainGitRoot(cwd);
    if (!currentRoot || !mainRoot) fail('not_a_git_repository', 'Not inside a git repository');
    if (currentRoot !== mainRoot && !existing) fail('nested_worktree', 'Refusing to create a nested worktree from an existing worktree');
    // CORE-2920: the host budget (I4), after the cheap argument and repository checks and before any worktree, branch or pane exists. Later refusals (runtime, paths) can still follow an override.
    gateLaunchOnHostBudget({ runtime: 'codex', structured, overrideReason: opts.overrideHostBudget, issue: opts.issue, name: opts.name });

    const slug = existing?.slug ?? opts.name ?? randomBytes(2).toString('hex');
    const branchName = existing ? existing.branch : `xt/${slug}`;
    const worktreePath = existing
        ? existing.path
        : path.join(mainRoot, '.xtrm', 'worktrees', `${path.basename(mainRoot)}-xt-codex-${slugify(slug)}`);
    const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    const trustProfile = codexTrustProfile(codexHome, worktreePath);
    const pathCheck = existing ? { ok: true as const } : checkStructuredLaunchPaths({ json: structured, worktreePath, branchName });
    if (!pathCheck.ok) fail('invalid_launch_path', pathCheck.error);
    const refCheck = spawnSync('git', ['check-ref-format', '--branch', branchName], { cwd: mainRoot, stdio: 'pipe' });
    if (refCheck.status !== 0) fail('invalid_branch_name', `invalid worktree branch '${branchName}'`);
    const existingBranch = spawnSync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], {
        cwd: mainRoot,
        stdio: 'pipe',
    });
    if (existing) {
        if (!existsSync(worktreePath)) fail('worktree_not_found', `Worktree ${worktreePath} does not exist; nothing to start a fresh session in`);
    } else {
        if (existingBranch.status === 0) fail('branch_exists', `Worktree branch already exists: ${branchName}`);
        if (existingBranch.status !== 1) fail('branch_probe_failed', `Could not verify worktree branch ownership: ${branchName}`);
        if (existsSync(worktreePath)) fail('worktree_path_exists', `Worktree path already exists: ${worktreePath}`);
    }

    // CORE-2528: decide BEFORE the worktree and branch are created, and before
    // `sp view` runs: an invalid role name, an unmapped supervisor activation or
    // an explicit reviewer without its App must not leave state behind.
    const identityPreflight = preflightLaunchIdentity({ roleName: opts.role, cwd: mainRoot });
    if (identityPreflight.refused) fail('identity_refused', identityPreflight.refused);
    if (identityPreflight.warning) process.stderr.write(`xt: ${identityPreflight.warning}\n`);

    let roleName: string | undefined;
    let developerInstructions: string | undefined;
    let selectedModel = opts.model;
    let requestedSkills: string[] = [];
    let roleSkillPaths: string[] = [];
    let prompt = opts.prompt;
    try {
        // SEC-03: initial --skill resolution lives inside the normalized
        // catch so ambiguity/not-found never escapes with a stack.
        requestedSkills = resolveRequestedSkills(mainRoot, opts.skills ?? [], 'codex');
        if (opts.role) {
            roleName = opts.role;
            const view = spawnSync('sp', ['view', opts.role, '--raw', '--surface', 'codex'], {
                cwd: mainRoot, stdio: 'pipe', encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
            });
            if (view.status !== 0) throw new Error((view.stderr ?? '').trim() || `role '${opts.role}' not found`);
            const role = parseSpecialistJson(opts.role, view.stdout ?? '', mainRoot);
            developerInstructions = role.systemPrompt;
            selectedModel ??= role.model;
            roleSkillPaths = role.skillPaths;
            if (opts.issue && !existing) {
                prompt = renderCodexTask(opts.role, opts.issue, mainRoot);
            } else {
                requestedSkills = [...roleSkillPaths, ...requestedSkills];
            }
        }
        // Role skillPaths are declared verbatim by parseSpecialistJson; resolve
        // the merged set once here (bare pack names, relatives, absolutes).
        // ResolveRequestedSkills dedupes by realpath internally.
        requestedSkills = resolveRequestedSkills(mainRoot, requestedSkills, 'codex');
        // SEC-03: the validation set covers role skill paths in EVERY role
        // launch — including --issue, where the compose set deliberately leaves
        // them out — so a project-pack reference can never slip through with a
        // dead/wrong skill. Project-pack skills are outside this issue's codex
        // scope and codex does not materialize them; fail closed before any
        // worktree state exists. A path into the same project pack is still
        // unsupported, so only a global enablement/global path is remediated.
        const validationSet = resolveRequestedSkills(mainRoot, [...roleSkillPaths, ...requestedSkills], 'codex');
        const unsupported = validationSet.find((p) => isProjectPackSkillPath(mainRoot, p));
        if (unsupported) {
            const name = projectPackSkillName(mainRoot, unsupported) ?? path.basename(unsupported);
            fail(
                'project_pack_skill_unsupported',
                `skill '${name}' resolves to a project pack under .xtrm/skills, which codex launches do not support. `
                + 'Enable it as a global skill or pass a global skill path.',
            );
        }
    } catch (error) {
        fail('launch_composition_failed', error instanceof Error ? error.message : String(error));
    }

    const runtimePlan = buildCodexRuntimeArgs({
        yolo: opts.yolo,
        profileName: trustProfile.name,
        model: selectedModel,
        developerInstructions,
        prompt,
        skillNames: skillNames(requestedSkills),
        passthrough: passthrough.argv,
    });
    const sessionName = roleName
        ? `role-codex-${slugify(roleName)}${opts.issue ? `-${slugify(opts.issue)}` : ''}`
        : `codex-${slugify(slug)}`;
    if (createsSession && spawnSync('tmux', [...seatSocket, 'has-session', '-t', `=${sessionName}`], { stdio: 'pipe' }).status === 0) {
        fail('session_exists', `tmux session already exists: ${sessionName}`);
    }

    if (!structured) {
        console.log(kleur.bold('\n  Launching experimental Codex session'));
        console.log(kleur.dim(`  worktree: ${worktreePath}`));
        console.log(kleur.dim(`  branch:   ${branchName}\n`));
    }

    const buffer = `xtrm-codex-${randomBytes(16).toString('hex')}`;
    let created = false;
    if (!existing) {
        // CORE-2340: the branch must start at a fresh origin/<default>, never at
        // the main checkout's local HEAD (on this multi-session host that is
        // often another session's branch or a stale master). Offline is a hard
        // error — a wrong base produces wrong PR diffs. Resolved here, after all
        // prelaunch validation, so rejection paths never touch the network.
        const base = fetchWorktreeBase(mainRoot, opts.base);
        if (!base.ok) fail('worktree_base_unresolved', `Could not resolve worktree base: ${base.error}`);
        // Git-first worktree create (CORE-2307): `git worktree add` is the
        // primary path — codex launches must not require bd. bd is attempted
        // as a FALLBACK only if git itself failed; observable behavior is
        // identical. Flag surface untouched in this lane (XTRM-93 owns --issue).
        const codexGit = spawnSync('git', ['worktree', 'add', '-b', branchName, worktreePath, base.ref], {
            cwd: mainRoot, stdio: structured ? 'pipe' : 'inherit',
        });
        if (!codexGit.error && codexGit.status === 0) {
            created = true;
        } else {
            const partialBranch = spawnSync(
                'git', ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`],
                { cwd: mainRoot, stdio: 'pipe' },
            ).status === 0;
            if (existsSync(worktreePath) || partialBranch) {
                cleanupLaunch(mainRoot, worktreePath, branchName, sessionName, seatSocket, buffer);
                fail('launch_failed_after_provisioning', `git worktree creation left partial state at ${worktreePath}`);
            }
            // bd's --branch takes no start point; pre-create the branch at the
            // resolved base so the fallback reuses it (or fails loudly) instead of
            // silently branching off the local HEAD (CORE-2340). The branch cannot
            // pre-exist here (enforced above), so pre-creation is unconditional.
            const branchAtBase = spawnSync('git', ['branch', branchName, base.ref], {
                cwd: mainRoot, stdio: structured ? 'pipe' : 'inherit',
            });
            if (branchAtBase.error || branchAtBase.status !== 0) {
                cleanupLaunch(mainRoot, worktreePath, branchName, sessionName, seatSocket, buffer);
                fail('launch_failed_after_provisioning', `Could not start branch ${branchName} at ${base.ref}`);
            }
            const bdFallback = spawnSync('bd', ['worktree', 'create', worktreePath, '--branch', branchName], {
                cwd: mainRoot, stdio: structured ? 'pipe' : 'inherit',
            });
            created = !bdFallback.error && bdFallback.status === 0;
            if (!created) {
                cleanupLaunch(mainRoot, worktreePath, branchName, sessionName, seatSocket, buffer);
            }
        }
        if (!created) fail('launch_failed_after_provisioning', `Failed to create worktree at ${worktreePath}`);

        try {
            ensureCodexTrustProfile(codexHome, worktreePath);
        } catch (error) {
            cleanupLaunch(mainRoot, worktreePath, branchName, sessionName, seatSocket, buffer, trustProfile);
            fail('launch_failed_after_provisioning', error instanceof Error ? error.message : String(error));
        }

        try {
            rmSync(path.join(worktreePath, '.beads'), { recursive: true, force: true });
            const tracked = spawnSync('git', ['-C', worktreePath, 'ls-files', '--', '.beads'], {
                cwd: worktreePath, stdio: 'pipe', encoding: 'utf8',
            });
            const paths = (tracked.stdout ?? '').split(/\r?\n/).filter(Boolean);
            if (paths.length > 0) {
                spawnSync('git', ['-C', worktreePath, 'update-index', '--skip-worktree', '--', ...paths], {
                    cwd: worktreePath, stdio: 'pipe', encoding: 'utf8',
                });
            }
        } catch { /* bd resolves through the common git directory */ }

    }

    const launchedAfterMs = Date.now() - 1_000;
    // CORE-2802: the caller's session comes from its identity, not only from $TMUX.
    let parentSession = callerSession ?? '';
    const paneOptions: Array<{ key: string; value: string }> = [
        { key: '@agent_parent_session', value: parentSession },
        { key: '@agent_task', value: roleName ? taskForRole(roleName) : `session:${slug}` },
        { key: '@agent_state', value: 'idle' },
        { key: '@agent_worktree', value: worktreePath },
        { key: '@agent_branch', value: branchName },
        ...(opts.issue ? [{ key: '@agent_issue', value: opts.issue }] : []),
        ...(roleName ? [{ key: '@agent_role', value: roleName }] : []),
    ];
    // CORE-2390/CORE-2829: a targeted worker carries the identity of the session it
    // lands in — the pane target's session when it names one, otherwise the resolved one.
    const identityTarget = placement.kind === 'pane' && placement.target ? placement.target : callerSession;
    const targetSessionIdentity = identityTarget ? callerSessionIdentity(identityTarget, seatSocket) : null;
    const windowIdentity = effectiveWindow || placement.kind === 'pane'
        ? targetSessionIdentity ?? resolveCurrentTmuxSessionIdentity()
        : null;
    // CORE-2528: role App identity when this host has the App and its installation
    // covers the repo owner; otherwise the operator identity, as before.
    const launchIdentity = resolveLaunchIdentity({ holder: slug, roleName, cwd: worktreePath, forwardInherited: true, env: opts.identityEnv });
    const dispatcher = buildDispatcherEnvWithResolution(slug, {
        ...opts.dispatcherDeps,
        dispatcherParticipant: opts.dispatcherParticipant ?? opts.dispatcherDeps?.dispatcherParticipant,
        env: opts.dispatcherDeps?.env ?? opts.identityEnv,
        gitEmail: resolveGitEmail({ cwd: worktreePath }),
        agentName: path.basename(worktreePath),
    });
    const dispatcherEnv = existing ? withRestoredDispatcher(dispatcher.env, existing.dispatcher) : dispatcher.env;
    if (opts.issue && !existing) {
        // CORE-2728: persist who dispatched this Codex worker before it starts, from
        // the same resolution the pane env exports. A failed or old sb is one
        // warning, never a failed launch.
        const recorded = recordDispatcherBinding({
            ref: opts.issue,
            resolution: dispatcher.resolution,
            workspace: worktreePath,
        });
        if (recorded.warning) process.stderr.write(recorded.warning);
    }
    // CORE-2801: one parent source and the ownership/relationship options (see docs/agent-identity.md).
    const parentFromDispatcher = dispatcherEnv.XTRM_PARENT_SESSION_ID;
    if (parentFromDispatcher) {
        const entry = paneOptions.find(option => option.key === '@agent_parent_session');
        if (entry) entry.value = parentFromDispatcher;
    }
    // CORE-2826: a pane target can name its session (`--pane <session>:<window>`) and
    // `--window --session <name>` names it the same way, so the name is resolved to the
    // id the option records. Empty when the server does not answer for it: never invented.
    if (!/^\$\d+$/.test(parentSession) && placement.session) {
        const placementParentSessionId = /^\$\d+$/.test(placement.session)
            ? placement.session
            : callerSessionIdentity(placement.session, seatSocket).sessionId ?? '';
        if (placementParentSessionId) {
            parentSession = placementParentSessionId;
            const entry = paneOptions.find(option => option.key === '@agent_parent_session');
            if (entry) entry.value = parentSession;
            dispatcherEnv.XTRM_PARENT_SESSION_ID = parentSession;
        }
    }
    paneOptions.push(...relationshipPaneOptions({ holder: slug, dispatcherEnv }));
    const agentEnv = {
        ...buildAgentEnv(paneOptions),
        XTMUX_AGENT_RUNTIME: 'codex',
        ...(windowIdentity ? buildSessionIdentityEnv(windowIdentity) : {}),
        ...dispatcherEnv,
        ...launchIdentity.env,
    };
    // CORE-2727: one merged record drives both the `-e` args and the D7 unset list,
    // so a key this launch exports is never also cleared.
    const paneEnv: Record<string, string> = {
        ...agentEnv,
        // CORE-2524.4: a tmux-created pane inherits the SERVER's PATH, which need
        // not hold the gh shim directory; forward the launcher's PATH with it first.
        PATH: panePath(),
        // CORE-2816: the pane must not inherit the launcher's directory as PWD.
        PWD: worktreePath,
    };
    const envArgs = Object.entries(paneEnv).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
    let windowPaneId = '';
    const killWindow = (): void => {
        if (windowPaneId) spawnSync('tmux', [...seatSocket, 'kill-pane', '-t', windowPaneId], { stdio: 'ignore' });
    };
    const cleanupOnSignal = (): void => {
        killWindow();
        cleanupLaunch(mainRoot, worktreePath, branchName, sessionName, seatSocket, buffer, trustProfile);
        process.exit(1);
    };
    const removeSignalCleanup = (): void => {
        process.off('SIGINT', cleanupOnSignal);
        process.off('SIGTERM', cleanupOnSignal);
        process.off('SIGHUP', cleanupOnSignal);
    };
    const cleanupAndFail = (message: string): never => {
        removeSignalCleanup();
        killWindow();
        cleanupLaunch(mainRoot, worktreePath, branchName, sessionName, seatSocket, buffer, trustProfile);
        return fail('launch_failed_after_provisioning', message);
    };
    process.once('SIGINT', cleanupOnSignal);
    process.once('SIGTERM', cleanupOnSignal);
    process.once('SIGHUP', cleanupOnSignal);
    try {
        await ensureAgentsSkillsSymlink(worktreePath);
    } catch (error) {
        cleanupAndFail(error instanceof Error ? error.message : String(error));
    }
    const createArgs = placementCreateArgs(placement, {
        targetSession: placement.session ?? (parentSession || sessionName),
        windowName: sessionName,
        worktreePath,
        newSessionName: sessionName,
    });
    // D7 (CORE-2727): `-e` only sets, so every dispatcher key this launch has no
    // value for is cleared in front of the pane command instead of left to
    // whatever the tmux server's environment still holds.
    const paneCommand = withPaneUnsets(codexBufferCommand(buffer), paneEnv);
    const expectedPlacementSessionId = (effectiveWindow || placementTargeted) ? windowIdentity?.sessionId ?? null : null;
    const placedPaneExists = (candidate: string): boolean => {
        if (!/^%\d+$/.test(candidate)) return false;
        const identity = callerSessionIdentity(candidate, seatSocket);
        if (!identity.sessionId) return false;
        return !expectedPlacementSessionId || identity.sessionId === expectedPlacementSessionId;
    };
    const noteHookOnlyFailure = (status: number | null, stderr: string | undefined, candidate: string): string => {
        if (status === 0 || !candidate) return '';
        const reason = (stderr ?? '').trim() || `exit ${status ?? 'unknown'}`;
        process.stderr.write(`warning: tmux reported '${reason}' after creating ${candidate}; the pane is at the requested target, so the launch continues\n`);
        return `tmux reported '${reason}' after creating ${candidate}`;
    };
    const launched = spawnSync('tmux', [...createArgs, ...envArgs, paneCommand], { stdio: 'pipe', encoding: 'utf8' });
    const placedPane = (effectiveWindow || placementTargeted) ? createdPaneId(launched.stdout) : '';
    if (launched.status !== 0 && !placedPaneExists(placedPane)) {
        cleanupAndFail((launched.stderr ?? '').trim() || `tmux ${createArgs[0]} failed`);
    }
    const createHookWarning = noteHookOnlyFailure(launched.status, launched.stderr, placedPane);
    if (effectiveWindow || placementTargeted) {
        windowPaneId = placedPane;
        createdPaneForCleanup = placedPane;
    }

    const consumer = spawnSync('tmux', [...seatSocket, 'wait-for', `${buffer}-consumer-ready`], {
        stdio: 'pipe', encoding: 'utf8', timeout: 5_000, killSignal: 'SIGTERM',
    });
    if (consumer.status !== 0) cleanupAndFail('Codex prompt consumer did not become ready');
    const loaded = spawnSync('tmux', [...seatSocket, 'load-buffer', '-b', buffer, '-'], {
        input: JSON.stringify({ runtimeCmd: executable, runtimeArgs: runtimePlan.argv }),
        stdio: ['pipe', 'pipe', 'pipe'],
        encoding: 'utf8',
    });
    const signaled = loaded.status === 0
        ? spawnSync('tmux', [...seatSocket, 'wait-for', '-S', `${buffer}-ready`], { stdio: 'pipe', encoding: 'utf8' })
        : null;
    if (loaded.status !== 0 || signaled?.status !== 0) cleanupAndFail('Codex prompt transport failed');

    const paneId = (effectiveWindow || placementTargeted)
        ? windowPaneId
        : (spawnSync('tmux', [...seatSocket, 'list-panes', '-t', sessionName, '-F', '#{pane_id}'], {
            stdio: 'pipe', encoding: 'utf8',
        }).stdout ?? '').trim().split(/\r?\n/, 1)[0] ?? '';
    if (!/^%[0-9]+$/.test(paneId)) cleanupAndFail('Could not resolve Codex pane id');
    applyPaneOptions(paneId, paneOptions, (command, argv) => spawnSync(command, [...seatSocket, ...argv], { stdio: 'pipe' }), { mainRoot });
    if ((effectiveWindow || placementTargeted) && placement.layout) {
        spawnSync('tmux', [...seatSocket, 'select-layout', '-t', paneId, placement.layout], { stdio: 'pipe' });
    }

    // Codex only writes a rollout record once a thread opens, which does not
    // happen until the first turn. A bare launch therefore has nothing to
    // discover, and tearing the session down here destroyed a session that had
    // started correctly. Absent metadata degrades the outcome; it is not a
    // launch failure. Only a metadata WRITE failure is still fatal, because
    // that means the on-disk state would disagree with what we report.
    const session = await waitForCodexSession(path.join(codexHome, 'sessions'), worktreePath, launchedAfterMs);
    const launchedAt = new Date(launchedAfterMs).toISOString();
    // CORE-2792: the launch identity, persisted from the same values the pane
    // options above carry; those options die with the pane, this record does not.
    // `model` is only the operator's explicit override — a role default is
    // re-derived from the role name, so a stale copy must not pin it.
    const launchRecord = compactLaunchMeta({
        role: roleName,
        requestedRole: opts.role,
        task: roleName ? taskForRole(roleName) : `session:${slug}`,
        worktree: worktreePath,
        branch: branchName,
        parentSession,
        sessionName,
        model: opts.model,
    });
    if (session && !writeCodexWorktreeSession(worktreePath, {
        runtime: 'codex',
        launchedAt,
        threadId: session.threadId,
        safetyProfile: runtimePlan.safetyProfile.name,
        profileName: trustProfile.name,
        profilePath: trustProfile.path,
        // CORE-2728: the Issue travels with the session record, so attach can
        // restore the original dispatcher without a live pane.
        ...(opts.issue ? { issue: opts.issue } : {}),
        launch: launchRecord,
    })) cleanupAndFail('Could not persist Codex worktree session metadata');
    // The same block outside the worktree, so a resume can cross-check the worker's
    // own copy (CORE-2792 review, trust). Fail-soft.
    writeLaunchLedger(os.homedir(), worktreePath, 'codex', launchRecord);

    if (effectiveWindow || placementTargeted) {
        removeSignalCleanup();
        const placedIdentity = callerSessionIdentity(paneId, seatSocket);
        const followSession = placedIdentity.sessionName ?? windowIdentity?.sessionName ?? placement.session ?? '';
        if (structured) {
            if (!followSession) cleanupAndFail('Could not resolve placed tmux session identity');
            const placementKind = placement.kind === 'pane'
                ? 'pane'
                : (placement.kind === 'workers' || placement.kind === 'named-window') && placement.existingWindow
                    ? 'pane'
                    : 'window';
            const version = spawnSync(executable, ['--version'], {
                cwd: worktreePath, stdio: 'pipe', encoding: 'utf8', timeout: 5_000,
            });
            const outcome = buildCodexDetachedOutcome({
                runtimeVersion: version.status === 0 ? sanitizeRuntimeVersion((version.stdout ?? '').trim()) : null,
                threadId: session?.threadId ?? null,
                sessionSlug: slug,
                sessionName: followSession,
                tmuxSessionId: placedIdentity.sessionId ?? null,
                paneId,
                worktreePath,
                branchName,
                safetyProfile: runtimePlan.safetyProfile,
                profileName: trustProfile.name,
                insideTmux: Boolean(process.env.TMUX),
                placement: placementKind,
                windowId: placementKind === 'pane' ? null : resolvePaneWindowId(paneId, seatSocket),
                hookWarning: createHookWarning || null,
            });
            process.stdout.write(`${JSON.stringify(outcome)}\n`);
        } else {
            process.stdout.write(`${windowIdentity?.sessionName ?? placement.session ?? windowIdentity?.sessionId ?? ''}:${paneId}\n`);
        }
        // CORE-2851: a targeted codex launch follows the placed pane exactly like pi/claude
        // (CORE-2843); --no-attach, --json, --no-follow and a non-TTY caller suppress it.
        if (followSession && shouldFollowPlacedPane({
            follow: placement.follow,
            attach,
            json: structured,
            insideTmux: Boolean(process.env.TMUX),
            stdoutIsTty: Boolean(process.stdout.isTTY),
            dispatched: dispatchedCaller(),
        })) {
            spawnSync('tmux', [...seatSocket, 'switch-client', '-t', followSession], { stdio: 'pipe' });
            spawnSync('tmux', [...seatSocket, 'select-window', '-t', paneId], { stdio: 'pipe' });
            spawnSync('tmux', [...seatSocket, 'select-pane', '-t', paneId], { stdio: 'pipe' });
        }
        process.exit(0);
    }

    const sessionQuery = spawnSync('tmux', [...seatSocket, 'list-sessions', '-F', LIVE_SESSION_LISTING_FORMAT], {
        stdio: 'pipe', encoding: 'utf8',
    });
    const tmuxIdentity = parseLiveTmuxSessionListing(sessionQuery.status, sessionQuery.stdout ?? '', sessionName);
    if (!tmuxIdentity.ok) return cleanupAndFail(tmuxIdentity.error);
    removeSignalCleanup();

    if (!attach) {
        if (structured) {
            const version = spawnSync(executable, ['--version'], {
                cwd: worktreePath, stdio: 'pipe', encoding: 'utf8', timeout: 5_000,
            });
            const outcome = buildCodexDetachedOutcome({
                runtimeVersion: version.status === 0 ? sanitizeRuntimeVersion((version.stdout ?? '').trim()) : null,
                threadId: session?.threadId ?? null,
                sessionSlug: slug,
                sessionName,
                tmuxSessionId: tmuxIdentity.sessionId,
                paneId,
                worktreePath,
                branchName,
                safetyProfile: runtimePlan.safetyProfile,
                profileName: trustProfile.name,
                insideTmux: Boolean(process.env.TMUX),
            });
            process.stdout.write(`${JSON.stringify(outcome)}\n`);
        } else {
            process.stdout.write(`${sessionName}:${paneId}\n`);
        }
        process.exit(0);
    }

    const attached = spawnSync('tmux', [...seatSocket, ...chooseAttachCommand(sessionName, Boolean(process.env.TMUX))], { stdio: 'inherit' });
    process.exit(attached.status ?? 0);
}
