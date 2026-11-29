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
    checkStructuredLaunchOptions,
    checkStructuredLaunchPaths,
    emitLaunchRefusal,
    LIVE_SESSION_LISTING_FORMAT,
    parseLiveTmuxSessionListing,
    sanitizeRuntimeVersion,
} from '../core/launch-outcome.js';
import {
    buildAgentEnv,
    chooseAttachCommand,
    compactLaunchMeta,
    isProjectPackSkillPath,
    parseSpecialistJson,
    projectPackSkillName,
    resolveRequestedSkills,
    shellQuote,
    withPaneUnsets,
} from './worktree-session.js';
import { canonicalWorktreePath, removeLaunchLedger, taskForRole, writeLaunchLedger } from '../core/session-launch.js';
import type { ExistingWorktree } from './worktree-session.js';
import { applyPaneOptions, relationshipPaneOptions } from './worktree-session.js';
import { withRestoredDispatcher } from '../core/dispatcher-identity.js';
import { ensureAgentsSkillsSymlink } from '../core/skills-scaffold.js';
import { fetchWorktreeBase } from './worktree-base.js';
import { resolvePlacement, WINDOW_REQUIRES_SESSION } from './tmux-placement.js';

export interface CodexWorktreeSessionOptions {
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
    /**
     * Dispatcher-identity probing seam (CORE-2726), as in WorktreeSessionOptions:
     * a launcher test pins its own process table and environment readers instead
     * of depending on the host's real ancestors. Omitted in production.
     */
    dispatcherDeps?: DispatcherIdentityDeps;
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
): void {
    // Cleanup runs on the server the seat was created on (CORE-2802 review): an unbound
    // kill-session would end a same-named session on the default server instead.
    if (buffer) spawnSync('tmux', [...socketArgs, 'delete-buffer', '-b', buffer], { stdio: 'ignore' });
    spawnSync('tmux', [...socketArgs, 'kill-session', '-t', `=${sessionName}`], { stdio: 'ignore' });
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
    // A fresh session never created its worktree, branch or trust profile, so a failed start removes none of them.
    const cleanupLaunch = existing
        ? (_mainRoot: string, _worktreePath: string, _branchName: string, sessionName: string, socketArgs: string[], buffer?: string): void => {
            if (buffer) spawnSync('tmux', [...socketArgs, 'delete-buffer', '-b', buffer], { stdio: 'ignore' });
            spawnSync('tmux', [...socketArgs, 'kill-session', '-t', `=${sessionName}`], { stdio: 'ignore' });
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
    const window = Boolean(opts.window);
    // CORE-2802: one placement rule (docs/tmux-placement.md). The target session comes from the
    // flag, the caller's own identity, then the configured default — the same order, and the
    // same function, as pi and claude. The socket that decision was made on is part of the
    // result, so every later call for this seat uses that server.
    const placement = resolvePlacement({ role: opts.role, window, insideTmux: Boolean(process.env.TMUX) });
    const seatSocket = placement.socketArgs;
    const callerSession = placement.session;
    if (window && !callerSession) fail('window_requires_session', WINDOW_REQUIRES_SESSION);
    if (window && structured) fail('window_json_conflict', '--window cannot combine with --json');

    const passthrough = checkCodexPassthrough(opts.passthrough ?? []);
    if (!passthrough.ok) fail('passthrough_refused', passthrough.error);
    const executable = resolveCodexExecutable();
    if (!executable) fail('runtime_not_found', 'Could not resolve an absolute Codex executable');

    const cwd = process.cwd();
    const currentRoot = gitRoot(cwd);
    const mainRoot = mainGitRoot(cwd);
    if (!currentRoot || !mainRoot) fail('not_a_git_repository', 'Not inside a git repository');
    if (currentRoot !== mainRoot && !existing) fail('nested_worktree', 'Refusing to create a nested worktree from an existing worktree');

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
    if (!window && spawnSync('tmux', [...seatSocket, 'has-session', '-t', `=${sessionName}`], { stdio: 'pipe' }).status === 0) {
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
    const parentSession = callerSession ?? '';
    const paneOptions: Array<{ key: string; value: string }> = [
        { key: '@agent_parent_session', value: parentSession },
        { key: '@agent_task', value: roleName ? taskForRole(roleName) : `session:${slug}` },
        { key: '@agent_state', value: 'idle' },
        { key: '@agent_worktree', value: worktreePath },
        { key: '@agent_branch', value: branchName },
        ...(opts.issue ? [{ key: '@agent_issue', value: opts.issue }] : []),
        ...(roleName ? [{ key: '@agent_role', value: roleName }] : []),
    ];
    // CORE-2390: dispatcher identity; a --window worker also carries the
    // caller session's identity, since that is the session it runs in.
    const windowIdentity = window ? callerSessionIdentity(callerSession, seatSocket) : null;
    // CORE-2528: role App identity when this host has the App and its installation
    // covers the repo owner; otherwise the operator identity, as before.
    const launchIdentity = resolveLaunchIdentity({ holder: slug, roleName, cwd: worktreePath, forwardInherited: true, env: opts.identityEnv });
    const dispatcher = buildDispatcherEnvWithResolution(slug, { ...opts.dispatcherDeps, gitEmail: resolveGitEmail({ cwd: worktreePath }), agentName: path.basename(worktreePath) });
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
    const socket = seatSocket;
    const createArgs = window
        ? [...socket, 'new-window', '-d', '-P', '-F', '#{pane_id}', '-t', `${parentSession}:`, '-n', sessionName, '-c', worktreePath]
        : [...socket, 'new-session', '-d', '-s', sessionName, '-c', worktreePath];
    // D7 (CORE-2727): `-e` only sets, so every dispatcher key this launch has no
    // value for is cleared in front of the pane command instead of left to
    // whatever the tmux server's environment still holds.
    const paneCommand = withPaneUnsets(codexBufferCommand(buffer), paneEnv);
    const launched = spawnSync('tmux', [...createArgs, ...envArgs, paneCommand], { stdio: 'pipe', encoding: 'utf8' });
    if (launched.status !== 0) cleanupAndFail((launched.stderr ?? '').trim() || `tmux ${createArgs[0]} failed`);
    if (window) windowPaneId = (launched.stdout ?? '').trim();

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

    const paneId = window
        ? windowPaneId
        : (spawnSync('tmux', [...seatSocket, 'list-panes', '-t', sessionName, '-F', '#{pane_id}'], {
            stdio: 'pipe', encoding: 'utf8',
        }).stdout ?? '').trim().split(/\r?\n/, 1)[0] ?? '';
    if (!/^%[0-9]+$/.test(paneId)) cleanupAndFail('Could not resolve Codex pane id');
    applyPaneOptions(paneId, paneOptions, (command, argv) => spawnSync(command, [...seatSocket, ...argv], { stdio: 'pipe' }), { mainRoot });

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

    if (window) {
        removeSignalCleanup();
        process.stdout.write(`${windowIdentity?.sessionName ?? parentSession}:${paneId}\n`);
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
