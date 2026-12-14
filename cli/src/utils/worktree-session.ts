import kleur from 'kleur';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, unlinkSync, lstatSync, readlinkSync, realpathSync, rmSync, readdirSync, accessSync, constants as fsConstants } from 'node:fs';

import { shouldUseGlobalSkills } from '../core/global-skills-flag.js';
import { ensureAgentsSkillsSymlink } from '../core/skills-scaffold.js';
import { fetchWorktreeBase } from './worktree-base.js';
import { isSafeRuntimeLinkName } from '../core/skills-state.js';
import { RESERVED_PACK_NAMES, resolveSkillsRoot, SKILL_FILE_NAME } from '../core/skills-layout.js';
import { runPiLaunchPreflight } from '../core/pi-runtime.js';
import { runtimeCompatibilityError } from '../core/runtime-compat.js';
import { absentDispatcherEnvKeys, buildDispatcherEnvWithResolution, findLaunchBindingId, XTRM_DISPATCHER_PARTICIPANT_VAR, XTRM_PARENT_PANE_ID_VAR, XTRM_PARENT_SESSION_ID_VAR, recordDispatcherBinding, stripDispatcherEnv, withRestoredDispatcher, type DispatcherIdentityDeps } from '../core/dispatcher-identity.js';
import { panePath } from '../core/pane-path.js';
import { preflightLaunchIdentity, resolveLaunchIdentity } from '../core/launch-identity.js';
import { resolveGitEmail } from '../core/git-identity.js';
import { setWorktreeIssue } from '../core/trailer-hooks.js';
import { callerProcessIds, describeLiveness, worktreeInUse } from '../core/worktree-liveness.js';
import {
    buildDetachedLaunchOutcome,
    checkStructuredLaunchPaths,
    checkStructuredLaunchOptions,
    emitLaunchRefusal,
    LIVE_SESSION_LISTING_FORMAT,
    parseLiveTmuxSessionListing,
    sanitizeRuntimeVersion,
    type LaunchPlacement,
} from '../core/launch-outcome.js';
import { gateLaunchOnHostBudget } from '../core/host-budget.js';
import {
    buildSessionIdentityEnv,
    resolveCurrentTmuxSessionIdentity,
    resolveTmuxSessionId,
    XTRM_SESSION_ID_VAR,
} from '../core/session-identity.js';
import { TMUX_FIELD_SEP, splitTmuxFields, tmuxField } from '../core/tmux-format.js';
import { dispatchedCaller, placementCreateArgs, placementTargetRefusal, resolvePlacement, validateLayout, type LaunchConfigWarning, type PlacementKind, type ResolvedPlacement } from './tmux-placement.js';
import { loadRoleMap, resolveAgentRole } from '../core/identity-roles.js';
import { applyScrutinyModel, parseModelByScrutiny, recordLaunchDecision, type LaunchDecision, type ModelByScrutiny } from '../core/role-model-by-scrutiny.js';

/**
 * Hard ceiling for the turn-1 shell command length. tmux new-session refuses
 * commands beyond a few dozen KB with "command too long"; keeping the sum of
 * systemPrompt + prefix + body under this bound guarantees a launchable pane.
 * xtrm-osipt (stopgap was file-based; xtrm-8zsi1 goes inline).
 */
const LITERAL_TURN1_BYTE_CEILING = 50 * 1024;
const RUNTIME_ARG_BYTE_CEILING = (128 * 1024) - 1;
const TMUX_CONSUMER_READY_TIMEOUT_MS = 5_000;
const TMUX_PAYLOAD_READY_TIMEOUT_MS = 5_000;
const RUNTIME_ORIGIN_SLUG_LENGTH = 5;
/**
 * Ceiling on the readiness handshake in assignIssueToRuntime — pi was measured
 * at ~11s from `tmux new-session` to `agent.ready`, so this is headroom around
 * a real signal, not the synchronization itself.
 */
const RUNTIME_READY_TIMEOUT_MS = 30_000;
const RUNTIME_READY_POLL_INTERVAL_MS = 500;
const RUNTIME_READY_QUERY_LIMIT = 20;
const AUTO_ASSIGNEE_RE = /^(?:pi|claude)\/[a-z0-9]{5}$/;

export function runtimeAssigneeFromOrigin(runtime: 'pi' | 'claude', runtimeOriginId: string): string | null {
    const tail = runtimeOriginId.trim().split(/[/:]/).filter(Boolean).at(-1);
    const slug = tail?.slice(0, RUNTIME_ORIGIN_SLUG_LENGTH).toLowerCase();
    return slug && /^[a-z0-9]{5}$/.test(slug) ? `${runtime}/${slug}` : null;
}

export function shouldAutoAssignIssue(assignee: string | undefined): boolean {
    return !assignee || AUTO_ASSIGNEE_RE.test(assignee);
}

/**
 * Runtime instance id from the newest `agent.ready` row for `paneId`, or `''`
 * when the handshake has not landed yet. `null` means the journal cannot be
 * queried at all (no `xtmux` on PATH) — there is then no signal to wait for, so
 * the caller stops instead of burning the whole readiness budget.
 *
 * `xtmux log query --limit N` returns the newest N rows. Rows older than
 * `sinceMs`, and any row carrying the pane's previous occupant's id, are dropped
 * so neither a recycled `%N` pane id nor a restarted agent can resolve to a dead
 * instance.
 */
function readyInstanceId(
    paneId: string,
    sinceMs: number,
    previousInstanceId: string,
): string | null {
    const query = spawnSync('xtmux', [
        'log', 'query',
        '--type', 'agent.ready',
        '--pane', paneId,
        '--limit', String(RUNTIME_READY_QUERY_LIMIT),
        '--json',
    ], { encoding: 'utf8', stdio: 'pipe' });
    if (query.error) return null;
    if (query.status !== 0) return '';

    let rows: unknown;
    try {
        rows = JSON.parse(query.stdout ?? '');
    } catch {
        return '';
    }
    if (!Array.isArray(rows)) return '';

    let latest = '';
    let latestAt = -1;
    for (const row of rows as Array<{ createdAtMs?: unknown; instanceId?: unknown }>) {
        const at = typeof row?.createdAtMs === 'number' ? row.createdAtMs : -1;
        const id = typeof row?.instanceId === 'string' ? row.instanceId.trim() : '';
        if (!id || id === previousInstanceId || at < sinceMs || at <= latestAt) continue;
        latest = id;
        latestAt = at;
    }
    return latest;
}

export interface AssignIssueOptions {
    /** Instance id the pane carried before this launch; its `agent.ready` row must not win. */
    previousInstanceId?: string;
    /**
     * Reject `agent.ready` rows older than this epoch-ms. It guards a recycled `%N`
     * pane id whose journal still holds a previous occupation's row.
     *
     * MUST be captured before the runtime is started. Readiness is emitted exactly
     * once per occupation, so a watermark taken afterwards can reject the very row
     * this function is waiting for — and then there is no second one to catch, so
     * the launcher stalls for the whole timeout and skips the assignment. That is
     * the same failure this function exists to fix.
     */
    readyAfterMs?: number;
    readyTimeoutMs?: number;
}

export async function assignIssueToRuntime(
    issue: string,
    runtime: 'pi' | 'claude',
    paneId: string,
    cwd: string,
    options: AssignIssueOptions = {},
): Promise<void> {
    const {
        previousInstanceId = '',
        readyAfterMs = Date.now(),
        readyTimeoutMs = RUNTIME_READY_TIMEOUT_MS,
    } = options;
    const warn = (message: string): void => console.error(kleur.yellow(`  ⚠ issue assignee: ${message}`));
    const show = spawnSync('bd', ['show', issue, '--json'], { cwd, encoding: 'utf8', stdio: 'pipe' });
    if (show.status !== 0) {
        warn(`could not read ${issue}; session launch continues`);
        return;
    }

    try {
        const issueData = JSON.parse(show.stdout ?? '') as Array<{ assignee?: string }> | { assignee?: string };
        const current = Array.isArray(issueData) ? issueData[0]?.assignee : issueData.assignee;
        if (!shouldAutoAssignIssue(current)) return;
    } catch {
        warn(`invalid bd show output for ${issue}; session launch continues`);
        return;
    }

    // Synchronize on the runtime's own readiness handshake, NOT on the
    // `@agent_instance_id` pane option appearing.
    //
    // That option is written by xtmux's scripts/agent-state.sh from the runtime's
    // SessionStart hook, which for pi lands ~11s after `tmux new-session`. So
    // core#508's 5s poll of the bare option could never observe it and the
    // assignment silently never happened on `--role --issue` (xtrm-wiy5n.4.18).
    //
    // `agent.ready` is the handshake: agent-state.sh emits it exactly once per
    // agent occupation, only after the runtime has finished init and installed its
    // control hooks, and it carries the fresh instance id in the same row. Waiting
    // for that row — and rejecting one belonging to the pane's previous occupant —
    // is the same correlation rule xtmux's own `handoff --wait-ready` applies, so a
    // reused pane can never resolve to a dead agent's identity.
    const deadline = Date.now() + readyTimeoutMs;
    let instanceId: string | null = '';
    for (;;) {
        instanceId = readyInstanceId(paneId, readyAfterMs, previousInstanceId);
        if (instanceId === null) {
            warn(`xtmux unavailable, cannot resolve runtime-origin for ${issue}; session launch continues`);
            return;
        }
        if (instanceId || Date.now() >= deadline) break;
        await new Promise(resolve => setTimeout(resolve, RUNTIME_READY_POLL_INTERVAL_MS));
    }

    const assignee = instanceId ? runtimeAssigneeFromOrigin(runtime, instanceId) : null;
    if (!assignee) {
        // Distinguish the two failure modes: diagnosing xtrm-wiy5n.4.18 started
        // from this warning's text, and "never readied" is a different bug from
        // "readied with an id we cannot slug".
        warn(instanceId
            ? `unusable runtime-origin '${instanceId}' for ${issue}; session launch continues`
            : `${runtime} did not signal readiness for ${issue} within ${Math.round(readyTimeoutMs / 1000)}s; session launch continues`);
        return;
    }

    const update = spawnSync('bd', ['update', issue, `--assignee=${assignee}`, '--json'], {
        cwd, encoding: 'utf8', stdio: 'pipe',
    });
    if (update.status !== 0) warn(`could not set ${issue} to ${assignee}; session launch continues`);
}

export interface WorktreeSessionOptions {
    runtime: 'claude' | 'pi';
    /** CORE-2920: operator override of the host budget gate; the reason is journaled. */
    overrideHostBudget?: string;
    name?: string;
    role?: string;
    issue?: string;
    /** Explicit turn-1 body text (case ii). Mutually exclusive with --issue. */
    prompt?: string;
    attach?: boolean;
    /** Emit one xtrm.command-outcome.v1 object. Valid only with detached, non-reuse launches. */
    json?: boolean;
    /** Explicit runtime --model override; with --role, wins over the specialist default. */
    model?: string;
    /** Explicit Pi --thinking override; with --role, wins over the specialist default. */
    thinking?: string;
    /**
     * The environment the launch-identity resolver reads (CORE-2792 review, gap 2).
     * Absent means `process.env`, which is right when the operator's own shell is
     * the launcher. A launcher that runs INSIDE another agent session — `xt attach
     * --fresh` is one — must pass an environment with that session's `XTRM_ROLE`
     * and `GIT_CONFIG_*` stripped, or the new session inherits the attacher's App
     * identity ahead of its own.
     */
    identityEnv?: NodeJS.ProcessEnv;
    /** Force a new tmux session even when inside $TMUX. Outside $TMUX this is the default. */
    newSession?: boolean;
    /** With --role: override @agent_parent_session on the target pane (tmux session name, id, or #{session_id}). */
    parent?: string;
    /** With --role: explicit form of the auto-behavior — @agent_parent_session = current pane's #{session_id}. --parent wins over --child when both set. */
    child?: boolean;
    /** Canonical subordinate-coordinator launch (audit P0-05). Expands to --new-session --no-attach --child. */
    subordinate?: boolean;
    /** When --new-session (or outside $TMUX) hits a session-name collision, attach to the existing session instead of auto-suffixing. */
    reuse?: boolean;
    /** Additional skills requested explicitly with repeatable --skill flags. */
    skills?: string[];
    /** Raw argv after `--` on the xt pi command; forwarded verbatim to pi. */
    passthrough?: string[];
    /** Explicit branch start point (e.g. origin/stable). Default: fresh origin/<default>, fetched first (CORE-2340). */
    base?: string;
    /** Open the worker as a detached new window in the caller's tmux session (CORE-2390). */
    window?: boolean;
    /** Name a window of the resolved session, created on demand (CORE-2843). */
    windowName?: string;
    pane?: string;
    workers?: boolean;
    session?: string;
    layout?: string;
    /** Explicit `--no-follow`: never switch the client to the placed pane (CORE-2843). */
    follow?: boolean;
    /**
     * Dispatcher-identity probing seam (CORE-2726). The launcher hands it to
     * buildDispatcherEnv, so a launcher test pins its own environment and live
     * session registry instead of depending on the host. Omitted in production:
     * the module's /proc defaults apply.
     */
    dispatcherDeps?: DispatcherIdentityDeps;
    /**
     * CORE-2831: the Substrate participant this launch stamps as `@agent_dispatcher`
     * (`--dispatcher`). When absent, the caller's own `SUBSTRATE_HOLDER` is its
     * declared identity; a caller with neither leaves the dispatcher unset.
     */
    dispatcherParticipant?: string;
    /**
     * CORE-2775: start a FRESH runtime session in a worktree that already exists
     * (`xt attach --fresh`), through this same builder. Everything the launch
     * derives from the worktree (slug, name, branch) is taken from it instead of
     * being created; the worktree is never created, reset or rolled back, and the
     * dispatcher comes from the worktree's own launch binding, not from the caller.
     */
    existingWorktree?: ExistingWorktree;
    placement?: ResolvedPlacement;
}

/** An xt worktree a fresh session is started in (CORE-2775). */
export interface ExistingWorktree {
    path: string;
    /** Short branch name checked out in the worktree (`xt/<slug>`). */
    branch: string;
    /** The launch slug: the worker's Substrate holder, taken from the directory name. */
    slug: string;
    /** Dispatcher env restored from the worktree's launch binding; empty when none. */
    dispatcher: Record<string, string>;
}

function worktreeHasProjectUserPacks(worktreePath: string): boolean {
    const userPacksRoot = path.join(worktreePath, '.xtrm', 'skills', 'user', 'packs');
    if (!existsSync(userPacksRoot)) {
        return false;
    }

    return readdirSync(userPacksRoot).length > 0;
}

function verifyGlobalPointer(): void {
    const pointerPath = path.join(os.homedir(), '.claude', 'skills');
    const stat = lstatSync(pointerPath);
    if (!stat.isSymbolicLink()) {
        throw new Error(`global skills pointer is not a symlink: ${pointerPath}`);
    }

    const targetPath = readlinkSync(pointerPath);
    const resolvedTarget = path.resolve(path.dirname(pointerPath), targetPath);
    if (!existsSync(resolvedTarget)) {
        throw new Error(`global skills pointer target missing: ${resolvedTarget}`);
    }
}

export interface ResolvedRole {
    name: string;
    systemPrompt: string;
    skillPaths: string[];
    /** Surface-resolved specialist.execution.model default for this runtime. */
    model?: string;
    /** specialist.execution.thinking_level — default pi --thinking for role. */
    thinkingLevel?: string;
    /** specialist.execution.extensions — per-role opt-in/opt-out map. */
    extensions?: Record<string, boolean>;
    /** specialist.execution.interactive — role runs as a persistent session.
     * Tri-state: undefined means the installed Specialists release does not
     * declare it, which must stay permissive. xtrm-6hey0.3. */
    interactive?: boolean;
    /** specialist.execution.model_by_scrutiny — Issue SCRUTINY -> model table (SPECIALISTS-4542).
     * Read from `sp view --raw`; this launcher holds no copy of the mapping. */
    modelByScrutiny?: ModelByScrutiny;
}

// Specialist configs — and the operator's ~/.config/specialists/user.json
// overrides — carry `provider/model` pairs for the pi/headless surface
// (qwencloud/qwen3.8-max-preview, openai-codex/gpt-5.4), and
// `sp view --surface claude` falls back to that generic execution.model whenever
// no execution.surface_models.claude is declared. The launcher is therefore the
// last place a foreign model can be caught: claude cannot run one, so forwarding
// it spawns a live tmux session whose claude dies at turn 1 ("issue with the
// selected model") — the worker never runs and an orchestrator waits forever.
//
// Detection is a denylist of *known* non-Anthropic vendors, deliberately not an
// allowlist of Claude names. A valid Claude identifier need not contain "claude"
// at all — Bedrock application-inference-profile ARNs, custom gateway ids — and
// `xt … --model` is documented (docs/xt-pi-role.md) to accept custom-provider
// identifiers, so anything unrecognised stays the operator's call. The vendor
// names are enumerated verbatim from pi's provider registry, regional and plan
// variants included — no suffix wildcard, so a Claude-compatible gateway that
// merely starts with a vendor word (`openai-compatible/…`, `google-proxy/…`)
// stays operator-controlled. Anthropic-capable hosts (anthropic, amazon-bedrock,
// google-vertex, the ai-gateways) are deliberately absent.
//
// Only the OUTER provider decides: `openrouter/anthropic/claude-sonnet-4.6` is
// an OpenRouter id that claude cannot run, whatever the nested model is named.
// A bare foreign name with no provider prefix (`gpt-5.4`) still passes — sp
// never emits one. xtrm-wiy5n.4.19.
const FOREIGN_MODEL_PROVIDERS: ReadonlySet<string> = new Set([
    'ant-ling', 'azure-openai-responses', 'cerebras', 'codex', 'commandcode', 'copilot', 'deepseek',
    'fireworks', 'gemini', 'gemini-cli', 'github-copilot', 'glm', 'google', 'grok',
    'groq', 'huggingface', 'kimi', 'kimi-coding', 'llama', 'minimax', 'minimax-cn',
    'mistral', 'moonshot', 'moonshotai', 'moonshotai-cn', 'nano-gpt', 'nvidia',
    'ollama', 'openai', 'openai-codex', 'opencode', 'opencode-go', 'openrouter',
    'perplexity', 'qwen', 'qwen-cli', 'qwen-token-plan', 'qwen-token-plan-cn',
    'qwencloud', 'together', 'xai', 'xiaomi', 'xiaomi-token-plan-ams',
    'xiaomi-token-plan-cn', 'xiaomi-token-plan-sgp', 'zai', 'zai-coding-cn',
]);

export function isForeignProviderModel(model: string): boolean {
    const name = model.trim().toLowerCase();
    const slash = name.indexOf('/');
    if (slash <= 0) return false;
    return FOREIGN_MODEL_PROVIDERS.has(name.slice(0, slash));
}

// What Claude Code itself can resolve as `--model`: bare aliases (`opus`,
// `sonnet[1m]`, `opusplan`), `claude-*` ids in every form Claude accepts
// (`@date`/`[1m]` suffixes, `*.anthropic.*` Vertex ones) and Bedrock
// application-inference-profile ARNs. Anything else only runs when the session
// is routed to an Anthropic-compatible endpoint that translates ids, which is
// exactly what ANTHROPIC_BASE_URL configures.
//
// This is a POSITIVE test, unlike FOREIGN_MODEL_PROVIDERS, because role
// defaults are authored for the pi surface: the specialists an operator
// configures carry pi ids (`commandcode/deepseek/…`, `opencode-go/…`) that no
// denylist can keep up with, and each miss spawned a session that died at turn
// 1. Explicit operator `--model` keeps the denylist — an unrecognised id there
// is the operator's own call (custom gateways), documented on
// docs/xt-pi-role.md.
const CLAUDE_MODEL_ALIASES: ReadonlySet<string> = new Set([
    'best', 'default', 'haiku', 'opus', 'opusplan', 'sonnet',
]);

// A role pinned for the bridge (`execution.claude_bridge`) carries the provider
// prefix that means something to pi and nothing to Claude Code: the bridge is
// pi's route to Claude, so the bare id after the prefix is the Claude Code name.
// Forwarded verbatim, the whole id fails in claude at turn 1 with "There's an
// issue with the selected model" (CORE-2608).
export const CLAUDE_BRIDGE_PROVIDER = 'claude-bridge';

/** `claude-bridge/<id>` -> `<id>`; anything else -> undefined. */
export function claudeBridgeModelId(model: string): string | undefined {
    const prefix = `${CLAUDE_BRIDGE_PROVIDER}/`;
    const trimmed = model.trim();
    if (!trimmed.toLowerCase().startsWith(prefix)) return undefined;
    return trimmed.slice(prefix.length).trim() || undefined;
}

export function isClaudeRunnableModel(
    model: string,
    env: Record<string, string | undefined> = process.env,
): boolean {
    const name = model.trim().toLowerCase();
    if (!name) return false;
    // A routed session lets the endpoint translate the id.
    if (env.ANTHROPIC_BASE_URL) return true;
    const base = name.replace(/\[[^\]]*\]$/, '');
    if (CLAUDE_MODEL_ALIASES.has(base)) return true;
    // A Bedrock application-inference-profile ARN is a real id and carries a
    // slash; check it before the provider-prefix rule below.
    if (base.startsWith('arn:aws:bedrock:')) return true;
    // `<provider>/<id>` is a pi-surface route, never a Claude Code name. A
    // claude-bridge/… id is mapped to its bare id before this gate; every other
    // prefixed id (openrouter/anthropic/claude-x included) is foreign here, so
    // the bare `claude-` test below must not see it (CORE-2608).
    if (base.includes('/')) return false;
    if (base.startsWith('claude-')) return true;
    return base.startsWith('anthropic.') || base.includes('.anthropic.');
}

// `xt claude … -- --model <name>` reaches claude through the passthrough tail
// instead of Commander, so the launcher's own --model preflight never sees it.
// Same value, same dead session. Every occurrence is returned: the tail is
// forwarded verbatim after the native --model, so a later one wins at the
// runtime and a safe native flag must not mask it. Exported for unit testing.
// xtrm-wiy5n.4.19.
export function passthroughModels(passthrough: readonly string[]): string[] {
    const models: string[] = [];
    for (let i = 0; i < passthrough.length; i++) {
        const arg = passthrough[i];
        // The operator's own end-of-options marker: everything after it is
        // positional text to the runtime, not a model selection.
        if (arg === '--') break;
        if (arg === '--model' && passthrough[i + 1] !== undefined) models.push(passthrough[i + 1]);
        else if (arg.startsWith('--model=')) models.push(arg.slice('--model='.length));
    }
    return models;
}

// The value the runtime actually selects: last `--model` wins, and the tail is
// appended after the native flag, so argv order is [native, ...passthrough].
// Only this one is worth validating — an earlier, overridden foreign value
// never reaches the model selection. xtrm-wiy5n.4.19.
export function effectiveModel(model: string | undefined, passthrough: readonly string[]): string | undefined {
    return [model, ...passthroughModels(passthrough)].filter((candidate): candidate is string => Boolean(candidate)).at(-1);
}

/**
 * The single variable every launcher exports, read by `resolveExpectedModel` to
 * cross-check a review header (XTRM-962). One name for both runtimes: a second
 * name is exactly the drift XTRM-970 exists to stop, because a reader that
 * knows only one of them returns null for the other seat population and the
 * header goes unchecked.
 */
export const LAUNCH_MODEL_VAR = 'PI_MODEL';

/**
 * The model the runtime will actually select, read back from the argv it is
 * about to receive rather than from the flags in isolation. That distinction
 * matters because the value is not always the operator's: `buildRoleTmuxPlan`
 * may replace a role's model with its Claude-bridge equivalent or drop it and
 * let claude inherit, and the passthrough tail is appended last so a later
 * `--model` wins. Parsing the argv stays honest about all three, and stops at
 * `--` so a turn-1 body containing `--model` cannot be mistaken for a flag.
 */
export function launchedModel(runtimeArgs: readonly string[]): string | undefined {
    const found: string[] = [];
    for (let i = 0; i < runtimeArgs.length; i += 1) {
        const arg = runtimeArgs[i];
        if (arg === '--') break;
        if (arg === '--model' && runtimeArgs[i + 1] !== undefined) {
            found.push(runtimeArgs[i + 1]);
            i += 1;
        } else if (arg.startsWith('--model=')) {
            found.push(arg.slice('--model='.length));
        }
    }
    const model = found.map((candidate) => candidate.trim()).filter(Boolean).at(-1);
    return model || undefined;
}

/**
 * Resolve the value a launcher must export, with the source it came from so a
 * refusal can say what was missing instead of only that something was.
 *
 * Precedence follows the launch: an explicit `--model` wins (including a role
 * default already rewritten or dropped by `buildRoleTmuxPlan`); then, for
 * claude only, the runtime's own `ANTHROPIC_MODEL` default, which Claude Code
 * reads when no flag is passed. Nothing else is a candidate — a guess here is
 * worse than a refusal, because the export exists to catch a seat running
 * something other than what it claims.
 *
 * pi has no refusal path: the Pi runtime injects `PI_MODEL` into every command
 * it runs (`PI_MODEL = model.id` in its bash tool), so an unresolved pi launch
 * is still checked at the point that posts. A claude seat has no such
 * injection, which is why only claude refuses.
 */
export function resolveLauncherModel(
    runtime: 'claude' | 'pi',
    runtimeArgs: readonly string[],
    env: NodeJS.ProcessEnv = process.env,
    settingsModel?: string,
): { model?: string; source: string } {
    const declared = launchedModel(runtimeArgs);
    if (declared) return { model: declared, source: '--model' };
    if (runtime === 'claude') {
        const runtimeDefault = (env.ANTHROPIC_MODEL ?? '').trim();
        if (runtimeDefault) return { model: runtimeDefault, source: 'ANTHROPIC_MODEL' };
        const fromSettings = (settingsModel ?? '').trim();
        if (fromSettings) return { model: fromSettings, source: 'settings.json' };
    }
    return { source: 'unresolved' };
}

/**
 * The `model` a settings file names, or undefined when it names none.
 *
 * Unparseable or absent files are not a resolution: the caller's next source,
 * and finally the refusal, still apply.
 */
function settingsFileModel(file: string): string | undefined {
    try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as { model?: unknown };
        const model = typeof parsed.model === 'string' ? parsed.model.trim() : '';
        return model || undefined;
    } catch {
        return undefined;
    }
}

/**
 * The `model` Claude Code would resolve from its own settings when no flag and
 * no `ANTHROPIC_MODEL` is present. Reading it is what keeps this export honest
 * at the common case: `~/.claude/settings.json` naming `opus` IS the model the
 * seat runs, so refusing there would be a false refusal, and guessing nothing
 * would leave the seat unchecked. Project settings win over user settings, the
 * order Claude Code itself applies.
 *
 * `projectDir` must be the directory the seat RUNS in, not the main checkout.
 * Claude Code resolves project settings from the tree it is started in, so a
 * launch that reads `.claude/settings.json` anywhere else reads a file the
 * runtime never opens (CORE-2761, measured below).
 */
export function claudeSettingsModel(opts: { projectDir?: string; env?: NodeJS.ProcessEnv } = {}): string | undefined {
    const env = opts.env ?? process.env;
    // `env.HOME` before `os.homedir()`: the launcher resolves the model for a
    // child whose HOME it is about to set, and a test harness that sandboxes
    // HOME must be able to prove what the child would read (XTRM-970).
    const home = (env.HOME ?? '').trim() || os.homedir();
    const configDir = (env.CLAUDE_CONFIG_DIR ?? '').trim() || path.join(home, '.claude');
    const files = [
        opts.projectDir ? path.join(opts.projectDir, '.claude', 'settings.json') : null,
        path.join(configDir, 'settings.json'),
    ].filter((file): file is string => Boolean(file));
    for (const file of files) {
        const model = settingsFileModel(file);
        if (model) return model;
    }
    return undefined;
}

/**
 * The `model` the MAIN checkout's project settings name, when the worktree the
 * seat runs in carries none of its own (CORE-2761).
 *
 * This value is never exported. It exists so a refusal can name the file the
 * operator is thinking of, because that file is usually invisible to the seat:
 * `.claude/settings.json` is gitignored, so a fresh worktree never materialises
 * it, and Claude Code reads project settings from the tree it is started in.
 * Reading the main checkout to RESOLVE (what XTRM-970 did before this) exported
 * a model the child was not running.
 */
export function strayProjectSettingsModel(
    opts: { mainRepoRoot?: string; worktreePath: string; env?: NodeJS.ProcessEnv } = { worktreePath: '' },
): { file: string; model: string } | undefined {
    const mainRepoRoot = (opts.mainRepoRoot ?? '').trim();
    if (!mainRepoRoot || !opts.worktreePath.trim()) return undefined;
    // Only a stray when the worktree cannot answer for itself: when it carries
    // its own project settings, those are the ones the child reads.
    if (settingsFileModel(path.join(opts.worktreePath, '.claude', 'settings.json'))) return undefined;
    const file = path.join(mainRepoRoot, '.claude', 'settings.json');
    const model = settingsFileModel(file);
    return model ? { file, model } : undefined;
}

/**
 * Agent identity a child must never inherit (CORE-2801). A launch writes its own
 * `XTMUX_AGENT_*` values from its pane options; a key it does not write is absent,
 * not the parent's.
 */
const INHERITED_AGENT_IDENTITY = /^XTMUX_AGENT_(?:ROLE|ISSUE|BEAD|HOLDER|TASK|DISPATCHER|PARENT_SESSION|PARENT_PANE|WORKTREE|BRANCH|PROMPT_FILE)$/;

/**
 * Drop any inherited model variable, so a resolved value is the only one a seat
 * sees, and the parent agent's identity variables, so a child never reports the
 * parent's role or issue.
 */
export function stripInheritedLaunchEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const out = { ...env };
    delete out[LAUNCH_MODEL_VAR];
    for (const key of Object.keys(out)) if (INHERITED_AGENT_IDENTITY.test(key)) delete out[key];
    return out;
}

/**
 * The environment a launch must hand its runtime so the seat can say which model
 * it is running (XTRM-970).
 *
 * `inherited` is stripped of any `PI_MODEL` first: a seat launched from inside
 * another seat would otherwise carry the PARENT's model, which is the one value
 * that must never reach a review header — a wrong model is worse than none,
 * because the cross-check would pass against the wrong answer.
 *
 * claude refuses rather than starting unchecked: it has no runtime-side variable
 * of its own, so an empty export means every review it posts bypasses the
 * XTRM-962 check. pi cannot reach that state — its runtime injects `PI_MODEL`
 * into every command it runs — so an unresolved pi launch keeps absent-means-
 * unknown instead of failing a launch that would have been checked anyway.
 */
export function launcherModelEnv(
    runtime: 'claude' | 'pi',
    runtimeArgs: readonly string[],
    env: NodeJS.ProcessEnv,
    settingsModel?: string,
    refuse: (message: string) => never = (message) => {
        process.stderr.write(message);
        process.exit(1);
    },
    stray?: { file: string; model: string },
): Record<string, string> {
    const resolved = resolveLauncherModel(runtime, runtimeArgs, env, settingsModel);
    if (!resolved.model) {
        if (runtime === 'claude') {
            const strayNote = stray
                ? '  The main checkout\'s ' + stray.file + ' names "' + stray.model + '", but this seat runs in the worktree\n'
                    + '  and Claude Code reads project settings from the tree it is started in. That file is gitignored,\n'
                    + '  so a fresh worktree never carries it.\n'
                : '';
            refuse(
                '\n  ✗ cannot resolve the model this claude seat would run: no --model argument, no ANTHROPIC_MODEL,\n'
                + '    and no "model" in .claude/settings.json or ~/.claude/settings.json\n'
                + strayNote
                + '  Pass --model <id>, set ANTHROPIC_MODEL, copy the settings file into the worktree,\n'
                + '  or declare specialist.execution.model on the role.\n'
                + '  A seat that starts without a known model posts reviews whose model header nothing can check (XTRM-970).\n',
            );
        }
        return {};
    }
    return { [LAUNCH_MODEL_VAR]: resolved.model };
}

/**
 * The model environment every launcher exports, resolved from the directory the
 * seat RUNS in (CORE-2761).
 *
 * Both spawn paths go through this one function so they cannot drift: the tmux
 * path used to read `args.repoRoot ?? worktreePath` and the direct spawn read
 * `mainRepoRoot`, which is the same file only when they agree — and measured,
 * they did not. Claude Code resolves project settings from the tree it is
 * started in, so the worktree is the only root whose answer the child reproduces.
 */
export function launcherModelResolution(
    runtime: 'claude' | 'pi',
    runtimeArgs: readonly string[],
    opts: {
        worktreePath: string;
        mainRepoRoot?: string;
        env?: NodeJS.ProcessEnv;
        refuse?: (message: string) => never;
    },
): Record<string, string> {
    const env = opts.env ?? process.env;
    if (runtime !== 'claude') return launcherModelEnv(runtime, runtimeArgs, env);
    const settingsModel = claudeSettingsModel({ projectDir: opts.worktreePath, env });
    const stray = strayProjectSettingsModel({ mainRepoRoot: opts.mainRepoRoot, worktreePath: opts.worktreePath, env });
    return launcherModelEnv(runtime, runtimeArgs, env, settingsModel, opts.refuse, stray);
}

// xt-owned flags a passthrough must not clobber. Reject with a clear error if
// the user tries to pass any of these after `--`. Session naming, prompt, and
// session-dir are set by the launcher and re-passing them silently would break
// address routing or duplicate state.
const ROLE_GUARDED_PI_FLAGS: readonly string[] = [
    '--session-dir',
    '--name',
    '--system-prompt',
    '--append-system-prompt',
    '--skill',
] as const;

// Pi flags that contradict interactive coordination or invoke pi as a batch
// tool. Warn but drop rather than fail — the caller may have tried to reuse a
// script.
const ROLE_SKIPPED_PI_FLAGS: readonly string[] = [
    '--print',
    '--list-models',
    '--export',
    '--mode',
] as const;

export interface PiArgvGuardResult {
    guardedError?: string;
    warnings: string[];
    filteredArgs: string[];
}

// Pure — no I/O. Split so tests can drive it directly. Reached from every
// launch shape (pi/claude, role/bare) since xtrm-3xgs5, so the messages stay
// runtime- and mode-neutral.
export function guardRolePassthrough(passthrough: string[]): PiArgvGuardResult {
    const warnings: string[] = [];
    const filteredArgs: string[] = [];
    for (let i = 0; i < passthrough.length; i++) {
        const arg = passthrough[i];
        const bare = arg.split('=', 1)[0];
        if (ROLE_GUARDED_PI_FLAGS.includes(bare)) {
            return {
                guardedError: `passthrough: ${bare} is set by the launcher and cannot be passed after --`,
                warnings,
                filteredArgs: [],
            };
        }
        if (ROLE_SKIPPED_PI_FLAGS.includes(bare)) {
            warnings.push(`passthrough: ignoring ${bare} — incompatible with an interactive session`);
            // consume value if next arg is not another flag
            if (!arg.includes('=') && i + 1 < passthrough.length && !passthrough[i + 1].startsWith('-')) {
                i += 1;
            }
            continue;
        }
        filteredArgs.push(arg);
    }
    return { warnings, filteredArgs };
}

// Resolve a specialist.skills.paths entry to an absolute file path.
//
// Precedence, matching the operator's mental model "try local override,
// else canonical global":
//   1. absolute or ~-prefixed → use verbatim (author knows what they want)
//   2. relative + exists at mainRepoRoot → repo-local override
//   3. relative + exists at $HOME → canonical global (post-migration home)
//   4. otherwise → return the repo-resolved path so pi produces the loud
//      "skill not found" error at the exact absolute location the operator
//      can then fix
//
// Canonical global skills now live at ~/.xtrm/skills/default with runtime
// pointers at ~/.pi/agent/skills and ~/.claude/skills. Keep a narrow fallback
// for vendored specialist specs that still name the retired active tree.
// Exported for unit testing.
export function resolveSkillPath(mainRepoRoot: string, rawPath: string): string {
    if (path.isAbsolute(rawPath)) return rawPath;
    if (rawPath === '~') return os.homedir();
    if (rawPath.startsWith('~/')) return path.join(os.homedir(), rawPath.slice(2));
    const repoResolved = path.resolve(mainRepoRoot, rawPath);
    if (existsSync(repoResolved)) return repoResolved;
    const homeResolved = path.resolve(os.homedir(), rawPath);
    if (existsSync(homeResolved)) return homeResolved;
    const migratedPath = rawPath.replace(/^\.xtrm\/skills\/active\//, '.xtrm/skills/default/');
    const migratedResolved = path.resolve(os.homedir(), migratedPath);
    if (migratedPath !== rawPath && existsSync(migratedResolved)) return migratedResolved;
    return repoResolved;
}

// Bare logical name → v2 project-pack resolution seam (xtrm-lk07w.14). The
// repo layout flattens consumer-owned skills to <root>/.xtrm/skills/<pack>/<skill>/,
// with pack names varying per repository. Mirrors the flat-pack shape used by
// discoverRepoPacks in core/skill-discovery.ts (direct child packs of the
// .xtrm/skills root, reserved tier names excluded), without its async PACK.json
// metadata walk: launch resolution is synchronous and existence-bounded. Returns
// the sole matching SKILL.md, null when no pack owns the name. Multiple matches
// fail deterministically — first-match by filesystem order is never acceptable.

function errnoCode(error: unknown): string | undefined {
    return error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
}

/** True only for a genuinely absent target. ENOTDIR is a layout violation, not
 * absence: an existing non-directory at a slot must fail loudly. */
function isEnoent(error: unknown): boolean {
    return errnoCode(error) === 'ENOENT';
}

function isPathInside(child: string, parent: string): boolean {
    const rel = path.relative(parent, child);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Replace C0/C1 control bytes and ESC with escaped forms in diagnostics so a
 * hostile skill/pack name can never inject terminal control into an error. */
function sanitizeDiagnosticName(value: string): string {
    const escaped = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, (ch) => {
        return `\\u{${ch.charCodeAt(0).toString(16).padStart(2, '0')}}`;
    });
    return escaped.length > 256 ? `${escaped.slice(0, 256)}…` : escaped;
}

function describeSkillRequest(mainRepoRoot: string, skill: string): string {
    if (!path.isAbsolute(skill)) return sanitizeDiagnosticName(skill);
    const relative = path.relative(mainRepoRoot, skill);
    return sanitizeDiagnosticName(isPathInside(skill, mainRepoRoot) ? relative : path.basename(skill));
}

/**
 * Validate the v2 pack-skill slot against the canonical skills root, per the
 * accepted fail-closed contract: ONLY a genuinely absent skill directory
 * (ENOENT) is a no-match for the pack. Every existing-but-malformed slot
 * throws a bounded, sanitized diagnostic: the slot being a file/symlink, a
 * missing/symlink/non-regular SKILL.md, an unreadable SKILL.md, or a SKILL.md
 * whose canonical location escapes the consumer skills root. Returns the
 * SKILL.md path only for the fully valid case.
 */
function probePackSkillDir(
    skillDir: string,
    skillFile: string,
    canonicalSkillsRoot: string,
    describe: string,
): string | null {
    let dirStat;
    try {
        dirStat = lstatSync(skillDir);
    } catch (error) {
        if (isEnoent(error)) return null; // genuine no-match: pack does not own the name
        throw new Error(`cannot probe project-pack skill '${sanitizeDiagnosticName(describe)}': ${errnoCode(error) ?? 'UnknownError'}`);
    }
    // An existing slot must be a real, non-symlink directory.
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        throw new Error(
            `project-pack skill '${sanitizeDiagnosticName(describe)}' slot is not a real directory.`,
        );
    }
    // SKILL.md must exist as a regular file: a missing, symlinked, directory,
    // fifo, or other special SKILL.md is a violation, not a fallback signal.
    let fileStat;
    try {
        fileStat = lstatSync(skillFile);
    } catch (error) {
        if (isEnoent(error)) {
            throw new Error(`project-pack skill '${sanitizeDiagnosticName(describe)}' has no ${SKILL_FILE_NAME}.`);
        }
        throw new Error(`cannot probe ${SKILL_FILE_NAME} for project-pack skill '${sanitizeDiagnosticName(describe)}': ${errnoCode(error) ?? 'UnknownError'}`);
    }
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
        throw new Error(
            `project-pack skill '${sanitizeDiagnosticName(describe)}' ${SKILL_FILE_NAME} is not a regular file.`,
        );
    }
    // Canonical containment: a symlinked skill dir / SKILL.md that escapes
    // .xtrm/skills is a violation, not a fallback signal.
    let canonicalFile;
    try {
        canonicalFile = realpathSync(skillFile);
    } catch (error) {
        throw new Error(`cannot canonicalize project-pack skill '${sanitizeDiagnosticName(describe)}': ${errnoCode(error) ?? 'UnknownError'}`);
    }
    if (!isPathInside(canonicalFile, canonicalSkillsRoot)) {
        throw new Error(`project-pack skill '${sanitizeDiagnosticName(describe)}' escapes the skills root.`);
    }
    try {
        accessSync(skillFile, fsConstants.R_OK);
    } catch (error) {
        throw new Error(`cannot read project-pack skill '${sanitizeDiagnosticName(describe)}': ${errnoCode(error) ?? 'UnknownError'}`);
    }
    return skillFile;
}

/**
 * Strict validation for a pack-root SKILL.md (and other optional skill files):
 * absence is a legitimate "no such skill here", but a present SKILL.md that is
 * a symlink, non-regular, unreadable, or escaping the skills root is a
 * violation and throws. Mirrors the fail-closed contract of probePackSkillDir
 * while allowing a pack container to exist without a root skill.
 */
function probeOptionalPackSkillFile(skillFile: string, canonicalSkillsRoot: string, describe: string): string | null {
    let stat;
    try {
        stat = lstatSync(skillFile);
    } catch (error) {
        if (isEnoent(error)) return null;
        throw new Error(`cannot probe project-pack skill '${sanitizeDiagnosticName(describe)}': ${errnoCode(error) ?? 'UnknownError'}`);
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error(
            `project-pack skill '${sanitizeDiagnosticName(describe)}' ${SKILL_FILE_NAME} is not a regular file.`,
        );
    }
    let canonicalFile;
    try {
        canonicalFile = realpathSync(skillFile);
    } catch (error) {
        throw new Error(`cannot canonicalize project-pack skill '${sanitizeDiagnosticName(describe)}': ${errnoCode(error) ?? 'UnknownError'}`);
    }
    if (!isPathInside(canonicalFile, canonicalSkillsRoot)) {
        throw new Error(`project-pack skill '${sanitizeDiagnosticName(describe)}' escapes the skills root.`);
    }
    try {
        accessSync(skillFile, fsConstants.R_OK);
    } catch (error) {
        throw new Error(`cannot read project-pack skill '${sanitizeDiagnosticName(describe)}': ${errnoCode(error) ?? 'UnknownError'}`);
    }
    return skillFile;
}

function resolveRepoPackSkill(mainRepoRoot: string, skillName: string): string | null {
    // A bare name is a single safe basename. Anything else cannot be a pack
    // skill reference and must keep its existing literal-path semantics.
    if (!isSafeRuntimeLinkName(skillName)) return null;
    const skillsRoot = resolveSkillsRoot(mainRepoRoot);
    let entries;
    try {
        entries = readdirSync(skillsRoot, { withFileTypes: true });
    } catch (error) {
        if (isEnoent(error)) return null; // repo has no .xtrm/skills at all
        // EACCES, EIO and ENOTDIR ('.xtrm/skills' is a file) are violations.
        throw new Error(`cannot enumerate project pack root '.xtrm/skills': ${errnoCode(error) ?? 'UnknownError'}`);
    }
    let canonicalRepoRoot: string;
    let canonicalSkillsRoot: string;
    try {
        canonicalRepoRoot = realpathSync(mainRepoRoot);
        canonicalSkillsRoot = realpathSync(skillsRoot);
    } catch (error) {
        if (isEnoent(error)) return null;
        throw new Error(`cannot canonicalize project pack root '.xtrm/skills': ${errnoCode(error) ?? 'UnknownError'}`);
    }
    // .xtrm/skills must stay inside the consumer checkout root; a skills root
    // that escapes it is a violation, not a fallback signal.
    if (!isPathInside(canonicalSkillsRoot, canonicalRepoRoot)) {
        throw new Error("project pack root '.xtrm/skills' escapes the consumer checkout root.");
    }
    const matches: ProjectPackSkillEntry[] = [];
    for (const entry of entries) {
        // Ordinary metadata files (state.json, INVARIANTS.md, ...) are skipped
        // by the directory check. A top-level non-reserved SYMLINK pack is a
        // layout violation and must fail loudly — never silently excluded
        // into a global fallback.
        if (entry.isSymbolicLink()) {
            if (!RESERVED_PACK_NAMES.has(entry.name)) {
                throw new Error(
                    `project pack '${sanitizeDiagnosticName(entry.name)}' at .xtrm/skills/${sanitizeDiagnosticName(entry.name)} is a symlink; packs must be real directories.`,
                );
            }
            continue;
        }
        if (!entry.isDirectory()) continue;
        if (RESERVED_PACK_NAMES.has(entry.name)) continue;
        const packPath = path.join(skillsRoot, entry.name);
        // Pack-root SKILL.md: optional (a pack container may hold only child
        // skills), but a present-and-malformed root skill is a violation. Its
        // runtime identity is the frontmatter name or, failing that, the pack
        // name.
        const rootSkill = probeOptionalPackSkillFile(
            path.join(packPath, SKILL_FILE_NAME),
            canonicalSkillsRoot,
            `${sanitizeDiagnosticName(entry.name)}/${SKILL_FILE_NAME}`,
        );
        if (rootSkill) {
            const runtimeName = readSkillRuntimeNameSync(rootSkill, entry.name);
            assertSafeRuntimeIdentity(runtimeName, `${sanitizeDiagnosticName(entry.name)}/${SKILL_FILE_NAME}`);
            // Canonical runtimeName OR the pack name (dirname semantics for a
            // root skill whose frontmatter renames it).
            if (runtimeName === skillName || entry.name === skillName) {
                matches.push({
                    runtimeName,
                    canonicalPath: realpathSync(rootSkill),
                    packName: entry.name,
                    repoRelativeDir: path.join('.xtrm', 'skills', entry.name),
                });
            }
        }
        // Direct child skill dirs, matched by canonical runtimeName (frontmatter
        // may differ from the directory basename, e.g. catalog -> name:
        // service-knowledge). A directory named exactly like the requested
        // skill that exists but is not a valid skill slot is a violation, not
        // a fallback signal; other child dirs without SKILL.md are not skills
        // and are skipped (canonical discovery parity).
        let children;
        try {
            children = readdirSync(packPath, { withFileTypes: true });
        } catch (error) {
            throw new Error(`cannot enumerate pack '.xtrm/skills/${sanitizeDiagnosticName(entry.name)}': ${errnoCode(error) ?? 'UnknownError'}`);
        }
        for (const child of children) {
            if (child.isSymbolicLink()) {
                if (child.name === skillName) {
                    throw new Error(
                        `project-pack skill '${sanitizeDiagnosticName(child.name)}' slot in pack '${sanitizeDiagnosticName(entry.name)}' is a symlink; must be a real directory.`,
                    );
                }
                continue;
            }
            if (!child.isDirectory()) {
                if (child.name === skillName) {
                    throw new Error(
                        `project-pack skill '${sanitizeDiagnosticName(child.name)}' slot in pack '${sanitizeDiagnosticName(entry.name)}' is not a real directory.`,
                    );
                }
                continue;
            }
            const slotDir = path.join(packPath, child.name);
            const slotFile = path.join(slotDir, SKILL_FILE_NAME);
            // SEC-FINAL-03: lstat the SKILL candidate — only a true ENOENT for
            // a non-requested child means "not a skill dir" (skip). A PRESENT
            // symlink (dangling or not), EACCES/EIO, or non-regular entry must
            // throw; an exact requested-name dir with no SKILL.md still throws.
            let slotStat;
            try {
                slotStat = lstatSync(slotFile);
            } catch (error) {
                if (isEnoent(error)) {
                    if (child.name === skillName) {
                        throw new Error(
                            `project-pack skill '${sanitizeDiagnosticName(child.name)}' slot in pack '${sanitizeDiagnosticName(entry.name)}' has no ${SKILL_FILE_NAME}.`,
                        );
                    }
                    continue; // genuinely absent: not a skill dir
                }
                throw new Error(`cannot probe ${SKILL_FILE_NAME} for pack '${sanitizeDiagnosticName(entry.name)}': ${errnoCode(error) ?? 'UnknownError'}`);
            }
            if (slotStat.isSymbolicLink() || !slotStat.isFile()) {
                throw new Error(
                    `project-pack skill '${sanitizeDiagnosticName(child.name)}' slot in pack '${sanitizeDiagnosticName(entry.name)}' ${SKILL_FILE_NAME} is not a regular file.`,
                );
            }
            const describe = `${sanitizeDiagnosticName(entry.name)}/${sanitizeDiagnosticName(child.name)}/${SKILL_FILE_NAME}`;
            const probed = probePackSkillDir(slotDir, slotFile, canonicalSkillsRoot, describe);
            if (!probed) continue;
            const runtimeName = readSkillRuntimeNameSync(slotFile, child.name);
            assertSafeRuntimeIdentity(runtimeName, describe);
            // Canonical runtimeName OR the slot directory basename: the dirname
            // arm preserves consumer layouts whose frontmatter renames the
            // skill (e.g. infra's service-knowledge/ dir with a longer name),
            // while the runtimeName arm resolves renamed children.
            if (runtimeName !== skillName && child.name !== skillName) continue;
            matches.push({
                runtimeName,
                canonicalPath: realpathSync(slotFile),
                packName: entry.name,
                repoRelativeDir: path.join('.xtrm', 'skills', entry.name, child.name),
            });
        }
    }
    if (matches.length === 0) return null;
    if (matches.length > 1) {
        // Deterministic duplicate runtime-name detection (never first-match by
        // filesystem order).
        const owners = matches
            .map((match) => sanitizeDiagnosticName(match.repoRelativeDir))
            .sort((a, b) => a.localeCompare(b));
        throw new Error(
            `skill '${sanitizeDiagnosticName(skillName)}' is ambiguous: matches project packs '${owners.join("', '")}'. `
            + 'Enable one or pass an explicit path.',
        );
    }
    return matches[0].canonicalPath;
}

/**
 * Strict normalized pack direct: containment (canonical skills root inside the
 * canonical checkout root) FIRST, then the lstat probe (regular/readable/
 * canonical SKILL.md, dangling symlink fails), then the safe canonical
 * identity. Shared by lexically-pinned relative pack requests and absolute
 * pack-shaped directs; never falls back to the HOME tier (c7e/SEC-963).
 */
function probeResolvedPackDirect(mainRepoRoot: string, skill: string, direct: string): string {
    const describedSkill = describeSkillRequest(mainRepoRoot, skill);
    let canonicalSkillsRoot: string;
    try {
        const canonicalRepoRoot = realpathSync(mainRepoRoot);
        canonicalSkillsRoot = realpathSync(resolveSkillsRoot(mainRepoRoot));
        if (!isPathInside(canonicalSkillsRoot, canonicalRepoRoot)) {
            throw new Error("project pack root '.xtrm/skills' escapes the consumer checkout root.");
        }
    } catch (error) {
        if (error instanceof Error && error.message.includes('escapes the consumer checkout root')) throw error;
        if (isEnoent(error)) {
            throw new Error(`skill '${describedSkill}' is not a valid project-pack skill`);
        }
        throw new Error(`cannot canonicalize project pack root '.xtrm/skills': ${errnoCode(error) ?? 'UnknownError'}`);
    }
    const skillDir = packSkillDir(direct);
    const slotFile = path.join(skillDir, SKILL_FILE_NAME);
    const probed = probePackSkillDir(
        skillDir,
        slotFile,
        canonicalSkillsRoot,
        sanitizeDiagnosticName(path.relative(mainRepoRoot, skillDir)),
    );
    if (!probed) {
        throw new Error(`skill '${describedSkill}' is not a valid project-pack skill`);
    }
    // Safe canonical identity required for every runtime (SEC-196-03).
    const entry = resolveProjectPackEntry(mainRepoRoot, direct);
    if (!entry) {
        throw new Error(`skill '${describedSkill}' is not a valid project-pack skill`);
    }
    // Return the canonical SKILL.md path (dir and file forms unify).
    return slotFile;
}

export function resolveRequestedSkills(
    mainRepoRoot: string,
    requested: string[],
    runtime: 'pi' | 'claude' | 'codex' = 'pi',
): string[] {
    // Runtime-targeted views (SEC-07): each runtime sees only its own enabled
    // runtime root, so a bare name can never resolve a Pi view for a Claude
    // launch and hide a valid project pack. Pi's home view is the agent
    // directory; claude/codex use their own roots.
    const repoView = runtime === 'pi' ? '.pi' : runtime === 'claude' ? '.claude' : '.agents';
    const homeView = runtime === 'pi' ? path.join('.pi', 'agent', 'skills') : path.join(repoView, 'skills');
    const resolved = requested.map((skill) => {
        // c7e: classify a RAW RELATIVE pack-shaped request LEXICALLY, pinned to
        // the main repo root, BEFORE resolveSkillPath's repo->$HOME fallback —
        // a missing repo pack must fail here and can never home-fallback into
        // matching HOME content. Absolute/~ requests keep the tiered behavior.
        const pinnedPackPath = !path.isAbsolute(skill) && !skill.startsWith('~')
            ? (isProjectPackShapePath(mainRepoRoot, path.resolve(mainRepoRoot, skill)) ? path.resolve(mainRepoRoot, skill) : null)
            : null;
        if (pinnedPackPath) {
            return probeResolvedPackDirect(mainRepoRoot, skill, pinnedPackPath);
        }
        const direct = resolveSkillPath(mainRepoRoot, skill);
        // SEC-FINAL-03 follow-up: pack-SHAPE routes through the strict probe
        // even when the target doesn't exist (dangling SKILL.md symlink) —
        // shape recognition is independent of existence.
        if (isProjectPackShapePath(mainRepoRoot, direct)) {
            return probeResolvedPackDirect(mainRepoRoot, skill, direct);
        }
        if (existsSync(direct)) {
            const valid = lstatSync(direct).isDirectory()
                ? existsSync(path.join(direct, 'SKILL.md'))
                : path.basename(direct) === 'SKILL.md';
            if (!valid) throw new Error(`skill '${describeSkillRequest(mainRepoRoot, skill)}' is not a skill directory or SKILL.md`);
            return direct;
        }

        // Enabled repo runtime-view precedes pack discovery: the operator's
        // explicit enablement resolves the name before any pack ambiguity can
        // arise. Never first-match; never shadow an enabled instance with an
        // unselected pack source.
        const repoRuntimeView = path.join(mainRepoRoot, repoView, 'skills', skill, SKILL_FILE_NAME);
        if (existsSync(repoRuntimeView)) return repoRuntimeView;

        // Project-pack tier precedes the global fallback: exactly one pack
        // match wins, multiple matches fail deterministically, zero continues.
        const repoPackSkill = resolveRepoPackSkill(mainRepoRoot, skill);
        const candidates = [
            ...(repoPackSkill ? [repoPackSkill] : []),
            path.join(os.homedir(), homeView, skill, SKILL_FILE_NAME),
            path.join(os.homedir(), '.xtrm', 'skills', 'default', skill, SKILL_FILE_NAME),
        ];
        const found = candidates.find(existsSync);
        if (!found) throw new Error(`skill '${describeSkillRequest(mainRepoRoot, skill)}' not found`);
        return found;
    });
    return [...new Set(resolved.map((skillPath) => realpathSync(skillPath)))];
}

// --- Claude pack-skill loadability (xtrm-lk07w.14) -----------------------
// Claude has no native --skill: a skill is loadable only as '/<name>' from a
// runtime root Claude discovers (<cwd>/.claude/skills or ~/.claude/skills).
// Project-pack skills live under <root>/.xtrm/skills/<pack>/ — not a runtime
// root — so the launcher materializes a bounded symlink for pack-tier skills
// inside the disposable worktree's .claude/skills after creation (the pane
// runs with cwd=worktreePath). No state.json writes: the link is
// worktree-local, non-managed (reap never touches it), and dies with the
// worktree on `xt end`.

export interface ProjectPackSkillEntry {
    /** Canonical runtime identity from SKILL.md frontmatter `name:` (fallback:
     * skill-dir basename, or pack name for a pack-root SKILL.md) — mirrors
     * skill-discovery.ts discoverSkill/discoverPackSkills semantics. */
    readonly runtimeName: string;
    /** realpath of the SKILL.md file in the main checkout. */
    readonly canonicalPath: string;
    readonly packName: string;
    /** Repo-relative directory of the skill slot, e.g.
     * `.xtrm/skills/infra/catalog` or `.xtrm/skills/infra` for a pack root. */
    readonly repoRelativeDir: string;
}

export interface ClaudePackSkillEntry extends ProjectPackSkillEntry {
    /** The '/<name>' this launch binds: the requested bare name when the slot
     * was resolved by name (including dirname-matched skills whose frontmatter
     * differs), the canonical runtimeName for explicit pack paths. */
    readonly name: string;
}

/** Pack-shaped resolved path forms: root skill file, child skill dir, child
 * skill file. Deeper descendants are never project-pack skills. */
/** Syntactic pack-shape recognition, INDEPENDENT of existence (SEC-FINAL-03
 * follow-up): a direct path under <root>/.xtrm/skills/<pack>/<skill> — even a
 * dangling SKILL.md symlink or a pack ROOT DIRECTORY — must still route
 * through the strict canonical probe instead of degrading to a generic
 * 'not found' (reviewer 751b HIGH). */
export function isProjectPackShapePath(mainRepoRoot: string, resolvedPath: string): boolean {
    const rel = path.relative(mainRepoRoot, resolvedPath);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
    const segments = rel.split(path.sep);
    if (segments[0] !== '.xtrm' || segments[1] !== 'skills') return false;
    if (segments.length === 3) return !RESERVED_PACK_NAMES.has(segments[2]); // pack root DIRECTORY
    if (segments.length === 4 && segments[3] === SKILL_FILE_NAME) return true; // pack-root skill file
    if (segments.length === 4) return !RESERVED_PACK_NAMES.has(segments[2]);    // child dir
    if (segments.length === 5 && segments[4] === SKILL_FILE_NAME) return !RESERVED_PACK_NAMES.has(segments[2]); // child file
    return false;
}

export function isProjectPackSkillPath(mainRepoRoot: string, resolvedPath: string): boolean {
    if (!isProjectPackShapePath(mainRepoRoot, resolvedPath)) return false;
    const rel = path.relative(mainRepoRoot, resolvedPath).split(path.sep);
    const packName = rel[2];
    const isRootForm = rel.length === 3 || (rel.length === 4 && rel[3] === SKILL_FILE_NAME);
    const slot = isRootForm
        ? path.join(mainRepoRoot, '.xtrm', 'skills', packName, SKILL_FILE_NAME)
        : path.join(mainRepoRoot, '.xtrm', 'skills', packName, rel[3], SKILL_FILE_NAME);
    return existsSync(slot);
}

/** Canonical runtime name of a SKILL.md, mirroring skill-discovery.ts's
 * readSkillFrontmatterName/discoverSkill semantics EXACTLY: reads the full
 * file (no truncation — the probe already established regularity/readability;
 * a concurrent read failure after that must NOT silently rename identity, so
 * it fails closed with a sanitized diagnostic). Frontmatter `name:` wins,
 * otherwise null (callers apply the dir/pack-name fallback). */
function readSkillFrontmatterNameSync(skillFile: string): string | null {
    let content: string;
    try {
        content = readFileSync(skillFile, { encoding: 'utf8' });
    } catch (error) {
        throw new Error(`cannot read project-pack skill frontmatter at '${sanitizeDiagnosticName(path.basename(path.dirname(skillFile)))}': ${errnoCode(error) ?? 'UnknownError'}`);
    }
    const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!frontmatter) return null;
    const nameLine = frontmatter[1].split(/\r?\n/).find((line) => /^name\s*:/.test(line));
    if (!nameLine) return null;
    return nameLine.replace(/^name\s*:/, '').trim().replace(/^["']|["']$/g, '').trim() || null;
}

function readSkillRuntimeNameSync(skillFile: string, fallbackName: string): string {
    return readSkillFrontmatterNameSync(skillFile) ?? fallbackName;
}

/**
 * Enforce a safe runtime identity (SEC-NEW follow-up): frontmatter names with
 * separators, dot segments, C0/C1/ESC controls, or other slash-unsafe content
 * must never resolve, alias, link, or match — bounded escaped diagnostics.
 * Strictly mirrors discoverSkill's assertSafeRuntimeLinkName and additionally
 * rejects control bytes so pi and claude aliases stay injection-free.
 */
function assertSafeRuntimeIdentity(runtimeName: string, describe: string): void {
    if (!isSafeRuntimeName(runtimeName) || !isSafeRuntimeLinkName(runtimeName)) {
        throw new Error(
            `project-pack skill '${sanitizeDiagnosticName(describe)}' declares unsafe runtime name '${sanitizeDiagnosticName(runtimeName)}'.`,
        );
    }
}

/** Normalize a resolved pack path to its skill directory (either form). */
function packSkillDir(resolvedPath: string): string {
    return path.basename(resolvedPath) === SKILL_FILE_NAME
        ? path.dirname(resolvedPath)
        : resolvedPath;
}

/** Structured canonical entry for any pack-shaped resolved path (runtimeName
 * read from frontmatter, never reconstructed from the directory basename). */
export function resolveProjectPackEntry(mainRepoRoot: string, resolvedPath: string): ProjectPackSkillEntry | null {
    if (!isProjectPackSkillPath(mainRepoRoot, resolvedPath)) return null;
    const rel = path.relative(mainRepoRoot, resolvedPath).split(path.sep);
    const isRootForm = rel.length === 3 || (rel.length === 4 && rel[3] === SKILL_FILE_NAME);
    const packName = rel[2];
    const skillFile = isRootForm
        ? path.join(mainRepoRoot, '.xtrm', 'skills', packName, SKILL_FILE_NAME)
        : path.join(mainRepoRoot, '.xtrm', 'skills', packName, rel[3], SKILL_FILE_NAME);
    if (!existsSync(skillFile)) return null;
    const fallback = isRootForm ? packName : rel[3];
    const runtimeName = readSkillRuntimeNameSync(skillFile, fallback);
    const describe = isRootForm
        ? path.join('.xtrm', 'skills', packName, SKILL_FILE_NAME)
        : path.join('.xtrm', 'skills', packName, rel[3], SKILL_FILE_NAME);
    assertSafeRuntimeIdentity(runtimeName, describe);
    return {
        runtimeName,
        canonicalPath: realpathSync(skillFile),
        packName,
        repoRelativeDir: isRootForm
            ? path.join('.xtrm', 'skills', packName)
            : path.join('.xtrm', 'skills', packName, rel[3]),
    };
}

/**
 * Deterministic claude identity binding (security fa12): for each canonical
 * pack identity, the bound '/<name>' NEVER depends on request order. Policy:
 * prefer the safe slot-dir/pack alias when ANY request names it (needed for
 * the real infra layout where the declaration names the slot dir), else the
 * sole requested name, else the canonical runtimeName; requests that name one
 * identity with several different names are rejected deterministically. Role
 * declarations carry the sp prefix name per declaration (sp resolves bare
 * declarations to slot paths, so the declared name only survives in the
 * prefix); explicit path requests contribute no name, bare requests do.
 */
export function bindClaudePackNames(
    mainRepoRoot: string,
    roleDecls: string[],
    rolePrefixNames: string[] | null,
    explicitRequests: string[],
    runtime: 'pi' | 'claude' | 'codex' = 'pi',
): { roleEntries: ClaudePackSkillEntry[]; explicitEntries: ClaudePackSkillEntry[] } {
    type Candidate = { entry: ProjectPackSkillEntry; names: Set<string>; roleOwned: boolean; explicitOwned: boolean };
    const candidates = new Map<string, Candidate>();

    const add = (raw: string, name: string | null, isExplicit: boolean): void => {
        if (typeof raw !== 'string' || !raw) return;
        const resolved = resolveRequestedSkills(mainRepoRoot, [raw], runtime)[0];
        const entry = resolved ? resolveProjectPackEntry(mainRepoRoot, resolved) : null;
        if (!entry) return;
        const bucket = candidates.get(entry.canonicalPath)
            ?? { entry, names: new Set<string>(), roleOwned: false, explicitOwned: false };
        if (isExplicit) bucket.explicitOwned = true;
        else bucket.roleOwned = true;
        if (name) bucket.names.add(name);
        candidates.set(entry.canonicalPath, bucket);
    };

    roleDecls.forEach((decl, i) => {
        const requestedName = rolePrefixNames ? rolePrefixNames[i] : null;
        const name = requestedName ?? (isSafeRuntimeLinkName(decl) && !path.isAbsolute(decl) && !decl.includes(path.sep) ? decl : null);
        add(decl, name, false);
    });
    explicitRequests.forEach((req) => {
        const name = isSafeRuntimeLinkName(req) && !path.isAbsolute(req) && !req.includes(path.sep) ? req : null;
        add(req, name, true);
    });

    const byName = (entry: ProjectPackSkillEntry): string => path.basename(entry.repoRelativeDir);
    const roleEntries: ClaudePackSkillEntry[] = [];
    const explicitEntries: ClaudePackSkillEntry[] = [];
    for (const bucket of candidates.values()) {
        const { entry, names } = bucket;
        const slotAlias = byName(entry);
        // Allowed-name policy (reviewer 78): a requested name must be the slot
        // alias or the canonical runtime name — ANY other alias rejects before
        // creation; slot wins when both are present, order-independently;
        // path-only requests (no requested name) keep canonical runtimeName
        // (approved explicit-path / old-sp contract — never force slot alias).
        for (const name of names) {
            if (name !== slotAlias && name !== entry.runtimeName) {
                throw new Error(
                    `project-pack skill '${sanitizeDiagnosticName(entry.repoRelativeDir)}' is requested under '${sanitizeDiagnosticName(name)}', `
                    + `which is neither its slot name '${sanitizeDiagnosticName(slotAlias)}' nor its canonical runtime name '${sanitizeDiagnosticName(entry.runtimeName)}'. `
                    + 'Remove the conflicting declaration.',
                );
            }
        }
        let bound: string;
        if (names.has(slotAlias)) {
            bound = slotAlias;
        } else if (names.has(entry.runtimeName)) {
            bound = entry.runtimeName;
        } else {
            bound = entry.runtimeName;
        }
        if (!isSafeRuntimeName(bound)) {
            throw new Error(
                `project-pack skill '${sanitizeDiagnosticName(entry.repoRelativeDir)}' has unsafe bound name '${sanitizeDiagnosticName(bound)}'.`,
            );
        }
        const named: ClaudePackSkillEntry = { ...entry, name: bound };
        // Independent ownership: an identity declared by the role belongs in
        // the ROLE block regardless of an explicit duplicate; only explicit-
        // only identities go to explicitEntries.
        if (bucket.roleOwned || !bucket.explicitOwned) roleEntries.push(named);
        else explicitEntries.push(named);
    }
    return { roleEntries, explicitEntries };
}

/**
 * Deduped explicit turn-1 lines: explicit identities already covered by the
 * role block (same canonical identity, coalesced bound name) are dropped, and
 * any explicit name already appearing in the role prefix is dropped — a
 * command is never emitted without ITS link, and never duplicated.
 */
export function composeClaudeExplicitLines(
    mainRepoRoot: string,
    explicitSkillPaths: string[],
    claudePackEntries: ClaudePackSkillEntry[],
    roleCommandNames: Set<string>,
): string {
    const lines = claudeExplicitLinesFor(mainRepoRoot, explicitSkillPaths, claudePackEntries)
        .split(/\r?\n/)
        .filter((line) => line.startsWith('/'));
    return lines
        .filter((line) => !roleCommandNames.has(line.slice(1)))
        .join('\n');
}

/**
 * Reconstruct the claude role command block so it carries exactly ONE command
 * per canonical identity (seconder ca9f): pack declarations are rewritten to
 * the deterministic bound name (duplicates for one identity are removed, even
 * when the sp prefix named them differently); non-pack declarations keep
 * their sp prefix name (or basename in the fallback) in declaration order.
 */
export function composeClaudeRoleBlock(
    mainRepoRoot: string,
    roleDecls: string[],
    spPrefixNames: string[] | null,
    roleEntries: ClaudePackSkillEntry[],
    runtime: 'pi' | 'claude' | 'codex' = 'pi',
): string {
    const entryByPath = new Map(roleEntries.map((entry) => [entry.canonicalPath, entry]));
    const emitted = new Set<string>();
    const lines: string[] = [];
    for (let i = 0; i < roleDecls.length; i += 1) {
        // SEC-02: resolve EACH declaration individually — resolveRequestedSkills
        // dedupes at the array level, which would corrupt raw-declaration index
        // alignment for duplicate alias declarations.
        let entry: ClaudePackSkillEntry | undefined;
        try {
            const resolved = resolveRequestedSkills(mainRepoRoot, [roleDecls[i]], runtime)[0];
            entry = resolved ? entryByPath.get(realpathSync(resolved)) : undefined;
        } catch {
            entry = undefined;
        }
        if (entry) {
            if (emitted.has(entry.canonicalPath)) continue; // duplicate identity: rewritten/removed
            emitted.add(entry.canonicalPath);
            lines.push(`/${entry.name}`);
            continue;
        }
        const name = spPrefixNames?.[i]
            ?? (path.basename(roleDecls[i]) === SKILL_FILE_NAME ? path.basename(path.dirname(roleDecls[i])) : path.basename(roleDecls[i]));
        lines.push(`/${name}`);
    }
    return lines.length === 0 ? '' : `${lines.join('\n')}\n\n`;
}

/** Safe slash-name check for runtime identities (claude link targets). */
function isSafeRuntimeName(name: string): boolean {
    return /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name);
}

/** Logical slash name of a resolved project-pack skill path (SEC-03 uses it
 * for the codex unsupported-error message). */
export function projectPackSkillName(mainRepoRoot: string, resolvedPath: string): string | null {
    const entry = resolveProjectPackEntry(mainRepoRoot, resolvedPath);
    return entry && isSafeRuntimeName(entry.runtimeName) ? entry.runtimeName : null;
}

/**
 * Preflight gate for claude role-declared and explicit --skill paths that
 * resolved to a project pack. The pack path is not natively discoverable, so
 * the worktree link below carries loadability; what must fail here is a name
 * conflict that would make claude load a different skill than the one
 * requested — an occupied main-root slot with different content, or a
 * same-named user-global (v2 policy: user-global silently wins for claude,
 * so the pack skill would be shadowed). Applies to the combined
 * role-declared + operator-requested set, before worktree creation.
 */
/** Normalize gate/materializer inputs: strings resolve to their canonical
 * entry (name = runtimeName); structured entries carry the bound name. */
function normalizeClaudeEntry(
    mainRepoRoot: string,
    item: string | ClaudePackSkillEntry,
): ClaudePackSkillEntry | null {
    if (typeof item === 'string') {
        const entry = resolveProjectPackEntry(mainRepoRoot, item);
        return entry ? { ...entry, name: entry.runtimeName } : null;
    }
    return item;
}

export function assertClaudePackSkillsLoadable(mainRepoRoot: string, resolvedPaths: Array<string | ClaudePackSkillEntry>): void {
    // Pairwise identity guard (SEC-06 + SEC-NEW-02): every resolved pack skill
    // contributes its bound '/<name>' -> canonical identity; two different
    // identities for one bound name must fail before worktree creation.
    const identities = new Map<string, { identity: string; dir: string }>();
    for (const item of resolvedPaths) {
        const entry = normalizeClaudeEntry(mainRepoRoot, item);
        if (!entry) continue;
        const name = entry.name;
        if (!isSafeRuntimeName(name)) {
            throw new Error(
                `project pack skill in '${sanitizeDiagnosticName(entry.repoRelativeDir)}' declares unsafe runtime name '${sanitizeDiagnosticName(name)}'.`,
            );
        }
        const existing = identities.get(name);
        if (existing && existing.identity !== entry.canonicalPath) {
            const firstRel = sanitizeDiagnosticName(entry.repoRelativeDir);
            const secondRel = sanitizeDiagnosticName(existing.dir);
            throw new Error(
                `skill '/${sanitizeDiagnosticName(name)}' is declared from two different project packs `
                + `(${firstRel} vs ${secondRel}). Remove the duplicate declaration.`,
            );
        }
        identities.set(name, { identity: entry.canonicalPath, dir: entry.repoRelativeDir });
        const requestedFile = entry.canonicalPath;
        const mainSlotFile = path.join(mainRepoRoot, '.claude', 'skills', name, SKILL_FILE_NAME);
        if (existsSync(mainSlotFile)) {
            // Local slot: allowed only when it already resolves to the
            // requested skill; anything else would load different content.
            // Validating local first must never skip the global check.
            let localIsRequested = false;
            try {
                localIsRequested = realpathSync(mainSlotFile) === requestedFile;
            } catch {
                localIsRequested = false;
            }
            if (!localIsRequested) {
                throw new Error(
                    `skill '/${sanitizeDiagnosticName(name)}' resolves to a project pack but ${path.join(mainRepoRoot, '.claude', 'skills', name)} `
                    + 'already holds a different skill. Remove or rename that slot, then retry.',
                );
            }
        }
        // Always consulted, independent of the local slot outcome.
        const homeSlot = path.join(os.homedir(), '.claude', 'skills', name);
        if (existsSync(homeSlot)) {
            throw new Error(
                `skill '/${sanitizeDiagnosticName(name)}' resolves to a project pack but a same-named global skill exists at ${homeSlot}. `
                + 'Remove or rename the global skill, then retry.',
            );
        }
        // Divergent-name fail-safe (reviewer 7f5): when the bound alias differs
        // from the canonical runtimeName, claude could also load '/<runtimeName>'.
        // Occupied local/user-global namespace under the runtimeName is allowed
        // only when it holds the SAME canonical content — wrong content or an
        // occupied unknown slot must fail deterministically.
        if (name !== entry.runtimeName) {
            const canonicalSlotFile = path.join(mainRepoRoot, '.claude', 'skills', entry.runtimeName, SKILL_FILE_NAME);
            if (existsSync(canonicalSlotFile)) {
                let same = false;
                try { same = realpathSync(canonicalSlotFile) === entry.canonicalPath; } catch { same = false; }
                if (!same) {
                    throw new Error(
                        `skill '/${sanitizeDiagnosticName(name)}' resolves to a project pack whose canonical runtime name '${sanitizeDiagnosticName(entry.runtimeName)}' `
                        + `is occupied by a different skill at ${path.join(mainRepoRoot, '.claude', 'skills', entry.runtimeName)}. `
                        + 'Remove or rename that slot, then retry.',
                    );
                }
            }
            const canonicalHomeSlot = path.join(os.homedir(), '.claude', 'skills', entry.runtimeName);
            if (existsSync(canonicalHomeSlot)) {
                throw new Error(
                    `skill '/${sanitizeDiagnosticName(name)}' resolves to a project pack whose canonical runtime name '${sanitizeDiagnosticName(entry.runtimeName)}' `
                    + `is shadowed by a global skill at ${canonicalHomeSlot}. Remove or rename the global skill, then retry.`,
                );
            }
        }
    }
}

/**
 * Materialize worktree-local '.claude/skills/<runtimeName>' links for resolved
 * pack-tier skills so the claude pane (cwd=worktreePath) can load them as
 * '/<runtimeName>'. Link names and identities come from the canonical
 * SKILL.md frontmatter name, never the directory basename (SEC-NEW-02).
 * Required startup state: an occupied slot that does not already resolve to
 * the requested skill, or a same-named user-global slot, throws instead of
 * silently loading a different skill. Returns the created link paths.
 */
export function ensureClaudePackSkillLinks(worktreePath: string, mainRepoRoot: string, resolvedPaths: Array<string | ClaudePackSkillEntry>): string[] {
    const created: string[] = [];
    try {
        const seen = new Set<string>();
        for (const item of resolvedPaths) {
            const entry = normalizeClaudeEntry(mainRepoRoot, item);
            if (!entry) continue;
            if (seen.has(entry.canonicalPath)) continue;
            seen.add(entry.canonicalPath);
            const name = entry.name;
            if (!isSafeRuntimeName(name)) {
                throw new Error(
                    `cannot link pack skill in '${sanitizeDiagnosticName(entry.repoRelativeDir)}': unsafe runtime name '${sanitizeDiagnosticName(name)}'.`,
                );
            }
            // Same-skill user-global slot is still a shadow for claude (global
            // wins); the preflight gate rejects this before creation, and
            // materialization refuses it defensively as well.
            const homeSlot = path.join(os.homedir(), '.claude', 'skills', name);
            if (existsSync(homeSlot)) {
                throw new Error(
                    `cannot link pack skill '${sanitizeDiagnosticName(name)}' into the worktree: same-named user-global exists at ${homeSlot}. `
                    + 'Remove or rename the global skill, then retry.',
                );
            }
            // SEC-05: link the WORKTREE-LOCAL pack copy — the launched pane's
            // checkout is the session's immutable view; the main checkout stays
            // mutable and is never a link target.
            const wtSkillDir = path.join(worktreePath, entry.repoRelativeDir);
            const wtSkillFile = path.join(wtSkillDir, SKILL_FILE_NAME);
            // Divergent-name fail-safe (reviewer 7f5): the canonical runtimeName
            // namespace in the worktree must not hold different content.
            if (name !== entry.runtimeName) {
                const wtCanonicalSlot = path.join(worktreePath, '.claude', 'skills', entry.runtimeName, SKILL_FILE_NAME);
                if (existsSync(wtCanonicalSlot)) {
                    let same = false;
                    try { same = realpathSync(wtCanonicalSlot) === realpathSync(wtSkillFile); } catch { same = false; }
                    if (!same) {
                        throw new Error(
                            `cannot link pack skill '${sanitizeDiagnosticName(name)}': the worktree canonical runtime name '${sanitizeDiagnosticName(entry.runtimeName)}' `
                            + 'slot holds different content. Remove or rename that slot, then retry.',
                        );
                    }
                }
            }
            const wtSkillsRoot = resolveSkillsRoot(worktreePath);
            let wtRoot: string;
            let canonicalWtSkillsRoot: string;
            try {
                wtRoot = realpathSync(worktreePath);
                canonicalWtSkillsRoot = realpathSync(wtSkillsRoot);
            } catch (error) {
                if (isEnoent(error)) {
                    throw new Error(
                        `cannot link pack skill '${sanitizeDiagnosticName(name)}': the worktree does not contain .xtrm/skills. `
                        + 'Pack skills must be tracked so worktrees receive them.',
                    );
                }
                throw new Error(`cannot canonicalize the worktree skills root: ${errnoCode(error) ?? 'UnknownError'}`);
            }
            if (!isPathInside(canonicalWtSkillsRoot, wtRoot)) {
                throw new Error(
                    `cannot link pack skill '${sanitizeDiagnosticName(name)}': the worktree skills root escapes the worktree root.`,
                );
            }
            const describe = `${sanitizeDiagnosticName(entry.repoRelativeDir)}/${SKILL_FILE_NAME}`;
            // Shared fail-closed probe: absent worktree slot -> no match ->
            // 'must be tracked'; any malformed local copy throws its bounded
            // diagnostic (SEC-02/05).
            const probed = probePackSkillDir(wtSkillDir, wtSkillFile, canonicalWtSkillsRoot, describe);
            if (!probed) {
                throw new Error(
                    `cannot link pack skill '${sanitizeDiagnosticName(name)}': ${describe} is absent from the worktree. `
                    + 'Pack skills must be tracked so worktrees receive them.',
                );
            }
            // The worktree copy must carry the SAME canonical runtime identity;
            // a divergent copy would link the wrong skill under this name.
            const wtRuntimeName = readSkillRuntimeNameSync(wtSkillFile, path.basename(wtSkillDir));
            if (wtRuntimeName !== entry.runtimeName) {
                throw new Error(
                    `cannot link pack skill '${sanitizeDiagnosticName(name)}': the worktree copy at '${describe}' `
                    + `declares runtime name '${sanitizeDiagnosticName(wtRuntimeName)}'.`,
                );
            }
            const linkPath = path.join(worktreePath, '.claude', 'skills', name);
            if (existsSync(linkPath)) {
                // Occupied: allowed only when it already resolves to the
                // requested worktree skill; anything else would load a
                // different skill under the same '/<name>'.
                try {
                    const slotFile = path.join(linkPath, SKILL_FILE_NAME);
                    if (realpathSync(slotFile) === realpathSync(wtSkillFile)) {
                        continue;
                    }
                } catch {
                    // broken link or non-skill content: falls through to error
                }
                throw new Error(
                    `cannot link pack skill '${name}' into the worktree: ${path.join(worktreePath, '.claude', 'skills', name)} `
                    + 'already holds a different skill. Remove or rename that slot, then retry.',
                );
            }
            mkdirSync(path.dirname(linkPath), { recursive: true });
            // Symlink targets resolve relative to the link's own directory
            // (.claude/skills), not the worktree root.
            const target = path.relative(path.dirname(linkPath), wtSkillDir);
            symlinkSync(target, linkPath, 'dir');
            created.push(linkPath);
            // Verify link identity after creation and roll back on mismatch
            // (SEC-05/06): never leave a link that resolves elsewhere.
            try {
                if (realpathSync(path.join(linkPath, SKILL_FILE_NAME)) !== realpathSync(wtSkillFile)) {
                    unlinkSync(linkPath);
                    created.pop();
                    throw new Error(`pack skill link '${name}' failed identity verification and was removed.`);
                }
            } catch (error) {
                if (error instanceof Error && error.message.includes('failed identity verification')) throw error;
                unlinkSync(linkPath);
                created.pop();
                throw new Error(`pack skill link '${name}' failed identity verification and was removed: ${errnoCode(error) ?? 'UnknownError'}`);
            }
        }
        return created;
    } catch (error) {
        // Transactional rollback (SEC-06): remove any links this call created
        // before propagating — no orphan launcher-owned state.
        for (const link of created) {
            try { unlinkSync(link); } catch { /* best-effort */ }
        }
        throw error;
    }
}

/**
 * Repo-managed skill tiers are authoring/vendor sources, not installed runtime
 * scopes: after the global migration only ~/.xtrm/skills carries the installed
 * default/optional/user skills and the active/ view the runtimes discover
 * (docs/skills-tier-architecture.md; CORE-2516).
 */
const REPO_MANAGED_DECLARATION_TIERS = new Set(['default', 'optional']);

/** True when the requested SKILL.md sits at `<repo>/.xtrm/skills/<tier>/<name>`
 * for a repo-managed tier — i.e. the declaration names a skill of that tier
 * rather than pointing at an installed runtime scope. */
function isRepoManagedTierDeclaration(mainRepoRoot: string, requestedFile: string, name: string): boolean {
    const tierRoot = path.join(mainRepoRoot, '.xtrm', 'skills');
    const relative = path.relative(tierRoot, path.dirname(requestedFile));
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return false;
    const [tier, ...rest] = relative.split(path.sep);
    return REPO_MANAGED_DECLARATION_TIERS.has(tier) && rest.join(path.sep) === name;
}

/** A skill served by Claude's discovery root is "enabled" only when it
 * canonicalises into the managed skills store, never into an unrelated tree. */
function isManagedSkillsStorePath(skillFile: string): boolean {
    return isPathInside(realpathSync(skillFile), path.join(os.homedir(), '.xtrm', 'skills'));
}

export interface ClaudeSkillViewSubstitution {
    declared: string;
    loaded: string;
}

/**
 * Claude loads '/<name>' from its own discovery roots (repo .claude/skills or
 * ~/.claude/skills), never from the path xt hands it. A role declaration into a
 * repo-managed tier therefore only names a skill: every role in this repo would
 * otherwise be unlaunchable merely because the repo carries an authoring copy
 * that shadows the installed one for sp. With `acceptManagedViewSubstitution`
 * such a declaration is satisfied by the enabled view's same-named skill and
 * reported as a substitution; every other mismatch keeps the strict
 * exact-realpath gate, so an operator --skill path stays a hard pin.
 */
export function assertClaudeSkillsDiscoverable(
    mainRepoRoot: string,
    requestedPaths: string[],
    options: { acceptManagedViewSubstitution?: boolean } = {},
): ClaudeSkillViewSubstitution[] {
    const substitutions: ClaudeSkillViewSubstitution[] = [];
    for (const requestedPath of requestedPaths) {
        const requestedFile = path.basename(requestedPath) === 'SKILL.md'
            ? requestedPath
            : path.join(requestedPath, 'SKILL.md');
        const name = path.basename(path.dirname(requestedFile));
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)) {
            throw new Error(`invalid Claude skill name '${name}' from '${requestedPath}'`);
        }
        const repoCandidate = path.join(mainRepoRoot, '.claude', 'skills', name, 'SKILL.md');
        const homeCandidate = path.join(os.homedir(), '.claude', 'skills', name, 'SKILL.md');
        const requestedRealPath = realpathSync(requestedFile);
        if ([repoCandidate, homeCandidate].some((candidate) => existsSync(candidate) && realpathSync(candidate) === requestedRealPath)) continue;
        if (options.acceptManagedViewSubstitution
            && isRepoManagedTierDeclaration(mainRepoRoot, requestedFile, name)
            && existsSync(homeCandidate)
            && isManagedSkillsStorePath(homeCandidate)) {
            substitutions.push({ declared: requestedPath, loaded: homeCandidate });
            continue;
        }
        throw new Error(
            `skill '${requestedPath}' is not discoverable by Claude as '/${name}'. `
            + `Install or enable the same skill under .claude/skills/${name} before launching.`,
        );
    }
    return substitutions;
}

// Exposed for unit testing. sp view <name> --raw is the source of truth for
// specialist resolution — do not reimplement its .specialists/user + installed
// package precedence here. Declared skill paths are returned verbatim (bare
// names and unresolved relatives stay raw): resolveRequestedSkills is the
// single resolver for role-declared and operator-requested skills, so a bare
// name like 'service-knowledge' can reach v2 project-pack discovery instead of
// being frozen into a nonexistent repo-resolved path at parse time.
export function parseSpecialistJson(name: string, raw: string, mainRepoRoot: string = process.cwd()): ResolvedRole {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new Error(`sp view ${name} --raw did not return JSON`);
    }
    const spec = (parsed as { specialist?: Record<string, unknown> } | null)?.specialist;
    if (!spec || typeof spec !== 'object') {
        throw new Error(`role '${name}': missing 'specialist' key in sp output`);
    }
    const promptSection = (spec as { prompt?: unknown }).prompt as { system?: unknown } | undefined;
    const systemPrompt = promptSection?.system;
    if (typeof systemPrompt !== 'string' || !systemPrompt.trim()) {
        throw new Error(`role '${name}': specialist.prompt.system is empty`);
    }
    const skillsSection = (spec as { skills?: unknown }).skills as { paths?: unknown } | undefined;
    const rawPaths = skillsSection?.paths;
    const skillPaths = Array.isArray(rawPaths)
        ? rawPaths
            .filter((p): p is string => typeof p === 'string' && p.length > 0)
        : [];
    const mode = (spec as { system_prompt_mode?: unknown }).system_prompt_mode;
    if (mode === 'replace') {
        // Interactive pi must keep AGENTS.md + coding base. Warn and force append.
        process.stderr.write(kleur.yellow(
            `  ⚠ role '${name}': system_prompt_mode=replace ignored; forcing append\n`,
        ));
    }

    // execution.{model,thinking_level,extensions} — all optional. CLI flags win
    // over these at launch time; specialists set them as sensible defaults.
    const execution = (spec as { execution?: unknown }).execution as
        | { model?: unknown; thinking_level?: unknown; extensions?: unknown; interactive?: unknown; model_by_scrutiny?: unknown }
        | undefined;
    const model = typeof execution?.model === 'string' && execution.model ? execution.model : undefined;
    const thinkingLevel = typeof execution?.thinking_level === 'string' && execution.thinking_level ? execution.thinking_level : undefined;
    let extensions: Record<string, boolean> | undefined;
    if (execution?.extensions && typeof execution.extensions === 'object' && !Array.isArray(execution.extensions)) {
        const map: Record<string, boolean> = {};
        for (const [k, v] of Object.entries(execution.extensions as Record<string, unknown>)) {
            if (typeof v === 'boolean') map[k] = v;
        }
        if (Object.keys(map).length > 0) extensions = map;
    }
    // Tri-state: only an explicit boolean is meaningful. Anything else (absent,
    // null, a string) reads as "not declared" so an older Specialists release
    // stays launchable. xtrm-6hey0.3.
    const interactive = typeof execution?.interactive === 'boolean' ? execution.interactive : undefined;
    const modelByScrutiny = parseModelByScrutiny(execution?.model_by_scrutiny);
    return { name, systemPrompt, skillPaths, model, thinkingLevel, extensions, interactive, ...(modelByScrutiny ? { modelByScrutiny } : {}) };
}

function isUnsupportedSurfaceOption(stderr: string): boolean {
    return /unknown (?:option|flag)|unrecognized option|unexpected argument|invalid option/i.test(stderr);
}

export function resolveRole(
    name: string,
    mainRepoRoot: string = process.cwd(),
    runtime: 'pi' | 'claude' = 'pi',
    allowLegacyFallback = false,
): ResolvedRole {
    // SEC-01: sp resolves repo-local .specialists specs from its cwd — pin it
    // to the main checkout root so a subdirectory launch still sees them.
    let result = spawnSync('sp', ['view', name, '--raw', '--surface', runtime], {
        cwd: mainRepoRoot,
        encoding: 'utf8',
        stdio: 'pipe',
    });
    const stderr = (result.stderr ?? '').trim();

    // Older Specialists releases predate surface-aware model resolution. Pi
    // can safely retain its historical merged-default behavior. Claude may do
    // so only when an explicit CLI model makes the role default irrelevant;
    // normal launches must fail rather than reintroduce provider leakage.
    if (result.status !== 0
        && (runtime === 'pi' || allowLegacyFallback)
        && isUnsupportedSurfaceOption(stderr)) {
        // Legacy sp: same main-root cwd so repo-local specs resolve from a
        // subdirectory launch (reviewer 751b MED).
        result = spawnSync('sp', ['view', name, '--raw'], {
            cwd: mainRepoRoot,
            encoding: 'utf8',
            stdio: 'pipe',
        });
    }
    if (result.status !== 0) {
        const error = (result.stderr ?? '').trim() || 'unknown error';
        if (runtime === 'claude' && isUnsupportedSurfaceOption(error)) {
            throw new Error(
                `role '${name}': Specialists does not support surface-aware Claude model resolution; `
                + `upgrade @jaggerxtrm/specialists before launching xt claude --role`,
            );
        }
        throw new Error(`role '${name}' not found via sp view (${error})`);
    }
    return parseSpecialistJson(name, result.stdout ?? '', mainRepoRoot);
}

export interface RenderedRoleTask {
    initialPrompt: string;
    promptHash: string;
    components: Array<{ kind: string; name: string; tokens: number; bytes: number }>;
}

export function renderRoleTask(args: {
    role: string;
    issue: string;
    cwd: string;
    runtime: 'pi' | 'claude';
}): RenderedRoleTask {
    const result = spawnSync('sp', [
        'render-task', args.role,
        '--issue-ref', args.issue,
        '--cwd', args.cwd,
        '--context-depth', '3',
        '--surface', args.runtime,
    ], {
        cwd: args.cwd,
        encoding: 'utf8',
        stdio: 'pipe',
        maxBuffer: 16 * 1024 * 1024,
    });

    let parsed: unknown;
    try {
        parsed = JSON.parse(result.stdout ?? '');
    } catch {
        throw new Error(`role '${args.role}': specialists render-task returned invalid JSON`);
    }
    const output = parsed as {
        ok?: unknown;
        initial_prompt?: unknown;
        prompt_hash?: unknown;
        components?: unknown;
        error?: { code?: unknown; message?: unknown };
    };
    if (result.status !== 0 || output.ok !== true) {
        const code = typeof output.error?.code === 'string' ? output.error.code : 'render_failed';
        const message = typeof output.error?.message === 'string' ? output.error.message : 'unknown error';
        throw new Error(`role '${args.role}': ${code}: ${message}`);
    }
    if (typeof output.initial_prompt !== 'string' || typeof output.prompt_hash !== 'string') {
        throw new Error(`role '${args.role}': specialists render-task returned an invalid success payload`);
    }
    const components = Array.isArray(output.components)
        ? output.components.filter((component): component is RenderedRoleTask['components'][number] => {
            if (!component || typeof component !== 'object') return false;
            const value = component as Record<string, unknown>;
            return typeof value.kind === 'string'
                && typeof value.name === 'string'
                && typeof value.tokens === 'number'
                && typeof value.bytes === 'number';
        })
        : [];
    return { initialPrompt: output.initial_prompt, promptHash: output.prompt_hash, components };
}

function slugifyForSession(input: string): string {
    const s = input.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    return s.slice(0, 32) || 'x';
}

/**
 * D7 (CORE-2727): a tmux `-e` sets an environment entry, it cannot remove one, so
 * a dispatcher key the launch exports no value for would keep whatever the tmux
 * server's own environment still holds (a stale dispatcher from a previous
 * launch, for example). The pane command therefore clears every such key with
 * `env -u` before the runtime starts. Empty when the launch has a value for all
 * of them.
 */
export function paneUnsetPrefix(env: Record<string, string>): string {
    const absent = [...absentDispatcherEnvKeys(env), ...absentLaunchIdentityKeys(env)];
    if (absent.length === 0) return '';
    return ['env', ...absent.flatMap((key) => ['-u', shellQuote(key)])].join(' ');
}

/** One cap for the inherited git transport entries this module copies or clears. */
const MAX_INHERITED_GIT_CONFIG = 1024;

/** Every key that says WHO is launching; absent from the pane env, none may be inherited. */
const LAUNCH_IDENTITY_ENV_KEYS: readonly string[] = ['XTRM_ROLE', 'SPECIALISTS_JOB_ID', 'XTRM_SUPERVISOR_LAUNCH'];

/**
 * Identity keys the pane environment does not export but the process that created
 * the pane carries. A tmux `-e` cannot remove a key, and a pane child inherits the
 * server's (or, for a current-pane launch, the launcher's) environment, so without
 * this an `xt attach --fresh` from a role pane would hand its `XTRM_ROLE` and its
 * git transport to the worker it starts. Review item 1 of round 4: the Codex
 * launch shares this list, so all three runtimes clear the same keys.
 */
export function absentLaunchIdentityKeys(env: Record<string, string>, inherited: NodeJS.ProcessEnv = process.env): string[] {
    const keys: string[] = [];
    for (const key of LAUNCH_IDENTITY_ENV_KEYS) {
        const value = env[key];
        const wasSet = (inherited[key] ?? '').trim() !== '';
        if ((typeof value !== 'string' || value.trim() === '') && wasSet) keys.push(key);
    }
    const count = Number(inherited.GIT_CONFIG_COUNT ?? '');
    const inheritedSlots = Number.isInteger(count) && count > 0 ? Math.min(count, MAX_INHERITED_GIT_CONFIG) : 0;
    if (inheritedSlots > 0 && (env.GIT_CONFIG_COUNT ?? '').trim() === '') {
        keys.push('GIT_CONFIG_COUNT');
        for (let index = 0; index < inheritedSlots; index += 1) {
            if (!(env[`GIT_CONFIG_KEY_${index}`] ?? '').trim()) keys.push(`GIT_CONFIG_KEY_${index}`);
            if (!(env[`GIT_CONFIG_VALUE_${index}`] ?? '').trim()) keys.push(`GIT_CONFIG_VALUE_${index}`);
        }
    }
    return keys;
}

/** `command` behind the pane's `env -u` unsets (D7); unchanged when there are none. */
export function withPaneUnsets(command: string, env: Record<string, string>): string {
    const prefix = paneUnsetPrefix(env);
    return prefix ? `${prefix} ${command}` : command;
}

/**
 * The same D7 unsets for an argv command (a tmux `--` launch passes argv, not a
 * shell string): `env -u KEY ...` in front of the runtime argv, for exactly the
 * keys `absentDispatcherEnvKeys` reports. Unchanged when there are none.
 */
export function withPaneUnsetsArgv(argv: string[], env: Record<string, string>): string[] {
    const absent = [...absentDispatcherEnvKeys(env), ...absentLaunchIdentityKeys(env)];
    if (absent.length === 0) return argv;
    return ['env', ...absent.flatMap((key) => ['-u', key]), ...argv];
}

/** POSIX single-quote for one argv token; shared with the Codex launcher. */
export function shellQuote(s: string): string {
    return `'${s.replace(/'/g, `'\\''`)}'`;
}

function resolveRuntimeExecutable(runtime: 'pi' | 'claude'): string | null {
    const result = spawnSync('sh', ['-c', 'command -v "$1"', 'xtrm', runtime], {
        encoding: 'utf8',
        stdio: 'pipe',
    });
    const executable = (result.stdout ?? '').trim();
    return result.status === 0 && executable
        ? path.resolve(process.cwd(), executable)
        : null;
}

export function createRuntimeBufferName(): string {
    return `xtrm-role-${randomBytes(16).toString('hex')}`;
}

function deleteRuntimeBuffer(bufferName: string, socketArgs: string[] = []): void {
    spawnSync('tmux', [...socketArgs, 'delete-buffer', '-b', bufferName], { stdio: 'ignore' });
}

export function buildBufferedRuntimeCommand(
    bufferName: string,
    payloadWaitTimeoutMs: number = TMUX_PAYLOAD_READY_TIMEOUT_MS,
): string {
    const script = [
        "const { execFileSync, spawnSync } = require('node:child_process')",
        "const path = require('node:path')",
        'const buffer = process.argv[1]',
        "const cleanup = () => spawnSync('tmux', ['delete-buffer', '-b', buffer], { stdio: 'ignore' })",
        "for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => { cleanup(); process.exit(1) })",
        'let raw',
        'try {',
        "  execFileSync('tmux', ['wait-for', '-S', `${buffer}-consumer-ready`])",
        `  execFileSync('tmux', ['wait-for', \`\${buffer}-ready\`], { timeout: ${payloadWaitTimeoutMs}, killSignal: 'SIGTERM', stdio: 'ignore' })`,
        "  raw = execFileSync('tmux', ['show-buffer', '-b', buffer], { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 })",
        '} finally {',
        '  cleanup()',
        '}',
        'const payload = JSON.parse(raw)',
        "if (typeof payload.runtimeCmd !== 'string' || !['pi', 'claude'].includes(path.basename(payload.runtimeCmd)) || (!['pi', 'claude'].includes(payload.runtimeCmd) && !path.isAbsolute(payload.runtimeCmd)) || !Array.isArray(payload.runtimeArgs) || payload.runtimeArgs.some((arg) => typeof arg !== 'string')) process.exit(2)",
        "const sessionEnv = payload.sessionEnv === undefined ? {} : payload.sessionEnv",
        "if (typeof sessionEnv !== 'object' || sessionEnv === null || Array.isArray(sessionEnv) || Object.entries(sessionEnv).some(([k, v]) => typeof k !== 'string' || typeof v !== 'string' || !/^XTRM_[A-Z0-9_]+$/.test(k))) process.exit(2)",
        "const result = spawnSync(payload.runtimeCmd, payload.runtimeArgs, { stdio: 'inherit', env: { ...process.env, ...sessionEnv } })",
        'if (result.error) throw result.error',
        'process.exit(result.status ?? 1)',
    ].join(';');
    return [process.execPath, '-e', script, bufferName].map(shellQuote).join(' ');
}

/**
 * Probe `sp render-skill-prefix --help` once at launcher startup. Newer sp
 * versions provide the canonical prefix directly; older versions fall back
 * to the merged role's declared skill paths. xtrm-8zsi1.
 */
export function probeSkillPrefixAvailable(): { ok: true } | { ok: false; error: string } {
    const r = spawnSync('sp', ['render-skill-prefix', '--help'], {
        stdio: 'pipe',
        encoding: 'utf8',
    });
    if (r.status === 0) return { ok: true };
    const stderr = (r.stderr ?? '').toString();
    return {
        ok: false,
        error: `sp render-skill-prefix not available (needed for trusted role launch prefixes).\n`
            + `Upgrade specialists: npm i -g @jaggerxtrm/specialists@latest\n`
            + `Original error: ${stderr.trim() || 'unknown'}`,
    };
}

export interface RenderSkillPrefixResult {
    /** May be the empty string when the specialist declares no skills. */
    skillPrefix: string;
}

/**
 * Call `sp render-skill-prefix <name> --surface pi|claude` and return the
 * skill_prefix string. Empty string is a legitimate result (no declared
 * skills). Throws with a specific error message when sp errors out with a
 * structured `{ok:false, error:{code,message}}` payload. xtrm-8zsi1.
 */
export function renderSkillPrefix(args: {
    role: string;
    runtime: 'pi' | 'claude';
    cwd?: string;
}): RenderSkillPrefixResult {
    const r = spawnSync(
        'sp',
        ['render-skill-prefix', args.role, '--surface', args.runtime],
        {
            cwd: args.cwd ?? process.cwd(),
            stdio: 'pipe',
            encoding: 'utf8',
            maxBuffer: 4 * 1024 * 1024,
        },
    );

    let parsed: unknown;
    try {
        parsed = JSON.parse(r.stdout ?? '');
    } catch {
        throw new Error(`role '${args.role}': sp render-skill-prefix returned invalid JSON`);
    }
    const output = parsed as {
        ok?: unknown;
        skill_prefix?: unknown;
        error?: { code?: unknown; message?: unknown };
    };
    if (r.status !== 0 || output.ok !== true) {
        const code = typeof output.error?.code === 'string' ? output.error.code : 'render_failed';
        const message = typeof output.error?.message === 'string' ? output.error.message : 'unknown error';
        throw new Error(`role '${args.role}': ${code}: ${message}`);
    }
    if (typeof output.skill_prefix !== 'string') {
        throw new Error(`role '${args.role}': sp render-skill-prefix returned no skill_prefix string`);
    }
    return { skillPrefix: output.skill_prefix };
}

/**
 * Position-0 '/' safety check on the composed turn-1 body. A '/' at literal
 * byte 0 is only safe when it's the sp-owned /skill:name (pi) or /<name>
 * (claude) prefix. Otherwise the runtime's slash-command parser would try to
 * interpret an operator-provided prompt or a issue title starting with '/' as
 * a command. xtrm-8zsi1.
 */
export function checkPositionZeroSlash(
    body: string,
    runtime: 'pi' | 'claude',
    trustedPrefix: string,
): { ok: true } | { ok: false; error: string } {
    const expectedPrefix = runtime === 'pi' ? '/skill:' : '/<name>';
    if (trustedPrefix) {
        const hasValidPrefix = runtime === 'pi'
            ? trustedPrefix.startsWith('/skill:')
            : /^\/(?:[a-zA-Z0-9][a-zA-Z0-9._-]*)(?:\n\/[a-zA-Z0-9][a-zA-Z0-9._-]*)*\n\n$/.test(trustedPrefix);
        if (!hasValidPrefix) {
            return { ok: false, error: `trusted skill prefix does not match the ${runtime} '${expectedPrefix}' surface.` };
        }
        return body.startsWith(trustedPrefix)
            ? { ok: true }
            : { ok: false, error: 'turn-1 body does not start with the exact trusted sp skill prefix.' };
    }
    if (body.length === 0 || body[0] !== '/') return { ok: true };
    return {
        ok: false,
        error: `turn-1 body starts with '/' but sp declared no '${expectedPrefix}' prefix: the runtime would parse untrusted text as a slash-command.\n`
            + `Rename the issue title or adjust --prompt so the first character is not '/'.`,
    };
}

/**
 * Derive the skill name from an absolute path produced by
 * `resolveRequestedSkills`. That resolver returns either the directory
 * `.../skill-name` or the SKILL.md file `.../skill-name/SKILL.md` depending
 * on which form matched, so normalize both. Used to render `/<name>`
 * force-load lines for claude explicit --skill delivery (xtrm-8zsi1
 * follow-up: --plugin-dir scaffold is gone, this is the replacement).
 */
export function claudeExplicitSkillLines(paths: string[], mainRepoRoot: string = process.cwd()): string {
    return paths
        .map((p) => {
            // Canonical runtime identity for pack-shaped paths (frontmatter
            // name), basename for everything else (SEC-NEW-02: never link the
            // directory name of a renamed pack skill).
            const name = resolveProjectPackEntry(mainRepoRoot, p)?.runtimeName
                ?? (path.basename(p) === 'SKILL.md' ? path.basename(path.dirname(p)) : path.basename(p));
            return `/${name}`;
        })
        .join('\n');
}

/**
 * Explicit-prefix rendering with structured claude entries: pack paths bind
 * their entry '/<name>' (requested name for name-resolved slots), while
 * non-pack paths keep basename identity — so a prefix line can never reintro-
 * duce basename identity for a renamed pack skill.
 */
export function claudeExplicitLinesFor(
    mainRepoRoot: string,
    paths: string[],
    entries: ClaudePackSkillEntry[],
): string {
    const byPath = new Map(entries.map((entry) => [entry.canonicalPath, entry.name]));
    return paths
        .map((p) => {
            let key: string;
            try { key = realpathSync(p); } catch { key = p; }
            const name = byPath.get(key)
                ?? (path.basename(p) === 'SKILL.md' ? path.basename(path.dirname(p)) : path.basename(p));
            return `/${name}`;
        })
        .join('\n');
}

export function renderDeclaredSkillPrefix(
    paths: string[],
    runtime: 'pi' | 'claude',
    mainRepoRoot: string = process.cwd(),
    entries?: ClaudePackSkillEntry[],
): string {
    const byPath = new Map((entries ?? []).map((entry) => [entry.canonicalPath, entry.name]));
    const names = [...new Set(paths.map((p) => {
        // Pack paths bind the structured entry name (requested alias for
        // name-resolved slots) so the fallback prefix always agrees with the
        // worktree link; without entries, fall back to canonical runtimeName.
        const bound = byPath.get(realpathSyncSafe(p));
        if (bound) return bound;
        const packName = resolveProjectPackEntry(mainRepoRoot, p)?.runtimeName;
        if (packName) return packName;
        return path.basename(p) === 'SKILL.md'
            ? path.basename(path.dirname(p))
            : path.basename(p);
    }))];
    for (const name of names) {
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)) {
            throw new Error(`invalid declared skill name '${name}'`);
        }
    }
    if (names.length === 0) return '';
    const commands = names.map((name) => runtime === 'pi' ? `/skill:${name}` : `/${name}`);
    return `${commands.join(runtime === 'pi' ? ' ' : '\n')}\n\n`;
}

function realpathSyncSafe(p: string): string {
    try { return realpathSync(p); } catch { return p; }
}

export function checkByteCeiling(parts: {
    systemPrompt: string;
    body: string;
    source: 'prompt' | 'issue';
}): { ok: true } | { ok: false; error: string } {
    if (parts.systemPrompt.includes('\0') || parts.body.includes('\0')) {
        return { ok: false, error: 'turn-1 payload contains a NUL byte and cannot be passed to the runtime.' };
    }

    const systemBytes = Buffer.byteLength(parts.systemPrompt, 'utf8');
    const bodyBytes = Buffer.byteLength(parts.body, 'utf8');
    const total = systemBytes + bodyBytes;
    if (parts.source === 'prompt' && total > LITERAL_TURN1_BYTE_CEILING) {
        return {
            ok: false,
            error: `literal turn-1 payload is ${total} bytes (systemPrompt + body); ceiling is ${LITERAL_TURN1_BYTE_CEILING}.\n`
                + 'Move large task context into a --issue or trim the literal prompt.',
        };
    }
    if (systemBytes > RUNTIME_ARG_BYTE_CEILING || bodyBytes > RUNTIME_ARG_BYTE_CEILING) {
        return {
            ok: false,
            error: `turn-1 runtime argument ceiling is ${RUNTIME_ARG_BYTE_CEILING} bytes; `
                + `systemPrompt=${systemBytes}, body=${bodyBytes}.`,
        };
    }
    return { ok: true };
}

export interface TmuxLaunchPlan {
    sessionName: string;
    /** Runtime binary — 'pi' or 'claude'. */
    runtimeCmd: 'pi' | 'claude';
    /** Argv passed to the runtime binary (excluding the binary itself). */
    runtimeArgs: string[];
    /** Shell-quoted command line for `tmux new-session ...` (includes the binary). */
    runtimeCmdString: string;
    paneOptions: Array<{ key: string; value: string }>;
}

// Pure — no I/O. Exported for unit testing.
export function chooseAttachCommand(sessionName: string, insideTmux: boolean): string[] {
    return insideTmux
        ? ['switch-client', '-t', sessionName]
        : ['attach-session', '-t', sessionName];
}

export interface FollowPlacedPaneOptions {
    /** The resolved preference: launch config `follow`, or `--no-follow` when given. */
    follow: boolean;
    attach: boolean;
    json: boolean;
    insideTmux: boolean;
    stdoutIsTty: boolean;
    /**
     * True when a launched seat is the caller (placement v2). A dispatch never moves the
     * operator's client: the client belongs to whoever is watching the dispatcher, and a child
     * that switched it would move the operator away from the thread they started.
     */
    dispatched?: boolean;
}

/**
 * Whether a launch may move the operator's client to the pane it placed (CORE-2843).
 * Only an interactive caller is followed: `--no-attach` belongs to a dispatcher, `--json`
 * to the app host, and a non-TTY stdout to a script. Outside tmux there is no client to
 * switch, only a new client to attach — that path keeps its existing behaviour.
 */
export function shouldFollowPlacedPane(options: FollowPlacedPaneOptions): boolean {
    if (options.dispatched) return false;
    return options.follow && options.attach && !options.json && options.insideTmux && options.stdoutIsTty;
}

/** Options shared verbatim by the role and bare plan builders. */
interface CommonTmuxPlanArgs {
    /** Which runtime binary this plan targets. */
    runtime: 'pi' | 'claude';
    /** Session display name passed to the runtime via --name (worktree slug). */
    sessionDisplayName: string;
    issue?: string;
    parentSessionId: string;
    /** Absolute path of the worktree this session owns. Required, not optional:
     * "every interactive xt runtime owns a distinct worktree and branch" is an
     * invariant (audit P1-02), and a plan that could omit it would let one of
     * the two launch paths silently stop publishing lineage. */
    worktreePath: string;
    /** Branch checked out in `worktreePath` — the integration branch for any
     * specialist chain this session dispatches (audit P1-03). */
    branchName: string;
    /** Turn-1 positional body — runtime-specific trusted skill prefix + user
     * body already concatenated. Empty string means no positional (skills-only prime). */
    turn1Body: string;
    /** CLI --model override; in role mode it wins over role.model. */
    modelOverride?: string;
    /** CLI --thinking override; in role mode it wins over role.thinkingLevel.
     * Silently dropped for claude (no --thinking flag) — caller warns at CLI
     * level if the user explicitly passed --thinking to xt claude. */
    thinkingOverride?: string;
    /** Explicit --skill requests, already resolved to absolute paths.
     * Emitted verbatim to pi's native --skill flag. Claude has no --skill
     * equivalent; preflight verifies the exact path is discoverable, then the
     * launcher prepends a `/<name>` force-load line to turn 1. */
    explicitSkillPaths?: string[];
    /** Argv after `--` on the xt command line, already guard-checked. */
    passthrough?: string[];
    /** Emit `--channels <SPECIALISTS_CHANNEL_ENTRY>` (claude only). Decided by
     * the launcher, not here: the answer depends on the real filesystem
     * (specialistsPluginInstalled reads $HOME) and a plan builder that reads
     * $HOME is a plan builder whose argv depends on the machine it runs on.
     * Undefined means no flag. XTRM-249. */
    channels?: boolean;
}

/** Emit `--skill <path>` per unique skill, deduped by realpath. pi-only. */
function pushSkillArgs(runtimeArgs: string[], skillPaths: string[]): void {
    const seen = new Set<string>();
    for (const skill of skillPaths) {
        const identity = existsSync(skill) ? realpathSync(skill) : skill;
        if (seen.has(identity)) continue;
        seen.add(identity);
        runtimeArgs.push('--skill', skill);
    }
}

/**
 * Channel entry id for the specialists Claude plugin (plugin name, then
 * marketplace). XTRM-249. The plugin declares Claude Code's experimental
 * `claude/channel` capability; with this entry passed to `claude --channels`,
 * a settling specialist pushes `notifications/claude/channel` straight into
 * the session instead of leaving it on the asyncRewake polling path.
 */
export const SPECIALISTS_CHANNEL_ENTRY = 'plugin:specialists@xtrm';

/**
 * MCP client settings a Claude launch needs so the Substrate MCP server connects.
 * Substrate accepts only the modern MCP protocol; Claude Code opens at
 * 2025-11-25 unless these are set BEFORE the process starts, and then Substrate
 * refuses with -32022 and its tools are silently absent. A plugin hook runs after
 * the MCP client has connected, so only the launcher can set them. CORE-2290.
 *
 * Remove once Claude Code negotiates the modern protocol by default (specialists
 * docs/claude-native-integration-spec-2026-09-09.md §R: verification controls for
 * the current release, not permanent config).
 */
const CLAUDE_MCP_ENV_DEFAULTS: Readonly<Record<string, string>> = {
    MCP_SDK_GENERATION: 'v2',
    MCP_PROTOCOL_NEGOTIATION: 'auto',
};

/**
 * Env to add to a runtime launch. Empty for non-claude runtimes. A value the
 * operator already exported wins over the default, and it is returned explicitly
 * so tmux `new-session -e` (which does not inherit this process's env) carries it.
 */
export function claudeMcpEnv(
    runtime: string,
    env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
    if (runtime !== 'claude') return {};
    const out: Record<string, string> = {};
    for (const [key, fallback] of Object.entries(CLAUDE_MCP_ENV_DEFAULTS)) {
        out[key] = env[key]?.trim() || fallback;
    }
    return out;
}

/**
 * True when the specialists plugin is installed for this user.
 *
 * Fail-soft by construction: a missing file, unreadable file, malformed JSON,
 * or absent entry all return false and the launcher simply omits --channels.
 * Claude Code gates channels on several client-side conditions (managed
 * `channelsEnabled` / `allowedChannelPlugins` among them) and every one of them
 * fails silently, so an unusable entry must never be fatal here — the flag is
 * an accelerator for the wake path, not a launch requirement.
 *
 * Operators additionally need managed settings — see docs/xt-claude-channels.md.
 */
export function specialistsPluginInstalled(
    homeDir: string = os.homedir(),
): boolean {
    try {
        const manifest = path.join(homeDir, '.claude', 'plugins', 'installed_plugins.json');
        const parsed: unknown = JSON.parse(readFileSync(manifest, 'utf8'));
        if (typeof parsed !== 'object' || parsed === null) return false;
        const plugins = (parsed as { plugins?: unknown }).plugins;
        if (typeof plugins !== 'object' || plugins === null) return false;
        const entry = (plugins as Record<string, unknown>)['specialists@xtrm'];
        return Array.isArray(entry) && entry.length > 0;
    } catch {
        return false;
    }
}

/**
 * Shared tail of both plan builders. Everything from `--model` onward is
 * identical between a role launch and a bare one — only the head (system
 * prompt, skill pool policy, session name, @agent_task) differs, which is
 * exactly what the two builders own. xtrm-3xgs5.
 */
function finalizeTmuxPlan(args: {
    runtime: 'pi' | 'claude';
    sessionName: string;
    /** Head args, mutated in place with the shared tail. */
    runtimeArgs: string[];
    sessionDisplayName: string;
    agentTask: string;
    issue?: string;
    /** Role name in role mode; absent in bare mode (a bare session has no role). */
    role?: string;
    parentSessionId: string;
    worktreePath: string;
    branchName: string;
    turn1Body: string;
    model?: string;
    thinking?: string;
    passthrough?: string[];
    channels?: boolean;
}): TmuxLaunchPlan {
    const {
        runtime, sessionName, runtimeArgs, sessionDisplayName, agentTask, issue, role,
        parentSessionId, worktreePath, branchName, turn1Body, model, thinking, passthrough,
        channels,
    } = args;

    // Launcher-owned session display name. Pushed first so nothing later in the
    // shared tail (or the runtime's own argv handling) can shadow it; the
    // passthrough guard already rejects user-supplied --name as xt-owned.
    // xtrm-rhmm1.
    runtimeArgs.unshift('--name', sessionDisplayName);

    // Model: both runtimes accept --model <name>; pi and claude resolve their
    // own defaults when unset.
    if (model) runtimeArgs.push('--model', model);

    // Channel wake: claude-only, and only when the launcher decided the
    // specialists plugin is installed. Omitting the flag is always safe (the
    // session falls back to the asyncRewake polling hook), so every negative
    // answer — no plugin, no manifest, unreadable manifest, not claude — just
    // means "no flag". Never use --dangerously-load-development-channels: it
    // prints an interactive confirmation dialog on every launch, which would
    // block automated dispatch. XTRM-249.
    if (runtime === 'claude' && channels) {
        runtimeArgs.push('--channels', SPECIALISTS_CHANNEL_ENTRY);
    }

    // Thinking: pi-only. Claude has no --thinking flag; silently drop when
    // the target is claude (caller warns at CLI-level if user was explicit).
    if (runtime === 'pi' && thinking) runtimeArgs.push('--thinking', thinking);

    // Passthrough: append verbatim (caller must have run guardRolePassthrough
    // first to reject xt-owned flags and drop batch-mode incompatibles).
    if (passthrough && passthrough.length > 0) {
        runtimeArgs.push(...passthrough);
    }

    // Turn-1 body: trusted skill prefix + operator/issue body, already
    // concatenated by the caller. Claude needs `--` to protect the positional
    // from variadic options (--model etc. can consume it otherwise); pi's
    // positional prompt convention is delimiter-free. Empty body means "no
    // positional" (skills-only prime — pane idles at first turn).
    if (turn1Body.length > 0) {
        if (runtime === 'claude') runtimeArgs.push('--');
        runtimeArgs.push(turn1Body);
    }

    const runtimeCmdString = [runtime, ...runtimeArgs].map(shellQuote).join(' ');

    // Pane metadata written on the target pane at launch time. Picker + safe-
    // send-pointer + handoff read these. @agent_state=idle so the picker sees
    // the pane immediately (the runtime's own agent-state hook won't fire
    // until the first turn). @agent_prompt_file dropped in xtrm-8zsi1 — the
    // launcher no longer materializes a prompt file (turn-1 is inline), and
    // downstream skills read the option absence-safely (|| true).
    //
    // @agent_worktree / @agent_branch make the P1-02 invariant *observable*
    // rather than merely true: the isolation was always enforced by
    // construction in launchWorktreeSession, but nothing downstream could see
    // which worktree or branch a pane owned. @agent_branch is also how a
    // coordinator tells its specialist chains which integration branch to
    // derive from (audit P1-03) — Core publishes it, Specialists consumes it.
    // @agent_role is the role identity that @agent_task only encoded as a
    // `role:` prefix; a plain key is what a nested-coordinator check can read.
    const paneOptions: Array<{ key: string; value: string }> = [
        { key: '@agent_parent_session', value: parentSessionId },
        { key: '@agent_task', value: agentTask },
        { key: '@agent_state', value: 'idle' },
        { key: '@agent_worktree', value: worktreePath },
        { key: '@agent_branch', value: branchName },
    ];
    if (issue) paneOptions.push({ key: '@agent_issue', value: issue });
    if (role) paneOptions.push({ key: '@agent_role', value: role });

    return { sessionName, runtimeCmd: runtime, runtimeArgs, runtimeCmdString, paneOptions };
}

export function buildRoleTmuxPlan(args: CommonTmuxPlanArgs & {
    role: ResolvedRole;
}): TmuxLaunchPlan {
    const {
        runtime, sessionDisplayName, role, issue, parentSessionId, worktreePath, branchName,
        turn1Body, modelOverride, thinkingOverride, explicitSkillPaths = [], passthrough, channels,
    } = args;

    // Include runtime in the session name so xt pi --role X --issue Y and
    // xt claude --role X --issue Y produce distinguishable sessions
    // (role-pi-X-Y vs role-claude-X-Y) instead of colliding on role-X-Y and
    // relying on xtmux-1lb.6's auto-suffix. Operator's mental model is one
    // pi + one claude flavor of the same specialist, not "the second one
    // gets a random hex". See xtmux-3h8.
    const roleSlug = slugifyForSession(role.name);
    const sessionName = issue
        ? `role-${runtime}-${roleSlug}-${slugifyForSession(issue)}`
        : `role-${runtime}-${roleSlug}`;

    // Inline system prompt on both runtimes (xtrm-8zsi1). The xtrm-osipt
    // stopgap's --file variants were needed only when injectSkillContents
    // (xtrm-14w28) fattened the prompt to ~70KB; sp render-skill-prefix now
    // forces skill body load via /skill:name at turn-1 so the identity
    // system prompt stays small enough to inline safely under the byte
    // guard.
    const runtimeArgs: string[] = ['--append-system-prompt', role.systemPrompt];

    if (runtime === 'pi') {
        // Role pool isolation: --no-skills disables pi's global skill-pool
        // auto-discovery. Combined with explicit --skill <path> per declared
        // + operator-requested skill, only the declared set is
        // reachable. Matches sp's forthcoming unitAI-0o3pv behavior; core
        // ships this now regardless of sp release timing (self-diagnosing
        // "skill not found" is a fine loud-fail surface). xtrm-8zsi1.
        runtimeArgs.push('--no-skills');
        pushSkillArgs(runtimeArgs, [...role.skillPaths, ...explicitSkillPaths]);
        // Extensions: trust pi's own discovery (~/.pi/agent/settings.json plus
        // any per-repo settings). Previously (PR #365) the launcher emitted
        // `--no-extensions -e <name>...` from a curated allow-list, but `pi -e`
        // takes a **filesystem path**, not a registry name — the launcher was
        // silently crashing pi on startup. Drop the policy; trust discovery.
        // See xtmux-3rs.
    } else {
        // Claude: no --no-skills equivalent exists (--bare is nuclear and
        // disables hooks/CLAUDE.md/OAuth). Accept partial isolation — global
        // ~/.claude/skills auto-discovery remains. Declared skills force-load
        // via sp-owned /<name> lines in the turn-1 body prefix; operator
        // --skill additions (explicitSkillPaths) are prepended as
        // /<name> in launchWorktreeSession composition before turn1Body
        // reaches this function. No --plugin-dir scaffold anymore.
        runtimeArgs.push('--dangerously-skip-permissions');
    }

    // CLI override wins over the specialist default. A role default is authored
    // for the pi surface, so when claude cannot resolve it in its own catalogue
    // drop it and let claude inherit its configured model instead of spawning a
    // session that dies at turn 1. A claude-bridge/<id> role default is pi's
    // route to Claude Code, so the bare id is what claude resolves and the
    // runtime gate applies to that bare id — mapping must not smuggle a model
    // past it (CORE-2608, CORE-2609). The pi runtime keeps the prefixed id
    // untouched.
    let model = modelOverride ?? role.model;
    if (runtime === 'claude' && !modelOverride && role.model) {
        const resolvedModel = claudeBridgeModelId(role.model) ?? role.model;
        if (isClaudeRunnableModel(resolvedModel)) {
            model = resolvedModel;
        } else {
            process.stderr.write(kleur.yellow(
                `  ⚠ role '${role.name}': ignoring model '${role.model}'; claude inherits its own default.`
                + ` Declare execution.surface_models.claude on the specialist (or pass --model <claude-id>) to pin one.\n`,
            ));
            model = undefined;
        }
    }

    return finalizeTmuxPlan({
        runtime,
        sessionDisplayName,
        sessionName,
        runtimeArgs,
        agentTask: taskForRole(role.name),
        issue,
        role: role.name,
        parentSessionId,
        worktreePath,
        branchName,
        turn1Body,
        model,
        thinking: thinkingOverride ?? role.thinkingLevel,
        passthrough,
        channels,
    });
}

/**
 * Plan for a launch with no specialist behind it: `xt claude <name>
 * --prompt ...`. No system prompt, no skill-pool isolation policy, and no
 * issue in the session name — a bare session is identified by its worktree
 * slug alone (`<runtime>-<slug>`), with any --issue carried as pane/env
 * metadata only. xtrm-3xgs5 (was a nullable `role?` through the role
 * builder, PR #433).
 */
export function buildBareTmuxPlan(args: CommonTmuxPlanArgs & {
    /** Worktree/session slug — the sole identity of a bare session. */
    sessionSlug: string;
}): TmuxLaunchPlan {
    const {
        runtime, sessionDisplayName, sessionSlug, issue, parentSessionId, worktreePath,
        branchName, turn1Body, modelOverride, thinkingOverride, explicitSkillPaths = [], passthrough,
        channels,
    } = args;

    const runtimeArgs: string[] = [];
    if (runtime === 'pi') {
        // No --no-skills: a bare session has no declared skill set to isolate
        // to, so pi's global pool discovery stays on and explicit --skill
        // requests are additive.
        pushSkillArgs(runtimeArgs, explicitSkillPaths);
    } else {
        runtimeArgs.push('--dangerously-skip-permissions');
    }

    return finalizeTmuxPlan({
        runtime,
        sessionDisplayName,
        sessionName: `${runtime}-${slugifyForSession(sessionSlug)}`,
        runtimeArgs,
        agentTask: `session:${sessionSlug}`,
        issue,
        parentSessionId,
        worktreePath,
        branchName,
        turn1Body,
        model: modelOverride,
        thinking: thinkingOverride,
        passthrough,
        channels,
    });
}

/**
 * Identity keys a launch owns. A launch that does not write one must still clear it:
 * setting an option never removes a value a previous occupant left in a reused pane
 * (CORE-2801). `@agent_bead` is the legacy name, cleared and never written.
 */
export const LAUNCH_IDENTITY_KEYS = [
    '@agent_issue', '@agent_bead', '@agent_role', '@agent_holder', '@agent_dispatcher', '@agent_parent_pane', '@agent_parent_window',
] as const;

/**
 * Write a launch's pane options onto `paneId`, first unsetting every identity key the launch does not write.
 *
 * CORE-2816: `@agent_worktree` is never written when it equals the repo's main
 * checkout. A launch that resolves the worktree from anything but the created
 * directory used to label the pane with the caller's cwd, and every reader then
 * treated the main checkout as a releasable worktree. Skipping the write fails
 * closed: the pane keeps its previous value (absent on a fresh pane), and
 * `worktree release` refuses instead of removing something else.
 */
export function applyPaneOptions(
    paneId: string,
    options: ReadonlyArray<{ key: string; value: string }>,
    run: (command: string, args: string[]) => unknown = (command, args) => spawnSync(command, args, { stdio: 'pipe' }),
    guard: { mainRoot?: string } = {},
): void {
    const written = new Set(options.map(option => option.key));
    for (const key of LAUNCH_IDENTITY_KEYS) {
        if (!written.has(key)) run('tmux', ['set-option', '-p', '-u', '-t', paneId, key]);
    }
    for (const { key, value } of options) {
        if (key === '@agent_worktree' && guard.mainRoot && samePath(value, guard.mainRoot)) {
            process.stderr.write(`  ! refusing to label ${paneId} with the main checkout (${value}); pane option left unchanged\n`);
            continue;
        }
        run('tmux', ['set-option', '-p', '-t', paneId, key, value]);
    }
}

function samePath(left: string, right: string): boolean {
    try {
        return path.resolve(left) === path.resolve(right);
    } catch {
        return false;
    }
}

/**
 * The ownership and relationship options written at launch (CORE-2801): the holder
 * that owns the pane (claim sync compares against it), the dispatcher's Substrate
 * participant, and the dispatcher's pane. A value that is unknown stays absent.
 */
export function relationshipPaneOptions(input: {
    holder: string;
    dispatcherEnv: Record<string, string>;
    /**
     * The window a `same-window` placement joined (placement v2). Recorded so a reader groups a
     * thread by window, and so a later launch can find the thread after the dispatcher pane is gone.
     */
    parentWindow?: string;
}): Array<{ key: string; value: string }> {
    const out: Array<{ key: string; value: string }> = [];
    if (input.holder) out.push({ key: '@agent_holder', value: input.holder });
    // Only the Substrate participant: the display name is not an identity, so an absent participant leaves the option absent.
    const dispatcher = input.dispatcherEnv[XTRM_DISPATCHER_PARTICIPANT_VAR];
    if (dispatcher) out.push({ key: '@agent_dispatcher', value: dispatcher });
    const parentPane = input.dispatcherEnv[XTRM_PARENT_PANE_ID_VAR];
    if (parentPane) out.push({ key: '@agent_parent_pane', value: parentPane });
    if (input.parentWindow) out.push({ key: '@agent_parent_window', value: input.parentWindow });
    return out;
}

/**
 * Environment variables exported to the pi/claude child process so scripts/
 * agent-state.sh (and the picker's own reads) can find the metadata without
 * an extra tmux query. Redundant with paneOptions on purpose — the launcher
 * writes options once at spawn (state=idle etc.), and env vars survive re-
 * execs the way pane options do not. xtmux-1lb.5.1.
 *
 * Derived from the plan's pane options rather than rebuilt from the same
 * inputs: the two carry identical lineage, and the previous hand-rolled pair
 * (one builder for role, an inline object literal for bare) is exactly the
 * shape that drifts when a field is added — as adding @agent_worktree /
 * @agent_branch / @agent_role would have. `@agent_state` is launcher-local
 * bookkeeping owned by the runtime's own hook after turn 1, so it is the one
 * option that does not become an env var.
 *
 * XTMUX_AGENT_PROMPT_FILE dropped in xtrm-8zsi1 — turn 1 has no file path,
 * and downstream consumers read the variable absence-safely.
 */
export function buildAgentEnv(
    paneOptions: ReadonlyArray<{ key: string; value: string }>,
): Record<string, string> {
    const env: Record<string, string> = {};
    for (const { key, value } of paneOptions) {
        if (key === '@agent_state') continue;
        env[`XTMUX_AGENT_${key.slice('@agent_'.length).toUpperCase()}`] = value;
    }
    return env;
}

/**
 * First-turn hold signal for Pi workers (CORE-2454 / I7). The Pi SDK 1.3.0
 * exposes no initial-prompt signal, so the xtrm-agent-host hold only wakes
 * before the first turn when argv carries -p/--print or this env is present.
 * `xt pi` launches an interactive worker with an initial prompt but never
 * passes -p/--print, so the launcher exports XTRM_INITIAL_PROMPT=1 to the
 * Pi process exactly when it supplies one (--prompt, or --issue with --role).
 * Pi launches without one get XTRM_INITIAL_PROMPT=0, which the reader treats
 * as an explicit "no initial prompt".
 */
export const INITIAL_PROMPT_ENV = 'XTRM_INITIAL_PROMPT';

export function hasInitialPromptForLaunch(opts: {
    prompt?: string;
    role?: string;
    issue?: string;
}): boolean {
    return Boolean(opts.prompt) || Boolean(opts.role && opts.issue);
}

export function piInitialPromptEnv(
    runtime: 'pi' | 'claude',
    hasInitialPrompt: boolean,
): Record<string, string> {
    // Always explicit for Pi: '0' overrides a value inherited from a prompted
    // parent or held in a tmux server's global env (tmux -e cannot unset).
    return runtime === 'pi' ? { [INITIAL_PROMPT_ENV]: hasInitialPrompt ? '1' : '0' } : {};
}

/**
 * Caller environment a detached launch forwards into the new tmux session, which
 * otherwise inherits only the tmux server's environment.
 *
 * - XTRM_SUBSTRATE_DIR: without it specialist_dispatch inside the session is
 *   refused with work_item_store_unavailable (XTRM-249).
 * - XTRM_AGENT_LAUNCH: `gui` when the agent host launched the session; the
 *   xtrm-agent-host extension reports it as the session's launch (XTRM-566).
 * - XTRM_AGENT_HOST_SOCKET: the agent host socket the extension reports to.
 * - PI_CODING_AGENT_DIR: the Pi agent directory (settings, auth, extensions).
 *
 * Absent or empty stays absent — each reader has its own fallback.
 */
export const LAUNCH_FORWARDED_ENV = [
    'XTRM_SUBSTRATE_DIR',
    'XTRM_AGENT_LAUNCH',
    'XTRM_AGENT_HOST_SOCKET',
    'PI_CODING_AGENT_DIR',
] as const;

export function forwardedLaunchEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
    const out: Record<string, string> = {};
    for (const key of LAUNCH_FORWARDED_ENV) {
        const value = env[key];
        if (value) out[key] = value;
    }
    return out;
}

function resolveTmuxSessionIdentity(session: string, socketArgs: string[] = []): ReturnType<typeof resolveCurrentTmuxSessionIdentity> | null {
    // '|' and not a TAB: tmux rewrites a control character inside a format argument to '_'.
    // Both fields are quoted because a session name may contain the separator, and the
    // name is half of the identity this returns.
    const identityFormat = [tmuxField('session_id'), tmuxField('session_name')].join(TMUX_FIELD_SEP);
    const r = spawnSync('tmux', [...socketArgs, 'display-message', '-p', '-t', session, identityFormat], {
        encoding: 'utf8', stdio: 'pipe',
    });
    if (r.status !== 0) return null;
    const { fields, ok } = splitTmuxFields((r.stdout ?? '').trim());
    if (!ok || fields.length !== 2) return null;
    const [sessionId, sessionName] = fields;
    return sessionId && sessionName ? { sessionId, sessionName } : null;
}

/**
 * The version line a runtime reports, sanitised for the outcome (CORE-2826: the targeted
 * placement path reports the same `runtime` block as the detached one). Null when the
 * runtime cannot answer — the outcome never invents a version.
 */
function readRuntimeVersion(runtimeExecutable: string, cwd: string): string | null {
    const result = spawnSync(runtimeExecutable, ['--version'], {
        cwd,
        stdio: 'pipe',
        encoding: 'utf8',
        timeout: 5_000,
    });
    const line = result.status === 0
        ? (result.stdout ?? '').trim().split(/\r?\n/, 1)[0]?.slice(0, 128) ?? ''
        : '';
    return sanitizeRuntimeVersion(line);
}

/**
 * The pane id a targeted create verb printed (CORE-2826). `new-window`/`split-window` with
 * `-P -F '#{pane_id}'` print it before their `after-*` hooks run, so it survives a hook
 * failure; anything else on stdout is not a pane id and is not trusted.
 */
/**
 * CORE-2827 review: `assertOutcomeString` rejects control characters, and tmux stderr arrives
 * with newlines in it. A rejection summary is one line, so every control character becomes a
 * space (and runs of spaces collapse) before the length cap.
 */
function createdPaneId(stdout: string | undefined): string {
    const lines = String(stdout ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const last = lines.at(-1) ?? '';
    return /^%\d+$/.test(last) ? last : '';
}

/**
 * The window a placed pane belongs to (CORE-2826 review). A window placement creates a
 * window, so its outcome side effect names the window id; the pane id stays in the
 * `identity` block. Null when tmux cannot answer, so the caller can fall back.
 */
function resolvePaneWindowId(paneId: string, socketArgs: string[]): string | null {
    if (!/^%\d+$/.test(paneId)) return null;
    const r = spawnSync('tmux', [...socketArgs, 'display-message', '-p', '-t', paneId, '#{window_id}'], {
        encoding: 'utf8', stdio: 'pipe',
    });
    const windowId = (r.stdout ?? '').trim();
    return r.status === 0 && /^@\d+$/.test(windowId) ? windowId : null;
}

function currentTmuxSessionId(): string {
    if (!process.env.TMUX) return '';
    const r = spawnSync('tmux', ['display-message', '-p', '-F', '#{session_id}'], {
        encoding: 'utf8',
        stdio: 'pipe',
    });
    return r.status === 0 ? (r.stdout ?? '').trim() : '';
}

// CORE-2637 (CodeQL #52): the slug names a session and ends up in paths, tmux
// window names and environment values that later code treats as identity, so it
// must not come from Math.random(). Draw from node:crypto instead, keeping the
// [a-z0-9] alphabet and the exact length. Bytes at or above the largest
// multiple of the alphabet size are rejected, so every character is uniform.
//
// The old body also violated its own length contract: Math.random().toString(36)
// carries about ten base-36 digits, so a request for more than that (97.6% of
// draws at len 12) returned a short slug. Callers pass 4, which is why it never
// surfaced, but the contract is now true for every length.
const SLUG_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const SLUG_ALPHABET_SIZE = SLUG_ALPHABET.length;
const SLUG_UNBIASED_LIMIT = 256 - (256 % SLUG_ALPHABET_SIZE);

// Exported for its unit test: the alphabet and length are the contract that
// callers (session names, worktree paths) depend on, so they are pinned there.
export function randomSlug(len: number = 4): string {
    const chars: string[] = [];
    while (chars.length < len) {
        for (const byte of randomBytes(len * 2)) {
            if (byte >= SLUG_UNBIASED_LIMIT) continue;
            chars.push(SLUG_ALPHABET[byte % SLUG_ALPHABET_SIZE]);
            if (chars.length === len) break;
        }
    }
    return chars.join('');
}

function gitRepoRoot(cwd: string): string | null {
    const r = spawnSync('git', ['rev-parse', '--show-toplevel'], {
        cwd, stdio: 'pipe', encoding: 'utf8',
    });
    return r.status === 0 ? (r.stdout ?? '').trim() : null;
}

function gitMainRepoRoot(cwd: string): string | null {
    const common = spawnSync('git', ['rev-parse', '--git-common-dir'], {
        cwd,
        stdio: 'pipe',
        encoding: 'utf8',
    });

    if (common.status !== 0) return null;

    const raw = (common.stdout ?? '').trim();
    if (!raw) return null;
    const commonDir = path.isAbsolute(raw) ? raw : path.resolve(cwd, raw);
    return commonDir.endsWith('/.git') || commonDir.endsWith('\\.git')
        ? path.dirname(commonDir)
        : commonDir;
}

/**
 * The refusal a launch gives when it cannot resolve the model, with the worktree cleaned up first.
 *
 * XTRM-970 put this refusal on a path that runs AFTER the worktree exists, while its comment claimed
 * otherwise (CORE-2760). A misconfigured `xt claude` printed `✓ Worktree ready`, refused, and left a
 * worktree directory and an `xt/<name>` branch behind; the next launch of that window then collided
 * with the branch. Refusing earlier is not the fix: the model is read from the directory the seat
 * runs in (CORE-2761), which only exists once the worktree does. So the refusal takes back what this
 * invocation created — `git worktree remove --force` (never `rm -rf`), and `git branch -D` only when
 * the branch did not exist before (SEC-FINAL-01). A pre-existing branch survives, as it does on any
 * other provisioning failure.
 */
export function refuseModelAfterRollback(
    worktree: { mainRepoRoot: string; worktreePath: string; branchName: string; branchCreatedByLauncher: boolean },
    refusal?: { structured: boolean; runtime: 'pi' | 'claude'; placement: LaunchPlacement },
): (message: string) => never {
    return (message) => {
        rollbackLauncherWorktree(worktree.mainRepoRoot, worktree.worktreePath, worktree.branchName, worktree.branchCreatedByLauncher);
        if (refusal) {
            emitLaunchRefusal({
                structured: refusal.structured,
                runtime: refusal.runtime,
                reasonCode: 'model_unresolved',
                summary: message,
                placement: refusal.placement,
            });
        }
        process.stderr.write(message);
        process.exit(1);
    };
}

/**
 * A launch that must stop after provisioning (CORE-2827 review). Throwing one unwinds to the
 * single rollback site at the end of launchTmuxSession; `process.exit` would skip it.
 */
class ProvisioningRefusal extends Error {}

/**
 * CORE-2851: validateLayout reports a bad --layout by throwing a bare Error, which escaped a
 * --json launch as an uncaught exception. Return the human message so each caller can refuse
 * through its own outcome helper (pi/claude rejections, codex `fail`) instead of throwing.
 */
export function invalidLayoutMessage(layout: string | undefined): string | null {
    try {
        validateLayout(layout);
        return null;
    } catch (error) {
        return error instanceof Error ? error.message : String(error);
    }
}

/** The placement a refusal or failure outcome reports for a resolved placement kind. */
export function outcomePlacement(kind: PlacementKind): LaunchPlacement {
    if (kind === 'pane' || kind === 'same-window') return 'pane';
    if (kind === 'window' || kind === 'named-window' || kind === 'workers') return 'window';
    return 'session';
}

/**
 * Transactional rollback of a launcher-created worktree and — only when THIS
 * invocation created the branch (SEC-FINAL-01) — its branch. `git worktree
 * remove --force` removes the working tree but leaves the `xt/<slug>` branch;
 * a pre-existing reused branch/ref/commit must survive provisioning failure,
 * so `git branch -D` runs only for launcher-created branches. When the
 * worktree removal itself fails, report that the branch may remain. Exported
 * for unit testing.
 *
 * CORE-2820: the ledger can be stale, and the path it names may since have been
 * reused by another session. The tree is therefore checked for live holders —
 * this process chain exempt — immediately before the forced removal; a live
 * tree is left alone and its holders are named. The outcome is returned so the
 * caller's rollback summary never claims a removal that was refused.
 */
export function rollbackLauncherWorktree(
    mainRepoRoot: string,
    worktreePath: string,
    branchName: string,
    deleteBranch: boolean,
): 'removed' | 'refused-live' | 'failed' {
    const liveness = worktreeInUse(worktreePath, { exemptPids: callerProcessIds() });
    if (liveness.live) {
        process.stderr.write(kleur.yellow(
            `  ⚠ provisioning failed but ${describeLiveness(liveness)}\n`
            + `    Left '${worktreePath}' and branch '${branchName}' in place\n`,
        ));
        return 'refused-live';
    }
    // Resolved before the directory goes: after removal realpath cannot answer, and
    // the ledger is keyed by the canonical path (CORE-2792 review, item 4).
    const ledgerPath = canonicalWorktreePath(worktreePath);
    const removal = spawnSync('git', ['worktree', 'remove', '--force', worktreePath], {
        cwd: mainRepoRoot,
        stdio: 'pipe',
    });
    if (removal.status !== 0) {
        process.stderr.write(kleur.yellow(
            `  ⚠ provisioning failed and worktree removal did not succeed; branch '${branchName}' may remain. `
            + `Run 'xt worktree doctor'; manually 'git branch -D ${branchName}'\n`,
        ));
        return 'failed';
    }
    removeLaunchLedger(os.homedir(), ledgerPath);
    if (!deleteBranch) return 'removed';
    const branchRemoval = spawnSync('git', ['branch', '-D', branchName], {
        cwd: mainRepoRoot,
        stdio: 'pipe',
    });
    if (branchRemoval.status !== 0) {
        process.stderr.write(kleur.yellow(
            `  ⚠ worktree removed but branch '${branchName}' could not be deleted; run 'git branch -D ${branchName}'\n`,
        ));
    }
    return 'removed';
}

function ensureWorktreeSpecialists(worktreePath: string, mainRepoPath: string): void {
    const worktreeSpecialistsRoot = path.join(worktreePath, '.specialists');
    mkdirSync(worktreeSpecialistsRoot, { recursive: true });

    const specialistDirs = ['default', 'user'] as const;
    for (const dirName of specialistDirs) {
        const sourceDir = path.join(mainRepoPath, '.specialists', dirName);
        if (!existsSync(sourceDir)) continue;

        const targetDir = path.join(worktreeSpecialistsRoot, dirName);
        const symlinkTarget = path.relative(path.dirname(targetDir), sourceDir);

        try {
            const existing = lstatSync(targetDir);
            if (existing.isSymbolicLink() && readlinkSync(targetDir) === symlinkTarget) {
                continue;
            }
            rmSync(targetDir, { recursive: true, force: true });
        } catch {
            // target does not exist
        }

        symlinkSync(symlinkTarget, targetDir, 'dir');
    }

    // Mask the dir->symlink swap from git: skip-worktree on tracked
    // .specialists/{default,user}/* paths so checkpoint commits don't capture
    // phantom deletions or stage the symlink itself with mode 120000.
    // Same merge-hazard pattern fixed for .beads in xtrm-cbjo — without this
    // a chain-branch squash-merge would wipe the parent's .specialists/user/
    // (see infra repo PR #39 for the equivalent .beads incident). xtrm-6jd2.
    markPathSkipWorktree(worktreePath, '.specialists/default');
    markPathSkipWorktree(worktreePath, '.specialists/user');
}

/**
 * Normalize the parent repo's `core.hooksPath` to an absolute path if it is
 * currently a relative `.beads/hooks` reference. Older bd installs stored a
 * relative path which would resolve against the worktree's cwd in a worktree
 * — i.e., against the (now-missing) worktree-local `.beads/hooks/`. The fix
 * is idempotent: only rewrites the exact relative `.beads/hooks` form, never
 * touches absolute paths, project-style `.githooks` chains, or unset values.
 *
 * No-op for the vast majority of repos surveyed 2026-05-12 — but cheap
 * insurance so a fresh-install on an older bd binary cannot resurface the
 * "hooks fire from missing path" failure mode after xtrm-cbjo lands.
 */
function normalizeParentHooksPath(mainRepoRoot: string): void {
    try {
        const result = spawnSync('git', ['-C', mainRepoRoot, 'config', '--get', 'core.hooksPath'], {
            stdio: 'pipe',
            encoding: 'utf8',
        });
        if (result.status !== 0) return;
        const current = (result.stdout ?? '').trim();
        if (!current) return;
        if (path.isAbsolute(current)) return;
        // Only rewrite the canonical bd default. Leave `.githooks` chains and
        // other project conventions alone — those are intentional.
        if (current !== '.beads/hooks' && current !== './.beads/hooks') return;
        const absolute = path.join(mainRepoRoot, '.beads', 'hooks');
        spawnSync('git', ['-C', mainRepoRoot, 'config', 'core.hooksPath', absolute], { stdio: 'pipe' });
    } catch {
        // non-fatal
    }
}

/**
 * Mark all tracked files under `<worktree>/<pathspec>` as skip-worktree so
 * that index/worktree differences for those paths do not surface in
 * `git status` or checkpoint diffs.
 *
 * Used for runtime-only directories that are either rm'd (`.beads`) or
 * dir->symlink-swapped (`.specialists/{default,user}`) inside a worktree
 * but should never be committed back to the chain branch — preventing the
 * `.beads`-style squash-merge wipe hazard (real incident: projects/infra
 * PR #39 for `.beads`; same shape applies to `.specialists/user/*`).
 */
function markPathSkipWorktree(worktreePath: string, pathspec: string): void {
    try {
        const trackedResult = spawnSync('git', ['-C', worktreePath, 'ls-files', '--', pathspec], {
            cwd: worktreePath,
            stdio: 'pipe',
            encoding: 'utf8',
        });
        if (trackedResult.status !== 0) return;

        const trackedPaths = (trackedResult.stdout ?? '')
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);
        if (trackedPaths.length === 0) return;

        spawnSync('git', ['-C', worktreePath, 'update-index', '--skip-worktree', '--', ...trackedPaths], {
            cwd: worktreePath,
            stdio: 'pipe',
            encoding: 'utf8',
        });
    } catch {
        // non-fatal
    }
}

export interface SessionMeta {
    runtime: 'claude' | 'pi' | 'codex';
    launchedAt: string;
    /**
     * CORE-2728: the Substrate Issue this session was launched for (`--issue`).
     * Persisted so `xt attach` can find the launch binding — and the original
     * dispatcher — after the tmux pane (and its @agent_issue) is gone.
     */
    issue?: string;
    /**
     * CORE-2740 F2: the ExecutionBinding this launch wrote. Written right after
     * the binding exists, so `xt attach` restores THIS worker's dispatcher
     * rather than the newest binding somebody else wrote on the same Issue.
     */
    bindingId?: string;
    /**
     * CORE-2792: the launch identity the pane options and the pane environment
     * carried. A tmux pane option dies with the pane (a power loss, a reopened
     * terminal), so `xt attach` restores these values from here instead.
     * Absent on a record written before this field existed — then attach
     * restores only what the worktree itself still answers.
     */
    launch?: SessionLaunchMeta;
}

// CORE-2792: the launch record's type and validation live in core/session-launch.ts;
// re-exported here because every launcher and attach already import this module.
export { compactLaunchMeta, cleanLaunchValue, readSessionLaunch, type SessionLaunchMeta } from '../core/session-launch.js';
import type { SessionLaunchMeta } from '../core/session-launch.js';
import { canonicalWorktreePath, compactLaunchMeta, removeLaunchLedger, taskForRole, writeJsonAtomic, writeLaunchLedger } from '../core/session-launch.js';

// Write to .xtrm/ (gitignored) to prevent the file from ever being committed.
function sessionMetaPath(worktreePath: string): string {
    return path.join(worktreePath, '.xtrm', 'session-meta.json');
}

export function writeSessionMeta(worktreePath: string, runtime: 'claude' | 'pi', issue?: string | null): boolean {
    try {
        const meta: SessionMeta = { runtime, launchedAt: new Date().toISOString() };
        const issueRef = (issue ?? '').trim();
        if (issueRef) meta.issue = issueRef;
        return writeJsonAtomic(sessionMetaPath(worktreePath), meta);
    } catch {
        return false;
    }
}

export function readSessionMeta(worktreePath: string): SessionMeta | null {
    try {
        // Try new location first (.xtrm/session-meta.json), fall back to old root location.
        const newPath = sessionMetaPath(worktreePath);
        const oldPath = path.join(worktreePath, '.session-meta.json');
        const filePath = existsSync(newPath) ? newPath : oldPath;
        const raw = readFileSync(filePath, 'utf8');
        return JSON.parse(raw) as SessionMeta;
    } catch {
        return null;
    }
}

/**
 * Record the binding this launch wrote in the session record (CORE-2740 F2).
 * The binding only exists after `sb provenance dispatch`, which runs after the
 * record is first written, so this amends an existing record; it never invents
 * one (a missing record means the launch cannot be attached anyway). Returns
 * false when there is nothing to amend or the write failed; never throws.
 */
export function writeSessionBindingId(worktreePath: string, bindingId: string | null | undefined): boolean {
    const id = (bindingId ?? '').trim();
    if (!id) return false;
    const meta = readSessionMeta(worktreePath);
    if (!meta || typeof meta.runtime !== 'string') return false;
    return writeJsonAtomic(sessionMetaPath(worktreePath), { ...meta, bindingId: id });
}

/**
 * CORE-2792: persist the launch identity next to the session record, amending an
 * existing one (issue, bindingId and launchedAt survive). Creates the record when
 * the worktree has none, so an EXISTING worktree gains the record on its next
 * launch too. Fail-soft like the other record writes: a launch never fails on it.
 */
export function writeSessionLaunch(
    worktreePath: string,
    runtime: 'claude' | 'pi' | 'codex',
    launch: SessionLaunchMeta,
): boolean {
    const compact = compactLaunchMeta(launch);
    // Nothing to say: keep the record as it is rather than writing an empty block
    // over one a previous launch wrote.
    if (Object.keys(compact).length === 0) return false;
    let meta: SessionMeta | null = null;
    try {
        meta = readSessionMeta(worktreePath);
    } catch {
        meta = null;
    }
    const base: SessionMeta = meta && typeof meta.runtime === 'string'
        ? meta
        : { runtime, launchedAt: new Date().toISOString() };
    // CORE-2792 review: the worktree copy is the worker's own file, so the same
    // block also lands outside the worktree (see core/session-launch.ts). Both
    // writes are atomic, and a failure here never fails the launch.
    const recorded = writeJsonAtomic(sessionMetaPath(worktreePath), { ...base, launch: compact });
    writeLaunchLedger(os.homedir(), worktreePath, runtime, compact);
    return recorded;
}

export function unregisterPluginsForWorktree(worktreePath: string): void {
    const localSettingsPath = path.join(worktreePath, '.claude', 'settings.local.json');

    try {
        if (existsSync(localSettingsPath)) {
            unlinkSync(localSettingsPath);
        }
    } catch {
        // non-fatal
    }
}

/**
 * Effective flags a `--subordinate` launch expands to.
 *
 * `--subordinate` is one verb for the canonical subordinate-coordinator launch
 * shape (audit P0-05). Inside $TMUX an interactive role launch otherwise
 * defaults to the *current* pane — correct when the operator wants this pane to
 * become the role, unsafe when spawning a subordinate, because it overwrites the
 * orchestrator's own @agent_* metadata and replaces the orchestrator process.
 * The safe shape was three flags the operator had to remember and compose:
 * `--new-session --no-attach --parent "$(tmux display-message -p '#{session_id}')"`.
 *
 * It expands to flags the launcher already understands rather than introducing a
 * third launch mode — deliberately, so there stays exactly one code path to
 * reason about. It does NOT imply "no worktree", "shared branch", or "direct
 * main integration": every interactive launch owns a distinct worktree and
 * branch regardless (audit P1-02), and that is enforced below by construction.
 */
export type SubordinateResolution =
    | { ok: true; newSession: true; attach: false; child: boolean }
    | { ok: false; error: string };

/**
 * Shape every subordinate rejection the same way: one line naming what was
 * wrong, then the canonical long-form command as remediation. Matches the error
 * the audit suggests in P1-05, parameterized by the runtime actually launching.
 */
export function subordinateRejection(runtime: 'pi' | 'claude', because: string): string {
    const canonical = [
        `  xt ${runtime} <name> \\`,
        '    --role chain-coordinator \\',
        '    --issue <id> \\',
        '    --new-session \\',
        '    --no-attach \\',
        '    --parent <session-id>',
    ].join('\n');
    return `subordinate launch rejected:\n  ${because}\n\nUse:\n${canonical}`;
}

// Pure — no I/O. Exported for unit testing.
export function resolveSubordinateLaunch(args: {
    runtime: 'pi' | 'claude';
    role?: string;
    issue?: string;
    parent?: string;
    insideTmux: boolean;
}): SubordinateResolution {
    const { runtime, role, issue, parent, insideTmux } = args;
    const reject = (because: string): SubordinateResolution => ({
        ok: false,
        error: subordinateRejection(runtime, because),
    });

    if (!role) {
        return reject('--subordinate is a coordinator launch and requires --role');
    }
    // Audit P1-05, "a issue is supplied". A coordinator's whole contract is "own
    // exactly one epic or task-group"; without a issue it has no scope to own and
    // nothing to report against. Only enforced for --subordinate — a plain
    // `--role` launch is an operator priming a pane and may legitimately idle.
    if (!issue) {
        return reject('--subordinate scopes a coordinator to one epic and requires --issue');
    }
    // A subordinate is defined by having a parent. Inside tmux the current
    // session supplies it; outside tmux there is nothing to infer from, so an
    // explicit --parent is the only way the relationship can exist at all.
    if (!insideTmux && !parent) {
        return reject('subordinate coordinator requires a parent session');
    }

    // `child` is the existing explicit opt-in for "parent = current session".
    // An explicit --parent is the operator being deliberate and still wins, so
    // only claim the auto-parent when they did not name one.
    return { ok: true, newSession: true, attach: false, child: !parent };
}

/**
 * The two P1-05 checks that need a resolved role and the launching pane's
 * identity, rather than just argv. Split from resolveSubordinateLaunch because
 * they run later — after `sp view` has answered — but still before any worktree
 * is created, so a rejected launch leaks nothing.
 *
 * Pure — no I/O. Exported for unit testing.
 */
export function checkSubordinateRole(args: {
    runtime: 'pi' | 'claude';
    role: ResolvedRole;
    /** @agent_role of the pane running the launcher, '' when absent. */
    launchingPaneRole: string;
}): { ok: true } | { ok: false; error: string } {
    const { runtime, role, launchingPaneRole } = args;

    // Tri-state: only an explicit `false` rejects. An older Specialists release
    // that does not declare `interactive` must stay launchable.
    if (role.interactive === false) {
        return {
            ok: false,
            error: subordinateRejection(
                runtime,
                `role '${role.name}' declares execution.interactive=false — it is a background job, not a session`,
            ),
        };
    }

    // "the role is not being launched by another chain coordinator". The
    // chain-coordinator system prompt already says "Don't spawn nested
    // chain-coordinators"; until @agent_role existed (xtrm-6hey0.2) that was
    // pure honour system. Compares the launching pane's role to the role being
    // launched, so it generalizes to any self-nesting coordinator rather than
    // hard-coding one specialist name.
    if (launchingPaneRole && launchingPaneRole === role.name) {
        return {
            ok: false,
            error: subordinateRejection(
                runtime,
                `nested coordinator: this pane is already running role '${launchingPaneRole}'`
                + ' — escalate to the main orchestrator instead of spawning a peer',
            ),
        };
    }

    return { ok: true };
}

/**
 * `@agent_role` of the pane the launcher was invoked from, or '' when there is
 * no tmux, no pane option, or tmux is unavailable. Absence is always benign:
 * these checks are launch guardrails, not a security boundary.
 */
/**
 * The pane the launcher was invoked from, from `$TMUX_PANE` alone (CORE-2816).
 *
 * An untargeted `display-message -p '#{pane_id}'` answers with tmux's default
 * target, which is the server's current pane and has nothing to do with the
 * caller: with two attached clients it labelled a different session's pane.
 * Returns null when there is no tmux, no `$TMUX_PANE`, or the value is not a
 * pane id, so every caller can fail closed instead of guessing.
 */
export function callerPaneId(env: NodeJS.ProcessEnv = process.env): string | null {
    const paneId = (env.TMUX_PANE ?? '').trim();
    if (!env.TMUX || !/^%[0-9]+$/.test(paneId)) return null;
    return paneId;
}

function currentPaneRole(): string {
    const paneId = callerPaneId();
    if (!paneId) return '';
    const option = spawnSync('tmux', ['show-options', '-p', '-t', paneId, '-qv', '@agent_role'], {
        stdio: 'pipe', encoding: 'utf8',
    });
    return (option.stdout ?? '').trim();
}

export async function launchWorktreeSession(opts: WorktreeSessionOptions): Promise<void> {
    const { runtime, name, role: roleName, issue, prompt, model, thinking } = opts;
    const cwd = process.cwd();
    const structuredOutput = Boolean(opts.json);
    const refuseStructuredLaunch = (reasonCode: string, summary: string, placement?: LaunchPlacement): void => {
        emitLaunchRefusal({ structured: structuredOutput, runtime, reasonCode, summary, ...(placement ? { placement } : {}) });
    };

    // Runtime compatibility preflight (audit P1-06). First thing in the
    // launcher: reject an incompatible Core/Specialists/xtmux trio before any
    // worktree, branch or tmux session exists, and before `sp` — possibly the
    // incompatible half — is consulted at all. Repair commands (`xt update`,
    // `xt doctor`) are deliberately not gated, so a drifted install stays
    // fixable. Absence of a sibling is not an incompatibility; see
    // runtime-compat.ts.
    const compatError = runtimeCompatibilityError();
    if (compatError) {
        refuseStructuredLaunch('runtime_incompatible', compatError);
        console.error(kleur.red(`\n  ✗ ${compatError}\n`));
        console.error(kleur.dim('  Refusing to create an interactive worktree against a runtime Core does not support.'));
        console.error(kleur.dim('\n  Remediation:'));
        console.error(kleur.dim('    1) upgrade the flagged package(s) to a version inside the range'));
        console.error(kleur.dim('    2) or upgrade xtrm-tools, if this Core predates them'));
        console.error(kleur.dim('    3) xt doctor — inspect the installed runtime'));
        console.error(kleur.dim('\n  Override (at your own risk): XTRM_SKIP_RUNTIME_COMPAT=1\n'));
        process.exit(1);
    }

    // Expand --subordinate before anything else so the rest of the launcher
    // only ever sees ordinary newSession/attach/parent flags.
    let { attach = true } = opts;
    let newSession = opts.newSession;
    let child = opts.child;
    if (opts.subordinate) {
        const subordinate = resolveSubordinateLaunch({
            runtime,
            role: roleName,
            issue,
            parent: opts.parent,
            insideTmux: Boolean(process.env.TMUX),
        });
        if (!subordinate.ok) {
            refuseStructuredLaunch('subordinate_invalid', subordinate.error);
            console.error(kleur.red(`\n  ✗ ${subordinate.error}\n`));
            process.exit(1);
        }
        newSession = subordinate.newSession;
        attach = subordinate.attach;
        child = subordinate.child;
    }

    // Validate placement configuration before creating or mutating a worktree. It runs
    // before the --window option check because that check needs the resolved session
    // (CORE-2802 review: a caller without $TMUX but with a known session may use --window).
    const layoutError = invalidLayoutMessage(opts.layout);
    if (layoutError) {
        refuseStructuredLaunch('invalid_layout', layoutError);
        console.error(kleur.red(`\n  ✗ ${layoutError}\n`));
        process.exit(1);
    }
    const resolvedPlacement = resolvePlacement({
        role: roleName,
        pane: opts.pane,
        workers: opts.workers,
        window: opts.window,
        windowName: opts.windowName,
        session: opts.session,
        layout: opts.layout,
        follow: opts.follow,
        newSession,
        insideTmux: Boolean(process.env.TMUX),
    });

    // --window: a sibling window in the caller's session (CORE-2390, CORE-2802). It is
    // always detached (the dispatcher keeps its own view) and is its own transport, so it
    // cannot combine with a new session. A caller without $TMUX still has a session when
    // the placement rule resolved one from its identity. CORE-2826: it does combine with
    // the JSON outcome — the app host launches with `--no-attach --json` and has no client.
    // CORE-2826 review: a placement the resolver refuses has no target to place — the flag
    // named a window and no session resolved, so creating a session instead would be the
    // silent substitution this issue removed. It runs before the --window checks so one
    // refusal states itself once, with the JSON caller's reason code. Refused before
    // repository discovery, so it costs no worktree, branch or pane.
    //
    // It also runs before the `--json`/`--no-attach` rule, deliberately: on a `--window
    // --json` launch without `--no-attach` the missing session is the blocker `--no-attach`
    // cannot fix, so the refusal is the actionable answer and the one that still returns the
    // JSON rejection the caller asked for. With a session resolved there is no refusal, and
    // the flag rule answers instead.
    if (resolvedPlacement.refusal) {
        // The placement the caller asked for, so a --workers refusal does not report
        // itself as a pane placement (CORE-2826 review).
        refuseStructuredLaunch(
            resolvedPlacement.refusal.reasonCode,
            resolvedPlacement.refusal.message,
            resolvedPlacement.refusal.placement,
        );
        console.error(kleur.red(`\n  ✗ ${resolvedPlacement.refusal.message}\n`));
        process.exit(1);
    }

    // The missing-session refusal lives in the resolver now (window_requires_session), so it
    // states itself once and with a reason code; only the transport conflict remains here.
    if (opts.window) {
        const conflict = newSession ? '--window cannot combine with --new-session or --subordinate' : null;
        if (conflict) {
            refuseStructuredLaunch('window_transport_conflict', conflict);
            console.error(kleur.red(`\n  ✗ ${conflict}\n`));
            process.exit(1);
        }
    }

    const structuredCheck = checkStructuredLaunchOptions({
        json: structuredOutput,
        attach,
        reuse: Boolean(opts.reuse),
        sessionSlug: name,
        role: Boolean(roleName),
        insideTmux: Boolean(process.env.TMUX),
        newSession: Boolean(newSession),
        // CORE-2826: a pane or window target is the transport a caller without a client
        // asked for, so it needs no session of its own to be created.
        targeted: resolvedPlacement.kind === 'pane'
            || resolvedPlacement.kind === 'window'
            || resolvedPlacement.kind === 'named-window'
            || resolvedPlacement.kind === 'workers',
    });
    if (!structuredCheck.ok) {
        refuseStructuredLaunch(structuredCheck.reasonCode, structuredCheck.error);
        console.error(kleur.red(`\n  ✗ ${structuredCheck.error}\n`));
        process.exit(1);
    }
    // docs/xt-pi-role.md: inside tmux a role launch takes the caller pane unless --new-session
    // is given, and --no-attach alone is refused. checkStructuredLaunchOptions enforces that
    // only for a --json launch (it returns ok at once otherwise), so the plain path is refused
    // here, before any resource exists — the same rule, one message, from the same string.
    if (roleName && !attach && Boolean(process.env.TMUX) && !opts.newSession
        && resolvedPlacement.kind === 'current') {
        refuseStructuredLaunch('role_requires_new_session', '--no-attach requires --new-session for role launches inside tmux');
        console.error(kleur.red('\n  ✗ --no-attach requires --new-session for role launches inside tmux\n'));
        process.exit(1);
    }

    // A placement that names a session, window or pane is refused before the worktree and
    // branch exist when that target is not on the launch's server (CORE-2827): discovering
    // it at the create verb used to cost the tree and the branch, and the pane tmux had
    // already made on other paths.
    const placementRefusal = placementTargetRefusal(resolvedPlacement);
    if (placementRefusal) {
        refuseStructuredLaunch('placement_target_unavailable', placementRefusal);
        console.error(kleur.red(`\n  ✗ ${placementRefusal}\n`));
        process.exit(1);
    }
    // Mutual exclusion: in role mode --issue renders a tracked task and
    // --prompt supplies a literal turn-1 body; the two contract different
    // composition paths and can't stack. Rejected at the launcher rather than
    // each CLI so both xt pi and xt claude enforce the same rule from one
    // place. Bare mode is exempt: `sp render-task` takes the specialist name
    // as a required positional, so there is no roleless render and --issue is
    // metadata only (pane option + env + picker preview). A tag and a body
    // don't conflict. xtrm-3xgs5.
    if (roleName && issue && prompt && !opts.existingWorktree) {
        refuseStructuredLaunch('issue_prompt_conflict', '--issue and --prompt are mutually exclusive; pick one');
        console.error(kleur.red('\n  ✗ --issue and --prompt are mutually exclusive; pick one\n'));
        process.exit(1);
    }

    // An explicit --model is the operator's word — only a pi-surface
    // `provider/model` pair is refused, because claude cannot run one and would
    // start into a session that never takes turn 1. Fail loudly here, before a
    // worktree exists. Deliberately the vendor denylist and not
    // isClaudeRunnableModel: an unrecognised explicit id (custom gateway,
    // `acme/production`) stays the operator's call. Role defaults are handled in
    // buildRoleTmuxPlan (positive gate, warn + inherit claude's own default).
    // xtrm-wiy5n.4.19.
    const selectedModel = effectiveModel(model, opts.passthrough ?? []);
    const foreignModel = runtime === 'claude' && selectedModel && isForeignProviderModel(selectedModel)
        ? selectedModel
        : undefined;
    if (foreignModel) {
        refuseStructuredLaunch('foreign_model_unsupported', `--model '${foreignModel}' is a non-Anthropic provider model; claude would start and then die at turn 1`);
        console.error(kleur.red(`\n  ✗ --model '${foreignModel}' is a non-Anthropic provider model; claude would start and then die at turn 1\n`));
        console.error(kleur.dim('  Use a Claude id or alias: opus, sonnet, haiku, claude-opus-5, …\n'));
        process.exit(1);
    }

    // Guard passthrough before repository discovery or any worktree mutation.
    let guardedPassthrough: string[] = [];
    if (opts.passthrough && opts.passthrough.length > 0) {
        const guard = guardRolePassthrough(opts.passthrough);
        if (guard.guardedError) {
            refuseStructuredLaunch('passthrough_refused', guard.guardedError);
            console.error(kleur.red(`\n  ✗ ${guard.guardedError}\n`));
            process.exit(1);
        }
        for (const warning of guard.warnings) {
            process.stderr.write(kleur.yellow(`  ⚠ ${warning}\n`));
        }
        guardedPassthrough = guard.filteredArgs;
    }

    // SEC-01: git defines the resolution root. Compute the current checkout
    // root and the common/main repo root BEFORE any role/skill resolution and
    // refuse a nested-worktree launch up front, so a launch from repo/subdir
    // resolves against the main checkout root (never subdir/.xtrm) and can
    // never fall to a global skill while the root pack exists.
    const currentRepoRoot = gitRepoRoot(cwd);
    const mainRepoRoot = gitMainRepoRoot(cwd);
    if (!currentRepoRoot || !mainRepoRoot) {
        refuseStructuredLaunch('not_a_git_repository', 'Not inside a git repository');
        console.error(kleur.red('\n  ✗ Not inside a git repository\n'));
        process.exit(1);
    }
    if (currentRepoRoot !== mainRepoRoot && !opts.existingWorktree) {
        refuseStructuredLaunch('nested_worktree', 'Refusing to create nested worktree from inside an existing worktree.');
        console.error(kleur.red('\n  ✗ Refusing to create nested worktree from inside an existing worktree.\n'));
        console.error(kleur.dim(`  current worktree: ${currentRepoRoot}`));
        console.error(kleur.dim(`  main repo root:  ${mainRepoRoot}`));
        console.error(kleur.dim('\n  Remediation:'));
        console.error(kleur.dim('    1) cd to the main repo checkout'));
        console.error(kleur.dim('    2) run xt claude|pi there (or use xt attach to resume this session)'));
        console.error(kleur.dim('    3) run xt worktree doctor to inspect stale/nested entries\n'));
        process.exit(1);
    }

    // CORE-2920: the host budget (I4). Placed after the cheap argument, placement and repository
    // checks and before the first resource (worktree, branch, pane) exists. Role resolution runs
    // AFTER it (it calls `sp view`), so an override can still be recorded for a launch that role
    // resolution then refuses.
    gateLaunchOnHostBudget({ runtime, structured: structuredOutput, overrideReason: opts.overrideHostBudget, issue, name });

    // Resolve role up-front so we fail fast on an unknown role name before
    // creating a worktree (which would otherwise leak on a bad --role typo).
    // Probe sp render-skill-prefix before worktree creation so every launch
    // can bind byte-zero slash commands to trusted renderer output.
    let resolvedRole: ResolvedRole | null = null;
    let scrutinyDecision: LaunchDecision | undefined;
    let renderedTask: RenderedRoleTask | undefined;
    let composedTurn1Body: string = '';
    let resolvedParentSession: string | undefined;
    let explicitSkillPaths: string[] = [];
    // Structured claude pack entries (bound '/<name>' + canonical identity),
    // computed preflight and consumed by gates and worktree materialization.
    let claudePackEntries: ClaudePackSkillEntry[] = [];
    // CORE-2775: a fresh session in an existing worktree is told what to do by --prompt;
    // its issue is metadata (pane option, env), as in a bare launch, never a task to render.
    const renderIssue = Boolean(issue) && !opts.existingWorktree;
    if (roleName) {
        try {
            resolvedRole = resolveRole(roleName, mainRepoRoot, runtime, Boolean(model));

            // SPECIALISTS-4542: with --issue, a role that declares model_by_scrutiny launches on
            // the model for the Issue's SCRUTINY. An explicit --model (flag or passthrough tail)
            // wins and is journaled; any gap keeps the role model.
            if (issue && resolvedRole.modelByScrutiny) {
                const scrutiny = applyScrutinyModel({
                    role: resolvedRole,
                    runtime,
                    issue,
                    explicitModel: effectiveModel(model, opts.passthrough ?? []),
                    cwd: mainRepoRoot,
                    isClaudeRunnable: (candidate) => isClaudeRunnableModel(candidate),
                    claudeBridgeModelId,
                });
                resolvedRole.model = scrutiny.model;
                // Written by launchTmuxSession once the seat exists, never here: the coordinator
                // check below and the worktree and tmux provisioning can still refuse this launch.
                scrutinyDecision = scrutiny.decision;
            }

            // The P1-05 checks that need the resolved role. Placed immediately
            // after `sp view` answers and long before worktree creation, so a
            // rejected coordinator launch leaves nothing on disk.
            if (opts.subordinate) {
                const coordinatorCheck = checkSubordinateRole({
                    runtime,
                    role: resolvedRole,
                    launchingPaneRole: currentPaneRole(),
                });
                if (!coordinatorCheck.ok) throw new Error(coordinatorCheck.error);
            }

            // Declared skill paths are verbatim (raw) pre-resolution; keep
            // them for the structured claude entries, then resolve once.
            const rawRoleSkillPaths = [...resolvedRole.skillPaths];
            resolvedRole.skillPaths = resolveRequestedSkills(mainRepoRoot, rawRoleSkillPaths, runtime);
            explicitSkillPaths = resolveRequestedSkills(mainRepoRoot, opts.skills ?? [], runtime);

            // Prefer sp's canonical renderer. Older sp versions do not expose
            // render-skill-prefix, so derive the same block from trusted merged
            // role metadata instead of accepting task text that merely looks
            // like a slash command. The prefix is retrieved FIRST so its
            // per-declaration names (sp renders in declaration order) can drive
            // deterministic identity binding before gates and composition.
            const probe = probeSkillPrefixAvailable();
            let spPrefix: string | null = null;
            if (probe.ok) {
                spPrefix = renderSkillPrefix({ role: roleName, runtime, cwd: mainRepoRoot }).skillPrefix;
            }

            let claudeRoleEntries: ClaudePackSkillEntry[] = [];
            let claudeExplicitLines = '';
            if (runtime === 'claude') {
                // Deterministic, order-independent identity binding: role
                // declarations (sp-resolved slot paths) keep their sp prefix
                // name per declaration; explicit requests contribute bare
                // names; one bound name per canonical identity (slot-dir
                // alias preferred when named, else the sole requested name,
                // else runtimeName).
                const prefixNames = spPrefix !== null
                    ? spPrefix.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith('/')).map((line) => line.slice(1))
                    : null;
                if (prefixNames !== null && prefixNames.length !== rawRoleSkillPaths.length) {
                    throw new Error(
                        `role '${roleName}': sp skill prefix names do not align with declared skills `
                        + `(${prefixNames.length} prefix names vs ${rawRoleSkillPaths.length} declarations).`,
                    );
                }
                const { roleEntries, explicitEntries } = bindClaudePackNames(
                    mainRepoRoot,
                    rawRoleSkillPaths,
                    prefixNames,
                    opts.skills ?? [],
                    runtime,
                );
                claudeRoleEntries = roleEntries;
                const merged: ClaudePackSkillEntry[] = [];
                const seen = new Set<string>();
                for (const entry of [...roleEntries, ...explicitEntries]) {
                    if (seen.has(entry.canonicalPath)) continue;
                    seen.add(entry.canonicalPath);
                    merged.push(entry);
                }
                claudePackEntries = merged;
                // A role declaration that points into a repo-managed tier
                // (default/, optional/) names a skill of that tier; Claude loads
                // '/<name>' from its own discovery root, where the enabled view
                // serves the installed copy. Accept that substitution and say so
                // — failing here would make every role unlaunchable in a repo
                // that carries an authoring copy. An explicit --skill path keeps
                // the strict gate, and is the way to load the declared copy.
                const roleDiscoveryPaths = resolvedRole.skillPaths.filter((p) => !isProjectPackSkillPath(mainRepoRoot, p));
                const explicitDiscoveryPaths = explicitSkillPaths.filter((p) => !isProjectPackSkillPath(mainRepoRoot, p));
                const substitutions = assertClaudeSkillsDiscoverable(mainRepoRoot, roleDiscoveryPaths, { acceptManagedViewSubstitution: true });
                assertClaudeSkillsDiscoverable(mainRepoRoot, explicitDiscoveryPaths);
                for (const substitution of substitutions) {
                    const declaredDir = path.dirname(substitution.declared);
                    process.stderr.write(kleur.yellow(
                        `  ⚠ role skill '${path.basename(declaredDir)}' is declared at ${declaredDir} (repo-managed tier); `
                        + `Claude loads it from the enabled view ${path.dirname(substitution.loaded)}\n`,
                    ));
                }
                assertClaudePackSkillsLoadable(mainRepoRoot, claudePackEntries);
            }

            // Reconstruct the claude role block so it carries exactly ONE
            // per-declaration identity command with the deterministic bound
            // name (sp prefix text is never used verbatim: duplicates for one
            // identity are rewritten/removed, non-pack commands preserved in
            // declaration order). Pi keeps the sp/fallback block.
            const trustedSkillPrefix = runtime === 'claude'
                ? composeClaudeRoleBlock(mainRepoRoot, rawRoleSkillPaths, spPrefix?.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith('/')).map((line) => line.slice(1)) ?? null, claudeRoleEntries, runtime)
                : (spPrefix ?? renderDeclaredSkillPrefix(resolvedRole.skillPaths, runtime, mainRepoRoot));
            let trustedPrefix = trustedSkillPrefix;

            // Deduped explicit turn-1 lines: identities already covered by the
            // role block (coalesced bound name) and names already present in
            // the role prefix are never re-emitted.
            if (runtime === 'claude') {
                const roleCommandNames = new Set(trustedSkillPrefix
                    .split(/\r?\n/)
                    .map((line) => line.trim())
                    .filter((line) => line.startsWith('/'))
                    .map((line) => line.slice(1)));
                claudeExplicitLines = composeClaudeExplicitLines(mainRepoRoot, explicitSkillPaths, claudePackEntries, roleCommandNames);
            }

            const rawBody = renderIssue && issue
                ? (renderedTask = renderRoleTask({ role: roleName, issue, cwd: mainRepoRoot, runtime })).initialPrompt
                : (prompt ?? '');
            let untrustedBody = rawBody;
            if (renderIssue && probe.ok && trustedSkillPrefix) {
                if (!rawBody.startsWith(trustedSkillPrefix)) {
                    throw new Error('render-task output does not start with the exact trusted sp skill prefix.');
                }
                untrustedBody = rawBody.slice(trustedSkillPrefix.length);
            }
            // Provenance, not path. A issue-derived body carries a issue title
            // that any writer to the beads store can set, so a leading '/'
            // there is an impersonation attempt and stays rejected. An
            // operator-typed --prompt is the same trust level whether or not
            // --role is present — it is argv the operator typed on their own
            // terminal — so it is exempt here exactly as it is in bare mode.
            // This replaces the uniform check with the rule it was always
            // reaching for. xtrm-3xgs5 (see PR #439 for the bare half).
            if (renderIssue) {
                const rawSlashCheck = checkPositionZeroSlash(untrustedBody, runtime, '');
                if (!rawSlashCheck.ok) throw new Error(rawSlashCheck.error);
            }
            composedTurn1Body = trustedSkillPrefix + untrustedBody;

            // Claude explicit --skill delivery is launcher-owned but still
            // derived only from validated, discoverable skill metadata;
            // claudeExplicitLines is identity-deduped against the role block.
            if (runtime === 'claude' && claudeExplicitLines.length > 0) {
                const explicitPrefix = `${claudeExplicitLines}${trustedPrefix ? '\n' : '\n\n'}`;
                composedTurn1Body = explicitPrefix + composedTurn1Body;
                trustedPrefix = explicitPrefix + trustedPrefix;
            }

            // Composition integrity: when a trusted prefix was assembled, the
            // composed body must start with exactly it — that assertion is
            // worth making whatever the body's provenance. With no trusted
            // prefix the check degenerates to the leading-'/' rule, which
            // only an untrusted issue-derived body needs. Both fire before
            // worktree creation.
            if (trustedPrefix || renderIssue) {
                const slashCheck = checkPositionZeroSlash(composedTurn1Body, runtime, trustedPrefix);
                if (!slashCheck.ok) throw new Error(slashCheck.error);
            }

            // Literal prompts keep the conservative 50KB policy. Rendered
            // beads use the larger per-runtime-argument boundary so their full
            // dependency/rule context is not mistaken for literal input.
            const byteCheck = checkByteCeiling({
                systemPrompt: resolvedRole.systemPrompt,
                body: composedTurn1Body,
                source: renderIssue ? 'issue' : 'prompt',
            });
            if (!byteCheck.ok) throw new Error(byteCheck.error);
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            refuseStructuredLaunch('launch_composition_failed', msg);
            console.error(kleur.red(`\n  ✗ ${msg}\n`));
            process.exit(1);
        }
    } else {
        try {
            explicitSkillPaths = resolveRequestedSkills(mainRepoRoot, opts.skills ?? [], runtime);
            composedTurn1Body = prompt ?? '';
            let trustedPrefix = '';

            if (runtime === 'claude' && explicitSkillPaths.length > 0) {
                // Pack-tier explicit paths are materialized in the worktree
                // after creation; non-pack paths keep the strict native gate.
                // SEC-03: bare explicit requests route through the same
                // deterministic identity binder (empty role ownership) so
                // dir/file/canonical/slot permutations bind the slot alias
                // order-independently and non-slot aliases reject.
                const { explicitEntries } = bindClaudePackNames(mainRepoRoot, [], null, opts.skills ?? [], runtime);
                claudePackEntries = explicitEntries;
                assertClaudeSkillsDiscoverable(mainRepoRoot, explicitSkillPaths.filter((p) => !isProjectPackSkillPath(mainRepoRoot, p)));
                assertClaudePackSkillsLoadable(mainRepoRoot, claudePackEntries);
                trustedPrefix = `${claudeExplicitLinesFor(mainRepoRoot, explicitSkillPaths, claudePackEntries)}\n\n`;
                composedTurn1Body = trustedPrefix + composedTurn1Body;
            }

            // Bare-mode turn-1 body is entirely trusted at composition:
            // opts.prompt is operator-typed argv on their own terminal, and
            // trustedPrefix is launcher-generated from validated, discoverable
            // --skill args. --issue does not compose anything here (no roleless
            // `sp render-task`), so bare has no untrusted body source *by
            // construction* rather than by accident — which is what makes the
            // absent slash guard safe. A leading '/' in --prompt (e.g.
            // '/multiplexing ...') is the sanctioned way to load a skill on
            // turn 1. The role path keeps the guard on issue-derived bodies.
            // xtrm-8zsi1 follow-up; provenance rule finished in xtrm-3xgs5.
            const byteCheck = checkByteCeiling({
                systemPrompt: '',
                body: composedTurn1Body,
                source: 'prompt',
            });
            if (!byteCheck.ok) throw new Error(byteCheck.error);
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            refuseStructuredLaunch('launch_composition_failed', msg);
            console.error(kleur.red(`\n  ✗ ${msg}\n`));
            process.exit(1);
        }
    }

    // The nested-worktree guard and main-root discovery now run before role
    // resolution (SEC-01); the remainder of the launcher uses mainRepoRoot.

    const cwdBasename = path.basename(mainRepoRoot);

    // Resolve slug — shared by both branch and worktree path so they're linked
    const existing = opts.existingWorktree;
    const slug = existing?.slug ?? name ?? randomSlug(4);

    // Reuse is resolved before any worktree, branch, or runtime scaffolding is
    // created. Otherwise a successful session reuse leaves the provisional
    // checkout orphaned behind.
    const reuseRequested = Boolean(opts.reuse) && (Boolean(newSession) || !process.env.TMUX);
    if (reuseRequested) {
        const roleSlug = resolvedRole ? slugifyForSession(resolvedRole.name) : null;
        const sessionName = roleSlug
            ? `role-${runtime}-${roleSlug}${issue ? `-${slugifyForSession(issue)}` : ''}`
            : `${runtime}-${slugifyForSession(slug)}`;
        // CORE-2802 review: reuse runs exactly when `$TMUX` is absent, so a bare name
        // would find — or attach the operator to — a session of the same name on the
        // default server. The seat's own socket decides which session is reused.
        const reuseSocket = resolvedPlacement.socketArgs;
        const sessionExists = spawnSync('tmux', [...reuseSocket, 'has-session', '-t', `=${sessionName}`], { stdio: 'pipe' }).status === 0;
        if (sessionExists) {
            const paneQuery = spawnSync('tmux', [...reuseSocket, 'list-panes', '-t', sessionName, '-F', '#{pane_id}'], {
                stdio: 'pipe', encoding: 'utf8',
            });
            const existingPane = (paneQuery.stdout ?? '').trim().split('\n')[0] ?? '';
            if (!attach) {
                process.stdout.write(`${sessionName}:${existingPane}\n`);
                process.exit(0);
            }
            const attachResult = spawnSync('tmux', [...reuseSocket, ...chooseAttachCommand(sessionName, Boolean(process.env.TMUX))], {
                stdio: 'inherit',
            });
            process.exit(attachResult.status ?? 0);
        }
    }

    // CORE-2528: decide BEFORE any worktree or branch exists. An invalid role name,
    // an unmapped supervisor activation, or an explicit reviewer that cannot get
    // its App must not leave a worktree and a branch behind.
    const identityPreflight = preflightLaunchIdentity({ roleName, cwd: mainRepoRoot });
    if (identityPreflight.refused) {
        refuseStructuredLaunch('identity_refused', identityPreflight.refused);
        console.error(kleur.red(`\n  ✗ ${identityPreflight.refused}\n`));
        process.exit(1);
    }
    if (identityPreflight.warning) process.stderr.write(`xt: ${identityPreflight.warning}\n`);

    // Worktree path: inside repo under .xtrm/worktrees/
    const worktreeName = existing ? path.basename(existing.path) : `${cwdBasename}-xt-${runtime}-${slug}`;
    const worktreePath = existing ? existing.path : path.join(mainRepoRoot, '.xtrm', 'worktrees', worktreeName);

    // Branch name
    const branchName = existing ? existing.branch : `xt/${slug}`;

    // A fresh session reuses a worktree that exists, which is what this check refuses.
    const structuredPathCheck = existing
        ? { ok: true as const }
        : checkStructuredLaunchPaths({
            json: structuredOutput,
            worktreePath,
            branchName,
        });
    if (!structuredPathCheck.ok) {
        refuseStructuredLaunch('invalid_launch_path', structuredPathCheck.error);
        console.error(kleur.red(`\n  ✗ ${structuredPathCheck.error}\n`));
        process.exit(1);
    }

    const runtimeExecutable = structuredOutput ? resolveRuntimeExecutable(runtime) : runtime;
    if (!runtimeExecutable) {
        refuseStructuredLaunch('runtime_not_found', `Could not resolve an absolute ${runtime} executable for structured launch`);
        console.error(kleur.red(`\n  ✗ Could not resolve an absolute ${runtime} executable for structured launch\n`));
        process.exit(1);
    }

    if (!structuredOutput) {
        console.log(kleur.bold(`\n  Launching ${runtime} session`));
        console.log(kleur.dim(`  worktree: ${worktreePath}`));
        console.log(kleur.dim(`  branch:   ${branchName}\n`));
    }

    // SEC-FINAL-01: only a launch that creates the branch may delete it on rollback.
    let branchCreatedByLauncher = false;
    let metadataPersisted: boolean;
    if (existing) {
        if (!existsSync(worktreePath)) {
            refuseStructuredLaunch('worktree_not_found', `Worktree ${worktreePath} does not exist; nothing to start a fresh session in.`);
            console.error(kleur.red(`\n  ✗ Worktree ${worktreePath} does not exist; nothing to start a fresh session in.\n`));
            process.exit(1);
        }
        // The session record is the worktree's own: kept as it is, so attach still finds
        // the issue and the binding id it names.
        metadataPersisted = readSessionMeta(worktreePath) !== null;
        if (!structuredOutput) {
            console.log(kleur.green(`\n  ✓ Existing worktree — starting a fresh ${runtime} session...\n`));
        }
    } else {
        // Git-first worktree create (CORE-2307): `git worktree add` is the
        // primary path — launchers must not require bd. When bd exists it is
        // attempted as a FALLBACK for its canonical .beads/redirect setup
        // only if git itself failed; observable behavior is identical and the
        // post-create .beads removal below is shared by both paths.
        // Flag surface untouched in this lane (XTRM-93 owns --issue).
        if (existsSync(worktreePath)) {
            refuseStructuredLaunch('worktree_path_exists', 'Worktree path already exists. Refusing to reuse stale directory.');
            console.error(kleur.red('\n  ✗ Worktree path already exists. Refusing to reuse stale directory.\n'));
            console.error(kleur.dim(`  path: ${worktreePath}`));
            console.error(kleur.dim('\n  Remediation:'));
            console.error(kleur.dim('    xt worktree doctor'));
            console.error(kleur.dim('    xt worktree clean --orphans --yes\n'));
            process.exit(1);
        }

        // CORE-2827 review: an unresolvable --parent is refused before the worktree and
        // branch exist, so the refusal has nothing to take back. It sits here, after the
        // role and subordinate checks, so those keep their own message (a subordinate
        // launch of a non-interactive role must name that rule, not the parent).
        if (opts.parent) {
            const resolved = resolveParentSession(opts.parent, resolvedPlacement.socketArgs);
            if (!resolved) {
                refuseStructuredLaunch('parent_session_not_found', `--parent '${opts.parent}': tmux session not found`);
                console.error(kleur.red(`\n  ✗ --parent '${opts.parent}': tmux session not found\n`));
                process.exit(1);
            }
            resolvedParentSession = resolved;
        }

        // SEC-FINAL-01: record whether THIS invocation creates the branch. A
        // pre-existing xt/<slug> branch may legitimately be reused by design;
        // rollback must never delete a branch it did not create.
        const branchExistedBefore = spawnSync('git', ['rev-parse', '--verify', branchName], {
            cwd: mainRepoRoot, stdio: 'pipe',
        }).status === 0;
        branchCreatedByLauncher = !branchExistedBefore;

        // CORE-2340: the new branch must start at a fresh origin/<default>, never
        // at the main checkout's local HEAD (on this multi-session host that is
        // often another session's branch or a stale master). Offline is a hard
        // error — a wrong base produces wrong PR diffs.
        const base = fetchWorktreeBase(mainRepoRoot, opts.base);
        if (!base.ok) {
            refuseStructuredLaunch('worktree_base_unresolved', `Could not resolve worktree base: ${base.error}`);
            console.error(kleur.red(`\n  ✗ Could not resolve worktree base: ${base.error}\n`));
            process.exit(1);
        }

        const branchExistsNow = spawnSync('git', ['rev-parse', '--verify', branchName], {
            cwd: mainRepoRoot, stdio: 'pipe',
        }).status === 0;

        const gitArgs = branchExistsNow
            ? ['worktree', 'add', worktreePath, branchName]
            : ['worktree', 'add', '-b', branchName, worktreePath, base.ref];

        const gitResult = spawnSync('git', gitArgs, {
            cwd: mainRepoRoot,
            stdio: structuredOutput ? 'pipe' : 'inherit',
        });

        if (gitResult.error || gitResult.status !== 0) {
            // Fallback: bd worktree create (canonical .beads/redirect setup)
            // for projects where bd manages the worktree layout.
            if (gitResult.status !== 0 && !gitResult.error) {
                if (!structuredOutput) console.log(kleur.dim('  git worktree add failed, trying bd worktree create'));
            }
            // bd's --branch takes no start point; pre-create the branch at the
            // resolved base so the fallback reuses it (or fails loudly) instead of
            // silently branching off the local HEAD (CORE-2340).
            if (!branchExistsNow) {
                const branchAtBase = spawnSync('git', ['branch', branchName, base.ref], {
                    cwd: mainRepoRoot, stdio: 'pipe',
                });
                if (branchAtBase.error || branchAtBase.status !== 0) {
                    // A branch that exists in the create window is a collision the caller can act
                    // on, not a broken repository: name it (CORE-2828).
                    const raced = /already exists/.test(String(branchAtBase.stderr ?? ''));
                    refuseStructuredLaunch(
                        raced ? 'branch_exists' : 'branch_create_failed',
                        raced
                            ? String(branchAtBase.stderr ?? '').trim().replace(/^fatal: /, '')
                            : `Could not start branch ${branchName} at ${base.ref}`,
                    );
                    console.error(kleur.red(`\n  ✗ Could not start branch ${branchName} at ${base.ref}\n`));
                    process.exit(1);
                }
            }
            const bdResult = spawnSync('bd', ['worktree', 'create', worktreePath, '--branch', branchName], {
                cwd: mainRepoRoot, stdio: structuredOutput ? 'pipe' : 'inherit',
            });
            if (bdResult.error || bdResult.status !== 0) {
                refuseStructuredLaunch('worktree_create_failed', `Failed to create worktree at ${worktreePath}`);
                console.error(kleur.red(`\n  ✗ Failed to create worktree at ${worktreePath}\n`));
                process.exit(1);
            }
        }

        // Normalize parent's core.hooksPath to absolute if it's still the bd
        // relative default — safety net for older bd installs (see xtrm-2s44).
        normalizeParentHooksPath(mainRepoRoot);

        // CORE-2570: write xtrm.issue worktree binding when an Issue is bound.
        const boundIssue = process.env.SUBSTRATE_ISSUE_REF;
        if (boundIssue) {
            const binding = setWorktreeIssue(worktreePath, boundIssue);
            // Fail-open: a missing binding must not block the launch, but it must
            // not be invisible either.
            if (!binding.ok) console.error(kleur.yellow(`  ⚠ xtrm.issue binding not written: ${binding.error}`));
        }

        // Remove worktree-local .beads/ entirely. bd inside the worktree resolves
        // its DB via git common-dir discovery (shared-server mode + absolute
        // core.hooksPath at the parent's .beads/hooks/), so no on-disk .beads/ is
        // needed. The previous dir->symlink approach made bd happy but caused a
        // serious merge hazard: any commit/PR carrying the .beads symlink (mode
        // 120000) wipes the parent's .beads/ on squash-merge (see infra repo PR
        // #39, 2026-05-12). With the directory gone, the tracked .beads/* paths
        // are masked via skip-worktree so the index/worktree delta does not
        // surface in `git status` or checkpoint diffs.
        // See xtrm-cbjo (this fix) supersedes xtrm-as7d / xtrm-nsca / unitAI-u08e8.
        try {
            rmSync(path.join(worktreePath, '.beads'), { recursive: true, force: true });
            markPathSkipWorktree(worktreePath, '.beads');
        } catch {
            // Non-fatal: bd will recover via git common-dir resolution regardless.
        }

        metadataPersisted = writeSessionMeta(worktreePath, runtime, issue);
        if (!structuredOutput) {
            console.log(kleur.green(`\n  ✓ Worktree ready — launching ${runtime}...\n`));
            console.log(kleur.dim('  note: clean git worktrees do not include ignored dependency dirs like node_modules/ or .venv/'));
            console.log(kleur.dim('        if lint/tests need them, run this repo\'s normal bootstrap inside the worktree (make bootstrap, just setup, npm ci, uv sync, etc.)\n'));
        }
    }

    // Pi runtime bootstrap is handled globally. Project dependency setup is still repo-owned.
    // - Extensions: globally linked (~/.pi/agent/extensions/ → repo)
    // - Packages: installed globally at ~/.pi/agent/npm/
    // Worktree inherits both from global locations.

    // Claude-only scaffold. Pi role sessions now receive absolute --skill
    // paths from resolveRole(), so they no longer need worktree-local
    // .specialists/ or .xtrm/skills/active scaffolds.
    // SEC-06: post-creation provisioning is transactional — any hard failure
    // (pack-skill link conflict, preflight rejection) removes the freshly
    // created worktree and its branch instead of leaving orphan state.
    try {
    if (runtime === 'claude') {
        // 1. Rebuild generated runtime skills view and pointer inside worktree.
        try {
            if (shouldUseGlobalSkills(worktreePath) && !worktreeHasProjectUserPacks(worktreePath)) {
                verifyGlobalPointer();
            } else {
                await ensureAgentsSkillsSymlink(worktreePath);
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const warning = kleur.dim(`  warning: could not reconcile runtime skills (${message})`);
            if (structuredOutput) console.error(warning); else console.log(warning);
        }

        // 1b. Materialize launcher-owned links for pack-tier skills so the
        //     pane can load declared/requested '/<name>' commands. Required
        //     startup state: a conflict here fails the launch (never start
        //     with a dead or wrong slash).
        ensureClaudePackSkillLinks(worktreePath, mainRepoRoot, claudePackEntries);

        // 2. Symlink specialist definition directories into worktree so
        //    SpecialistLoader can resolve .specialists/default|user from cwd.
        try {
            ensureWorktreeSpecialists(worktreePath, mainRepoRoot);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const warning = kleur.dim(`  warning: could not provision specialist definitions (${message})`);
            if (structuredOutput) console.error(warning); else console.log(warning);
        }

        // Statusline is owned globally (~/.xtrm/hooks/statusline.mjs via
        // ensureGlobalStatusLine) — no worktree-local settings.local.json write.
    }

    if (runtime === 'pi') {
        await runPiLaunchPreflight(worktreePath, false);
    }
    } catch (error) {
        // Roll back the launcher-created worktree (and its branch only when
        // this invocation created the branch — a pre-existing reused
        // xt/<slug> ref must survive provisioning failure, SEC-FINAL-01).
        // A fresh session never created the worktree, so it never removes it.
        if (!existing) rollbackLauncherWorktree(mainRepoRoot, worktreePath, branchName, branchCreatedByLauncher);
        throw error;
    }

    // One decision, taken once: a role launch always needs the tmux path
    // (metadata, telemetry, buffered transport for the system prompt). A bare
    // launch needs it only when something has to be carried into the pane —
    // a turn-1 body, a runtime override, issue metadata, passthrough argv, or
    // a detached/forced-new session. A plain `xt claude <name>` with none of
    // those still gets a plain runtime in the current terminal. xtrm-3xgs5.
    // CORE-2454: --prompt, or --issue with --role, is an initial prompt and
    // exports XTRM_INITIAL_PROMPT=1 to the Pi process; anything else does not.
    const hasInitialPrompt = hasInitialPromptForLaunch({ prompt, role: roleName, issue });
    const common = {
        runtime,
        runtimeExecutable,
        sessionDisplayName: worktreeName,
        sessionSlug: slug,
        issue,
        attach,
        worktreePath,
        branchName,
        branchCreatedByLauncher,
        // CORE-2827: a reused worktree is not this launch's to remove on failure.
        worktreeCreatedByLauncher: !existing,
        metadataPersisted,
        modelOverride: model,
        thinkingOverride: thinking,
        turn1Body: composedTurn1Body,
        explicitSkillPaths,
        passthrough: guardedPassthrough,
        newSession,
        reuse: opts.reuse,
        parent: opts.parent,
        parentSessionIdResolved: resolvedParentSession,
        child,
        json: structuredOutput,
        window: Boolean(opts.window),
        windowName: opts.windowName,
        pane: opts.pane,
        workers: opts.workers,
        session: opts.session,
        layout: opts.layout,
        follow: opts.follow,
        hasInitialPrompt,
        dispatcherDeps: opts.dispatcherDeps,
        dispatcherParticipant: opts.dispatcherParticipant,
        restoredDispatcher: existing?.dispatcher,
        placement: resolvedPlacement,
        identityEnv: opts.identityEnv,
    };

    if (resolvedRole) {
        await launchTmuxSession({ ...common, repoRoot: mainRepoRoot, mode: 'role', role: resolvedRole, renderedTask, requestedRole: roleName, scrutinyDecision });
        return; // launchTmuxSession never returns (calls process.exit)
    }

    const carriesLaunchState = Boolean(prompt) || Boolean(issue) || Boolean(model)
        || Boolean(thinking) || explicitSkillPaths.length > 0
        || guardedPassthrough.length > 0 || !attach || Boolean(newSession) || Boolean(opts.window) || Boolean(existing)
        || Boolean(opts.pane) || Boolean(opts.workers) || Boolean(opts.session) || Boolean(opts.windowName)
        || Boolean(opts.layout) || opts.follow === false;
    if (carriesLaunchState) {
        await launchTmuxSession({ ...common, repoRoot: mainRepoRoot, mode: 'bare' });
        return;
    }

    // Launch the runtime in the worktree. Launcher-owned --name (worktree slug)
    // is first; claude also needs its permission skip. xtrm-rhmm1.
    const runtimeCmd = runtime === 'claude' ? 'claude' : 'pi';
    const runtimeArgs = ['--name', worktreeName];
    if (runtime === 'claude') {
        runtimeArgs.push('--dangerously-skip-permissions');
        // Same channel wake path as the tmux plan builders. The direct spawn
        // skipped it, so a bare `xt claude` ran with the asyncRewake polling
        // path only and a settling specialist never pushed to the session.
        // Fail-soft: detection failure omits the flag. XTRM-249 / CORE-2283.
        if (specialistsPluginInstalled()) {
            runtimeArgs.push('--channels', SPECIALISTS_CHANNEL_ENTRY);
        }
    }
    // XTRM-252.4: the same session identity the tmux path publishes. Inside
    // tmux the current session is the launched session; outside tmux there
    // is no session to observe and the variables stay absent (never
    // fabricated) so X1 readers keep one absent-means-unknown rule.
    const directSessionEnv = buildSessionIdentityEnv(resolveCurrentTmuxSessionIdentity());
    // CORE-2528: the role App identity, when this host has the App for that role
    // and an installation for the repo owner. Otherwise the launch keeps the
    // operator identity (no XTRM_ROLE, no transport rewrite).
    const directIdentity = resolveLaunchIdentity({ holder: slug, roleName, cwd: worktreePath, env: opts.identityEnv });
    // CORE-2831: the same explicit-only dispatcher as the tmux path. `identityEnv`
    // is the stripped environment a nested launcher (`xt attach --fresh`) passes,
    // so its attacher identity never becomes the dispatcher.
    const directDispatcher = buildDispatcherEnvWithResolution(slug, {
        ...opts.dispatcherDeps,
        dispatcherParticipant: opts.dispatcherParticipant ?? opts.dispatcherDeps?.dispatcherParticipant,
        env: opts.dispatcherDeps?.env ?? opts.identityEnv,
        gitEmail: resolveGitEmail({ cwd: worktreePath }),
        agentName: path.basename(worktreePath),
    });
    // CORE-2816: the direct path is a real launch, so it publishes the same
    // identity the tmux plan does. Without this a plain `xt pi` wrote no pane
    // option and exported no XTMUX_AGENT_*, and the pi extension labelled the
    // pane from the inherited PWD (the caller's directory) instead.
    // A reused pane keeps the role it hosted; wiping those keys on a launch that never
    // named them would silently drop the identity of the agent that is still running.
    const directPaneOptions = [
        { key: '@agent_worktree', value: worktreePath },
        { key: '@agent_branch', value: branchName },
        ...(roleName ? [{ key: '@agent_role', value: roleName }] : []),
        ...(issue ? [{ key: '@agent_issue', value: issue }] : []),
        { key: '@agent_holder', value: slug },
        ...(directDispatcher.resolution.participant
            ? [{ key: '@agent_dispatcher', value: directDispatcher.resolution.participant }]
            : []),
    ];
    const directAgentEnv = buildAgentEnv(directPaneOptions);
    const directPane = callerPaneId();
    if (directPane) applyPaneOptions(directPane, directPaneOptions, undefined, { mainRoot: mainRepoRoot });
    const launchResult = spawnSync(runtimeCmd, runtimeArgs, {
        cwd: worktreePath,
        stdio: 'inherit',
        env: { ...stripInheritedLaunchEnv(stripDispatcherEnv(opts.identityEnv ?? process.env)), ...launcherModelResolution(runtime, runtimeArgs, { worktreePath, mainRepoRoot, env: process.env, refuse: refuseModelAfterRollback({ mainRepoRoot, worktreePath, branchName, branchCreatedByLauncher }) }), ...claudeMcpEnv(runtime), ...directSessionEnv, ...directAgentEnv, ...directDispatcher.env, ...directIdentity.env, ...piInitialPromptEnv(runtime, hasInitialPrompt), PWD: worktreePath },
    });

    process.exit(launchResult.status ?? 0);
}

/**
 * Resolve a --parent target (session name, id, or `#{session_id}` string) to
 * a concrete tmux session id via `tmux display-message`. Returns null on
 * failure so the launcher can print a clear error before spawning pi.
 * xtmux-1lb.5.1.
 */
function resolveParentSession(target: string, socketArgs: string[] = []): string | null {
    if (/^\$\d+$/.test(target)) return target; // already a sid
    // CORE-2802 review: a `--parent` name is a name on one server. Probing it on the
    // default server reported "not found" for a session the seat can see.
    const r = spawnSync('tmux', [...socketArgs, 'display-message', '-p', '-t', target, '#{session_id}'], {
        stdio: 'pipe', encoding: 'utf8',
    });
    if (r.status !== 0) return null;
    const sid = (r.stdout ?? '').trim();
    return sid || null;
}

/**
 * Fire-and-forget log emission via tmux-session-picker. Non-fatal if the
 * picker binary is missing — the launcher must not fail the user's launch on
 * observability. xtmux-1lb.5.1.
 */
function emitAgentRoleLaunched(fields: Record<string, string>): void {
    const picker = process.env.XTMUX_PICKER
        || path.join(os.homedir(), '.local', 'bin', 'tmux-session-picker');
    if (!existsSync(picker)) return;
    const kvArgs = Object.entries(fields)
        .filter(([, v]) => v !== '' && v != null)
        .map(([k, v]) => `${k}=${v}`);
    spawnSync(picker, ['log', 'emit', 'agent.role.launched', ...kvArgs], {
        stdio: 'ignore',
    });

    if (fields.task_prompt_renderer) {
        const taskFields = [
            'pane', 'session', 'bead', 'role',
            'task_prompt_renderer', 'task_prompt_hash', 'task_prompt_components',
        ].flatMap((key) => fields[key] ? [`${key}=${fields[key]}`] : []);
        spawnSync(picker, ['log', 'emit', 'agent.role.task-rendered', ...taskFields], {
            stdio: 'ignore',
        });
    }
}

/**
 * Launch args. The role/bare distinction is carried in the type rather than
 * in a nullable `role?` plus a pile of `role?.x` reads — a bare launch simply
 * has no role to speak of, and the union makes that unrepresentable rather
 * than merely undefined. xtrm-3xgs5.
 */
type TmuxLaunchArgs = {
    runtime: 'pi' | 'claude';
    runtimeExecutable: string;
    sessionDisplayName: string;
    sessionSlug: string;
    issue?: string;
    attach: boolean;
    worktreePath: string;
    branchName: string;
    /** The session id `--parent` resolved to before provisioning (CORE-2827 review). */
    parentSessionIdResolved?: string;
    /** CORE-2760: true when this invocation created the branch, so a refusal may delete it. */
    branchCreatedByLauncher?: boolean;
    /** CORE-2827: true when this invocation created the worktree, so a failure may remove it. */
    worktreeCreatedByLauncher?: boolean;
    /**
     * The main checkout. CORE-2761: it is NOT where project settings are read
     * from — the seat runs in the worktree, and Claude Code resolves project
     * settings from the tree it is started in. It is kept only so a refusal can
     * name the file the operator is thinking of (`strayProjectSettingsModel`),
     * because that file is gitignored and a fresh worktree never carries it.
     */
    repoRoot?: string;
    metadataPersisted: boolean;
    modelOverride?: string;
    thinkingOverride?: string;
    /** Composed turn-1 positional body (sp prefix + user body). Empty = skills-only prime. */
    turn1Body: string;
    explicitSkillPaths?: string[];
    passthrough?: string[];
    /** The operator's `--role` value, for identity resolution (CORE-2528). */
    requestedRole?: string;
    newSession?: boolean;
    parent?: string;
    child?: boolean;
    reuse?: boolean;
    json?: boolean;
    /** Open as a detached window in the caller's tmux session. */
    window?: boolean;
    windowName?: string;
    pane?: string;
    workers?: boolean;
    session?: string;
    layout?: string;
    /** CORE-2843: whether an interactive targeted launch may switch the client. */
    follow?: boolean;
    /** True when the launch carries an initial user prompt (--prompt, or --issue with --role). */
    hasInitialPrompt?: boolean;
    /** CORE-2726: dispatcher-identity probing seam, forwarded from WorktreeSessionOptions. */
    dispatcherDeps?: DispatcherIdentityDeps;
    /** CORE-2831: explicit dispatcher participant (`--dispatcher`); absent means the caller's own SUBSTRATE_HOLDER. */
    dispatcherParticipant?: string;
    /** CORE-2775: the dispatcher restored from the worktree's binding (fresh session); absent for a first launch. */
    restoredDispatcher?: Record<string, string>;
    placement?: ResolvedPlacement;
    /** CORE-2792 review gap 2: the environment the identity resolver reads; see WorktreeSessionOptions.identityEnv. */
    identityEnv?: NodeJS.ProcessEnv;
} & (
    | {
        mode: 'role';
        role: ResolvedRole;
        /** The name the operator typed: resolved through the role map for identity. */
        requestedRole?: string;
        /** render-task metadata for telemetry only (turn1Body owns the actual body). */
        renderedTask?: RenderedRoleTask;
        /** SPECIALISTS-4542: an explicit model replaced a table pick; journaled once the seat exists. */
        scrutinyDecision?: LaunchDecision;
    }
    | { mode: 'bare' }
);

/**
 * The identity role a launch's requested name belongs to (placement v2): `pr-reviewer` is a
 * reviewer, so one `placement.reviewer` rule covers its family while `placement.pr-reviewer`
 * still wins for that one specialist. An unmapped name has no kind, and only its own rule
 * applies (CORE-2528 fails closed).
 */
function placementRoleKind(args: { mode: string; requestedRole?: string; role?: { name: string } }): string | undefined {
    if (args.mode !== 'role') return undefined;
    const name = args.requestedRole ?? args.role?.name;
    if (!name) return undefined;
    return resolveAgentRole(name, loadRoleMap()) ?? undefined;
}

/**
 * State the launch-config rules this launch ignored (placement v2). A bad rule is named and
 * skipped rather than failing every launch of every role, so the operator must still see which
 * line of the file no longer applies.
 */
export function announcePlacementWarnings(warnings: LaunchConfigWarning[] | undefined): void {
    for (const warning of warnings ?? []) process.stderr.write(`warning: ${warning.message}\n`);
}

async function launchTmuxSession(args: TmuxLaunchArgs): Promise<never> {
    const {
        runtime, runtimeExecutable, sessionDisplayName, sessionSlug, issue, attach, worktreePath, branchName, metadataPersisted, modelOverride, thinkingOverride, turn1Body, explicitSkillPaths = [], passthrough,
        newSession, parent, child, reuse, json: structuredOutput = false, window = false, windowName, pane, workers, session, layout, follow, hasInitialPrompt = false,
    } = args;

    const insideTmux = Boolean(process.env.TMUX);
    const layoutError = invalidLayoutMessage(layout);
    if (layoutError) {
        emitLaunchRefusal({ structured: structuredOutput, runtime, reasonCode: 'invalid_layout', summary: layoutError });
        console.error(kleur.red(`\n  ✗ ${layoutError}\n`));
        process.exit(1);
    }
    const placement = args.placement ?? resolvePlacement({ role: args.mode === 'role' ? args.requestedRole ?? args.role.name : undefined, roleKind: placementRoleKind(args), pane, workers, window, windowName, session, layout, follow, newSession, insideTmux });
    announcePlacementWarnings(placement.warnings);
    // The socket the placement decided on (CORE-2802 review): every tmux call for this seat
    // uses it — the create verb, the pane options, the identity publish and the cleanup.
    const seatSocket = placement.socketArgs;
    const placementKind: PlacementKind = placement.kind;
    const placementWindow = placementKind === 'window' || placementKind === 'named-window' || placementKind === 'workers';
    const placementTargeted = placementKind === 'pane' || placementKind === 'same-window' || placementKind === 'named-window' || placementKind === 'workers';
    const effectiveWindow = window || placementWindow;
    let runtimeBuffer: string | null = null;
    let windowPaneId = '';
    // CORE-2827: set only after this launch created the session, so a cleanup never
    // kills a session of the same name that the launch did not create.
    let createdSessionName = '';
    // An unbound `kill-session -t <name>` on a seat created on a private server would kill
    // a same-named session on the default one, so cleanup states the socket too.
    const seatTmux = (argv: string[]): void => {
        spawnSync('tmux', [...seatSocket, ...argv], { stdio: 'ignore' });
    };
    const discardLaunch = (): void => {
        if (!effectiveWindow && !placementTargeted) {
            if (createdSessionName) seatTmux(['kill-session', '-t', `=${createdSessionName}`]);
            return;
        }
        if (windowPaneId) seatTmux(['kill-pane', '-t', windowPaneId]);
    };
    // Set the moment the pane holds the runtime; from then on the signal handler exits but
    // destroys nothing (CORE-2827 review: a Ctrl-C on the launcher must not remove the tree
    // the runtime is working in).
    let runtimeLive = false;
    /**
     * CORE-2827 review: the rollback says what it took back. A silent cleanup left the
     * operator to guess whether a worktree, a branch or a running process was still there.
     */
    const announceRollback = (actions: string[]): void => {
        if (!actions.length) return;
        process.stderr.write(kleur.yellow(`\n  ↩ rolled back: ${actions.join('; ')}\n`));
    };
    /**
     * CORE-2827: take back everything this launch created. A failed placement used to leave
     * a running pane, the worktree and the branch behind, so the next launch of that name
     * collided with the leftovers. The pane is killed on the launch's own socket, and the
     * worktree and branch go only when this invocation created them (SEC-FINAL-01 and the
     * CORE-2827 constraint: a reused tree may hold work this launch did not create).
     */
    const rollbackLaunch = (): string[] => {
        const actions: string[] = [];
        if (!effectiveWindow && !placementTargeted) {
            if (createdSessionName) actions.push(`killed session ${createdSessionName}`);
        } else if (windowPaneId) {
            actions.push(`killed pane ${windowPaneId}`);
        }
        discardLaunch();
        if (args.worktreeCreatedByLauncher && args.repoRoot) {
            const outcome = rollbackLauncherWorktree(
                args.repoRoot, worktreePath, branchName, Boolean(args.branchCreatedByLauncher),
            );
            if (outcome === 'refused-live') {
                actions.push(`kept worktree ${worktreePath} and branch ${branchName} (a live holder is using it)`);
            } else if (outcome === 'failed') {
                actions.push(`could not remove worktree ${worktreePath}, so branch ${branchName} may remain`);
            } else {
                actions.push(args.branchCreatedByLauncher
                    ? `removed worktree ${worktreePath} and branch ${branchName}`
                    : `removed worktree ${worktreePath} and kept branch ${branchName}, which existed before this launch`);
            }
        }
        announceRollback(actions);
        return actions;
    };
    // Only the provisioning window rolls back on a signal: disarmSignals removes the
    // handlers the moment the pane holds the runtime, so a later interrupt reaches the
    // runtime instead of a rollback (CORE-2827 review), and no listener outlives the launch.
    const disarmSignals = (): void => {
        process.off('SIGINT', cleanupOnSignal);
        process.off('SIGTERM', cleanupOnSignal);
        process.off('SIGHUP', cleanupOnSignal);
    };
    const cleanupOnSignal = (): void => {
        if (!runtimeLive) {
            if (runtimeBuffer) deleteRuntimeBuffer(runtimeBuffer, seatSocket);
            rollbackLaunch();
        }
        process.exit(1);
    };
    process.once('SIGINT', cleanupOnSignal);
    process.once('SIGTERM', cleanupOnSignal);
    process.once('SIGHUP', cleanupOnSignal);

    // CORE-2827 review: one rollback site for the whole provisioning body. Every failure in
    // this window throws a ProvisioningRefusal, which unwinds here and takes back whatever
    // the launch created; `process.exit` would skip a `finally`, so the exits became throws.
    // The body keeps its indentation so the diff shows only what changed.
    try {

    // Current-pane mode: inside $TMUX with no explicit --new-session. This is
    // the new default — matches operator intent "if i'm in tmux and want a
    // role, launch it in this pane and that's that." Outside $TMUX the only
    // sensible thing is still `tmux new-session`, so mode collapses to
    // new-session there regardless of --new-session. xtmux-1lb.5.1.
    const currentPaneMode = insideTmux && !newSession && !effectiveWindow && !placementTargeted && placementKind === 'current' && (args.mode === 'role' || attach);

    // A role launch with --no-attach never reaches current-pane mode: launchWorktreeSession
    // refuses it before provisioning (docs/xt-pi-role.md:75), and current-pane mode also
    // requires attachment. So currentPaneMode implies attachment here.

    // Resolve parent session id. Precedence: --parent wins over --child
    // wins over auto (current session).
    let parentSessionId: string;
    if (args.parentSessionIdResolved) {
        // CORE-2827 review: launchWorktreeSession validated --parent before provisioning.
        parentSessionId = args.parentSessionIdResolved;
    } else if (parent) {
        const resolved = resolveParentSession(parent, placement.socketArgs);
        if (!resolved) throw new ProvisioningRefusal(`--parent '${parent}': tmux session not found`);
        parentSessionId = resolved;
    } else if (child) {
        // Explicit form of the auto-behavior. Kept as an opt-in so a future
        // default flip (to 'no auto-parent') doesn't break scripts.
        parentSessionId = currentTmuxSessionId();
    } else {
        parentSessionId = currentTmuxSessionId();
    }

    // Fileless transport within a trusted same-user control plane. Current-pane
    // mode passes argv directly; the role new-session path uses a transient
    // tmux buffer to keep a 50-1000KB system prompt off the command line.
    // Prompts/beads are not credential storage, and same-server tmux peers are
    // trusted to inspect or control the session.

    const planCommon = {
        runtime, sessionDisplayName, issue, parentSessionId, worktreePath, branchName,
        turn1Body, modelOverride, thinkingOverride, explicitSkillPaths, passthrough,
        // Filesystem-dependent, so it is resolved here and handed to the plan
        // builders rather than probed inside them. XTRM-249.
        channels: runtime === 'claude' && specialistsPluginInstalled(),
    };
    const plan = args.mode === 'role'
        ? buildRoleTmuxPlan({ ...planCommon, role: args.role })
        : buildBareTmuxPlan({ ...planCommon, sessionSlug });
    const runtimeCmdString = [runtimeExecutable, ...plan.runtimeArgs].map(shellQuote).join(' ');

    // XTRM-970: the launched seat must be able to say which model it runs, under
    // the one name the reviewer cross-check reads (XTRM-962). Resolved here, from
    // the argv the runtime is about to receive, so both transports below export
    // the same value.
    //
    // CORE-2760: this runs after the worktree exists, so the refusal takes the
    // worktree and the branch it created with it. The comment here used to claim
    // the refusal came "before any worktree work is done", which was false: every
    // misconfigured launch left a worktree and an xt/<name> branch behind, and the
    // branch then collided with the next launch of that window. Resolving earlier
    // is not the fix either — the model is read from the directory the seat runs
    // in (CORE-2761), so a reused worktree's own settings file is unreadable until
    // the worktree exists.
    const modelEnv = launcherModelResolution(runtime, plan.runtimeArgs, {
        worktreePath,
        mainRepoRoot: args.repoRoot,
        env: process.env,
        refuse: refuseModelAfterRollback({
            mainRepoRoot: args.repoRoot ?? process.cwd(),
            worktreePath,
            branchName,
            branchCreatedByLauncher: args.branchCreatedByLauncher ?? false,
        }, { structured: structuredOutput, runtime, placement: outcomePlacement(placementKind) }),
    });
    // CORE-2792 review (item 2): in current-pane mode the runtime inherits this
    // object, so `process.env` is the spawn base. `xt attach` hands the launcher a
    // stripped identityEnv (no attacher XTRM_ROLE, GIT_CONFIG_*, pane, dispatcher or
    // supervisor keys); deriving the base from it means the attacher's identity
    // cannot reach the worker even when the worker's role has no App of its own,
    // which is the case identityEnv alone did not cover.
    const launchEnv = stripInheritedLaunchEnv(args.identityEnv ?? process.env);

    // CORE-2390: who dispatched this worker and its Substrate participant name.
    // CORE-2728: the same resolution is persisted on the launch binding, so
    // `xt attach` can restore the ORIGINAL dispatcher later.
    const dispatcher = buildDispatcherEnvWithResolution(sessionSlug, {
        ...args.dispatcherDeps,
        dispatcherParticipant: args.dispatcherParticipant ?? args.dispatcherDeps?.dispatcherParticipant,
        env: args.dispatcherDeps?.env ?? args.identityEnv,
        gitEmail: resolveGitEmail({ cwd: worktreePath }),
        agentName: path.basename(worktreePath),
    });
    // CORE-2775: a fresh session in an existing worktree keeps its ORIGINAL dispatcher
    // (the worktree's binding), never the caller's, and writes no second binding.
    const dispatcherEnv = args.restoredDispatcher
        ? withRestoredDispatcher(dispatcher.env, args.restoredDispatcher)
        : dispatcher.env;
    // CORE-2801: one parent source. `@agent_parent_session` (resolved above, honouring
    // --parent) is authoritative; the exported XTRM_PARENT_SESSION_ID carries the same value.
    if (!parent && dispatcherEnv[XTRM_PARENT_SESSION_ID_VAR]) {
        // No explicit --parent: the dispatcher's own pane names its session, and the option follows it.
        parentSessionId = dispatcherEnv[XTRM_PARENT_SESSION_ID_VAR]!;
        const entry = plan.paneOptions.find(option => option.key === '@agent_parent_session');
        if (entry) entry.value = parentSessionId;
    } else if (/^\$\d+$/.test(parentSessionId)) {
        dispatcherEnv[XTRM_PARENT_SESSION_ID_VAR] = parentSessionId;
    }
    // CORE-2802: without $TMUX the launcher cannot ask tmux for its own session, but the
    // placement rule resolved the caller's session from its identity (its pane id, or the
    // identity the launcher exported). That session is this launch's parent: the caller
    // works inside it, on another pane or in another window of the same server.
    // CORE-2826: a pane target can now name that session by name (`--pane <session>:<window>`)
    // and a `--window --session <name>` names it the same way, so the name is resolved to the
    // id the option records. Empty when the server does not answer for it: never invented.
    if (!parent && !/^\$\d+$/.test(parentSessionId) && placement.session) {
        const placementParentSessionId = /^\$\d+$/.test(placement.session)
            ? placement.session
            : resolveTmuxSessionIdentity(placement.session, placement.socketArgs)?.sessionId ?? '';
        if (placementParentSessionId) {
            parentSessionId = placementParentSessionId;
            const entry = plan.paneOptions.find(option => option.key === '@agent_parent_session');
            if (entry) entry.value = parentSessionId;
            dispatcherEnv[XTRM_PARENT_SESSION_ID_VAR] = parentSessionId;
        }
    }
    plan.paneOptions.push(...relationshipPaneOptions({ holder: sessionSlug, dispatcherEnv, parentWindow: placement.callerWindowId }));
    const agentEnv = buildAgentEnv(plan.paneOptions);
    if (issue && !args.restoredDispatcher) {
        // Before the runtime starts, so the binding precedes the work. A failed or
        // old sb is one warning; the launch itself never fails on it.
        const dispatchStartedMs = Date.now();
        const recorded = recordDispatcherBinding({
            ref: issue,
            resolution: dispatcher.resolution,
            workspace: worktreePath,
        });
        if (recorded.warning) process.stderr.write(recorded.warning);
        if (recorded.written) {
            // CORE-2740 F2: remember WHICH binding this launch wrote, so `xt attach`
            // restores this worker's dispatcher, not the newest binding on the
            // Issue. Fail-soft: without the id attach falls back to the binding
            // made in this worktree, which still cannot name a foreign one.
            const bindingId = findLaunchBindingId(issue, {
                workspace: worktreePath,
                sinceMs: dispatchStartedMs,
                participant: dispatcher.resolution.participant,
            });
            if (bindingId) writeSessionBindingId(worktreePath, bindingId);
        }
    }
    // CORE-2528: role App identity for every tmux `-e` env (see resolveLaunchIdentity).
    const launchIdentity = resolveLaunchIdentity({ holder: sessionSlug, roleName: args.requestedRole, cwd: worktreePath, forwardInherited: true, env: args.identityEnv });
    // CORE-2792: every @agent_* pane option dies with the pane (power loss, a
    // reopened terminal), which left `xt attach` with nothing to restore. The
    // worktree record outlives the pane, so the launch identity is persisted
    // there from the same pane-option values the launch actually writes.
    const launchedOption = (key: string): string | undefined =>
        plan.paneOptions.find(option => option.key === key)?.value;
    writeSessionLaunch(worktreePath, runtime, {
        role: launchedOption('@agent_role'),
        requestedRole: args.mode === 'role' ? args.requestedRole : undefined,
        task: launchedOption('@agent_task'),
        worktree: launchedOption('@agent_worktree'),
        branch: launchedOption('@agent_branch'),
        parentSession: launchedOption('@agent_parent_session'),
        sessionName: plan.sessionName,
        displayName: sessionDisplayName,
        // Only what the operator asked for: a role default is re-derived from the
        // role name, so recording it would freeze a value that may change.
        model: modelOverride,
        thinking: thinkingOverride,
        skills: explicitSkillPaths,
    });
    // CORE-2454: first-turn hold signal — only Pi, only with an initial prompt.
    const initialPromptEnv = piInitialPromptEnv(runtime, hasInitialPrompt);

    if (currentPaneMode) {
        // XTRM-252.4: the current session is the launched session here, so
        // both id and name are known pre-spawn and ride the spawn env next
        // to the agent metadata. Unknown stays absent (never fabricated).
        const sessionEnv = buildSessionIdentityEnv(resolveCurrentTmuxSessionIdentity());
        // Resolve the current pane id (the pane the launcher was invoked
        // from). All @agent_* pane options get written here; pi then runs
        // in this same pane with stdio inherited. CORE-2816: from $TMUX_PANE
        // only — an untargeted query answers with tmux's default target.
        const paneId = callerPaneId();
        if (!paneId) throw new ProvisioningRefusal('Could not resolve current pane id');

        const previousInstanceId = issue
            ? (spawnSync('tmux', ['show-options', '-p', '-t', paneId, '-qv', '@agent_instance_id'], {
                encoding: 'utf8', stdio: 'pipe',
            }).stdout ?? '').trim()
            : '';
        applyPaneOptions(paneId, plan.paneOptions, undefined, { mainRoot: args.repoRoot });

        // CORE-2827 review: this pane is the launch's seat and the runtime takes it over from
        // here, so a Ctrl-C must reach the runtime instead of removing the worktree and branch
        // the agent is working in. Both spawns below are covered by this.
        runtimeLive = true;
        disarmSignals();

        if (args.mode === 'role') {
            if (args.scrutinyDecision) recordLaunchDecision(args.scrutinyDecision, args.repoRoot ?? worktreePath);
            emitAgentRoleLaunched({
                pane: paneId,
                session: currentTmuxSessionId(),
                bead: issue ?? '',
                role: args.role.name,
                parent: parentSessionId,
                worktree: worktreePath,
                branch: branchName,
                task_prompt_renderer: args.renderedTask ? 'success' : 'not_requested',
                task_prompt_hash: args.renderedTask?.promptHash ?? '',
                task_prompt_components: args.renderedTask ? JSON.stringify(args.renderedTask.components) : '',
            });
        }

        if (!issue) {
            const runtimeResult = spawnSync(runtimeExecutable, plan.runtimeArgs, {
                cwd: worktreePath,
                stdio: 'inherit',
                env: { ...launchEnv, ...modelEnv, ...claudeMcpEnv(runtime), ...agentEnv, ...sessionEnv, ...dispatcherEnv, ...launchIdentity.env, ...initialPromptEnv, PWD: worktreePath },
            });
            process.exit(runtimeResult.status ?? 0);
        }

        // Before spawn, not after: the runtime's agent.ready fires once, and a
        // watermark taken later could reject it. See AssignIssueOptions.readyAfterMs.
        const readyAfterMs = Date.now();
        const runtimeProcess = spawn(runtimeExecutable, plan.runtimeArgs, {
            cwd: worktreePath,
            stdio: 'inherit',
            env: { ...launchEnv, ...modelEnv, ...claudeMcpEnv(runtime), ...agentEnv, ...sessionEnv, ...dispatcherEnv, ...launchIdentity.env, ...initialPromptEnv, PWD: worktreePath },
        });
        const runtimeExit = new Promise<number>((resolve) => {
            runtimeProcess.once('error', () => resolve(1));
            runtimeProcess.once('exit', code => resolve(code ?? 1));
        });
        await assignIssueToRuntime(issue, runtime, paneId, worktreePath, { previousInstanceId, readyAfterMs });
        process.exit(await runtimeExit);
    }

    // New-session path (default outside $TMUX, or --new-session inside).
    // On session-name collision two operator-friendly outcomes replace the
    // pre-xtmux-1lb.6 hard-refuse:
    //   --reuse         attach to the existing session (no new worktree work)
    //   default         auto-suffix `-<hex>` and create a fresh sibling
    // The worktree naming already generates unique hex suffixes; session
    // naming now mirrors that so `xt pi --role X` twice in a row does the
    // sane thing.
    const sessionExists = (name: string): boolean => {
        const r = spawnSync('tmux', [...seatSocket, 'has-session', '-t', `=${name}`], { stdio: 'pipe' });
        return r.status === 0;
    };
    // --window opens inside the caller's session, so there is no session name
    // to collide with; tmux allows duplicate window names. CORE-2390.
    if (!window && sessionExists(plan.sessionName)) {
        if (reuse) {
            // Attach to the existing session (or --no-attach: print its
            // first-pane coordinates). Do NOT emit agent.role.launched —
            // the session isn't ours and metadata isn't guaranteed.
            const paneQuery = spawnSync('tmux', [
                ...seatSocket, 'list-panes', '-t', plan.sessionName, '-F', '#{pane_id}',
            ], { stdio: 'pipe', encoding: 'utf8' });
            const existingPane = (paneQuery.stdout ?? '').trim().split('\n')[0] ?? '';
            if (!attach) {
                process.stdout.write(`${plan.sessionName}:${existingPane}\n`);
                process.exit(0);
            }
            const attachCmd = chooseAttachCommand(plan.sessionName, insideTmux);
            const attachResult = spawnSync('tmux', [...seatSocket, ...attachCmd], { stdio: 'inherit' });
            process.exit(attachResult.status ?? 0);
        }
        // Auto-suffix. Try a handful of random slugs — collisions on
        // 4-hex-char slugs are astronomically unlikely, but bail loudly if
        // the operator has genuinely tens of sessions all sharing a prefix.
        let suffixed = plan.sessionName;
        let found = false;
        for (let i = 0; i < 10; i++) {
            const candidate = `${plan.sessionName}-${randomSlug(4)}`;
            if (!sessionExists(candidate)) {
                suffixed = candidate;
                found = true;
                break;
            }
        }
        if (!found) {
            throw new ProvisioningRefusal(
                `Could not find a free session name variant for '${plan.sessionName}' — kill some or pass --reuse`,
            );
        }
        plan.sessionName = suffixed;
    }

    // Pass XTMUX_AGENT_* plus the stable XTRM session identity through to
    // the new session's environment via -e so scripts/agent-state.sh
    // (running inside the new pane) can pick them up. The session name is
    // launcher-computed hence known pre-spawn; the server-assigned session
    // id is resolved post-creation and published via set-environment below
    // (plus the role payload, which is handed over after creation too).
    // A --window worker lives in the caller's session, so it carries that
    // session's observed identity instead of a launcher-computed name.
    const identitySession = placement.kind === 'pane' && placement.target
        ? (placement.target.includes(':') ? placement.target.split(':', 1)[0] : undefined)
        : placement.session;
    const targetSessionIdentity = placement.kind === 'pane' && placement.target
        ? resolveTmuxSessionIdentity(placement.target, placement.socketArgs)
        : identitySession
            ? resolveTmuxSessionIdentity(identitySession, placement.socketArgs)
            : null;
    const windowIdentity = (effectiveWindow || placement.kind === 'pane')
        ? targetSessionIdentity ?? resolveCurrentTmuxSessionIdentity()
        : null;
    // CORE-2802 review: the recorded socket is the one the placement was decided on, so a
    // stale path that was dropped is not recorded back into the seat's identity.
    const launchSocket = placement.socketArgs[1];
    const newSessionIdentityEnv = windowIdentity
        ? buildSessionIdentityEnv({ ...windowIdentity, socket: launchSocket })
        : buildSessionIdentityEnv({ sessionName: plan.sessionName, socket: launchSocket });
    // One merged record is the single source of truth for the pane environment:
    // every entry becomes `-e`, and (CORE-2727) the D7 unset list is computed from
    // this same record, so a key that IS exported can never also be `env -u`-ed.
    const paneEnv: Record<string, string> = {
        ...agentEnv,
        ...newSessionIdentityEnv,
        ...claudeMcpEnv(runtime),
        ...dispatcherEnv,
        ...launchIdentity.env,
        ...initialPromptEnv,
        // A tmux session started by `new-session` inherits the tmux SERVER's
        // environment, not this process's, so exported launch context never
        // reached the launched runtime. See LAUNCH_FORWARDED_ENV.
        ...forwardedLaunchEnv(),
        // XTRM-970: the model this seat runs, after everything that could carry a
        // stale one from the server's environment.
        ...modelEnv,
        // CORE-2524.4: the server's PATH need not hold the gh shim directory, so
        // the pane gets the launcher's PATH with the shim directory first. Without
        // this, a launched review posts as the operator instead of the App.
        PATH: panePath(),
        // CORE-2816: the runtime inherits this process's environment through
        // tmux, and this process was started from the caller's directory. A
        // stale PWD is what made the agent-host extension label panes with the
        // caller's cwd; it is also what any PWD-reading tool would act on.
        PWD: worktreePath,
    };
    const envArgs: string[] = [];
    for (const [k, v] of Object.entries(paneEnv)) envArgs.push('-e', `${k}=${v}`);

    // Transport. The buffered handshake exists so a 50-1000KB role system
    // prompt never has to fit on a command line: tmux starts a consumer
    // wrapper, we hand it the payload through a transient buffer, and it
    // execs the runtime. A bare launch has no system prompt at all and its
    // turn-1 body is already bounded by the 50KB literal ceiling
    // (checkByteCeiling source:'prompt') — the very constant tmux's own
    // command-length limit motivated. So bare hands tmux the shell-quoted
    // command line directly, exactly as current-pane mode already hands argv
    // to spawnSync, and skips four sync-points and a wrapper subprocess.
    // xtrm-3xgs5.

    const failNewSession = (stderr: string): never => {
        const verb = createArgs[0] === 'new-session' ? 'tmux new-session failed' : 'tmux placement failed';
        throw new ProvisioningRefusal(`${verb}: ${stderr || 'unknown error'}`);
    };
    // Same transport either way; only the tmux verb and target differ.
    const targetSession = placement.session || currentTmuxSessionId() || plan.sessionName;
    const createArgs = placementCreateArgs(placement, {
        targetSession,
        windowName: windowName ?? plan.sessionName,
        worktreePath,
        newSessionName: plan.sessionName,
    });
    const createdSessionId = (): string | null => (effectiveWindow || placementTargeted
        ? null
        : resolveTmuxSessionId(plan.sessionName, argv => {
            const result = spawnSync('tmux', [...seatSocket, ...argv], { encoding: 'utf8', stdio: 'pipe' });
            return { status: result.status, stdout: String(result.stdout ?? '') };
        }));

    // CORE-2826: the session a targeted create lands in, in server id form, so the
    // post-create check can tell "the pane exists where it was asked" from "some pane exists".
    const expectedPlacementSessionId = (effectiveWindow || placementTargeted)
        ? windowIdentity?.sessionId ?? null
        : null;
    /**
     * CORE-2826: `new-window` and `split-window` run their `after-*` hooks after the pane
     * exists, and a failing hook becomes the verb's exit status. The operator's global
     * `refresh-client -S` hook needs a client, which a non-interactive launch has none of, so
     * a correctly placed pane came back as `no current client`. The pane is the postcondition
     * that matters: accept the create only when the printed pane exists on this seat's server
     * inside the session the placement resolved.
     */
    const placedPaneExists = (candidate: string): boolean => {
        if (!/^%\d+$/.test(candidate)) return false;
        const identity = resolveTmuxSessionIdentity(candidate, seatSocket);
        if (!identity) return false;
        return !expectedPlacementSessionId || identity.sessionId === expectedPlacementSessionId;
    };
    const noteHookOnlyFailure = (status: number | null, stderr: string | undefined, candidate: string): string => {
        if (status === 0 || !candidate) return '';
        const reason = (stderr ?? '').trim() || `exit ${status ?? 'unknown'}`;
        process.stderr.write(`warning: tmux reported '${reason}' after creating ${candidate}; the pane is at the requested target, so the launch continues\n`);
        return `tmux reported '${reason}' after creating ${candidate}`;
    };
    // Set when a create was tolerated after reporting a failure, so the structured outcome
    // carries it too and no reader depends on a warning stream (CORE-2826 review).
    let createHookWarning = '';

    // Before the pane exists, so it strictly precedes any runtime start on either
    // transport. See AssignIssueOptions.readyAfterMs.
    const readyAfterMs = Date.now();

    if (args.mode === 'bare') {
        const newSess = spawnSync('tmux', [...createArgs, ...envArgs, withPaneUnsets(runtimeCmdString, paneEnv)], { stdio: 'pipe', encoding: 'utf8' });
        const placedPane = (effectiveWindow || placementTargeted) ? createdPaneId(newSess.stdout) : '';
        if (newSess.status !== 0 && !placedPaneExists(placedPane)) failNewSession((newSess.stderr ?? '').trim());
        createHookWarning = noteHookOnlyFailure(newSess.status, newSess.stderr, placedPane);
        if (effectiveWindow || placementTargeted) windowPaneId = placedPane;
        else createdSessionName = plan.sessionName;
        // CORE-2827 review: the runtime is live in its pane from here, so the signal rollback
        // window is over and the handlers go.
        runtimeLive = true;
        disarmSignals();
        // Server-assigned id, now knowable: publish it onto the session
        // environment so in-session readers observe the same identity the
        // launcher holds. Absent when tmux cannot answer — never invented.
        const bareSessionId = createdSessionId();
        if (bareSessionId) {
            spawnSync('tmux', [...seatSocket, 'set-environment', '-t', plan.sessionName, XTRM_SESSION_ID_VAR, bareSessionId], { stdio: 'pipe' });
        }
    } else {
        runtimeBuffer = createRuntimeBufferName();
        const newSess = spawnSync('tmux', [...createArgs, ...envArgs, withPaneUnsets(buildBufferedRuntimeCommand(runtimeBuffer), paneEnv)], {
            stdio: 'pipe', encoding: 'utf8',
        });
        const placedPane = (effectiveWindow || placementTargeted) ? createdPaneId(newSess.stdout) : '';
        if (newSess.status !== 0 && !placedPaneExists(placedPane)) failNewSession((newSess.stderr ?? '').trim());
        createHookWarning = noteHookOnlyFailure(newSess.status, newSess.stderr, placedPane);
        if (effectiveWindow || placementTargeted) windowPaneId = placedPane;
        else createdSessionName = plan.sessionName;
        // CORE-2827 review: the pane now holds the consumer that execs the runtime, so the
        // signal rollback window ends here and a Ctrl-C cannot remove the tree under it.
        runtimeLive = true;
        disarmSignals();

        const consumerReady = spawnSync('tmux', [...seatSocket, 'wait-for', `${runtimeBuffer}-consumer-ready`], {
            stdio: 'pipe',
            encoding: 'utf8',
            timeout: TMUX_CONSUMER_READY_TIMEOUT_MS,
            killSignal: 'SIGTERM',
        });
        if (consumerReady.status !== 0) {
            const stderr = (consumerReady.stderr ?? consumerReady.error?.message ?? '').trim() || 'consumer readiness timed out';
            throw new ProvisioningRefusal(`tmux prompt consumer failed to become ready: ${stderr}`);
        }

        // Same post-creation publication as the bare path; the payload is
        // handed over after the session exists, so the consumer execs the
        // runtime with the full identity already in its process env.
        const roleSessionId = createdSessionId();
        if (roleSessionId) {
            spawnSync('tmux', [...seatSocket, 'set-environment', '-t', plan.sessionName, XTRM_SESSION_ID_VAR, roleSessionId], { stdio: 'pipe' });
        }
        const bufferedPayload = JSON.stringify({
            runtimeCmd: runtimeExecutable,
            runtimeArgs: plan.runtimeArgs,
            sessionEnv: windowIdentity
                ? buildSessionIdentityEnv(windowIdentity)
                : buildSessionIdentityEnv({ sessionId: roleSessionId, sessionName: plan.sessionName }),
        });
        const loaded = spawnSync('tmux', [...seatSocket, 'load-buffer', '-b', runtimeBuffer, '-'], {
            input: bufferedPayload,
            stdio: ['pipe', 'pipe', 'pipe'],
            encoding: 'utf8',
        });
        const signaled = loaded.status === 0
            ? spawnSync('tmux', [...seatSocket, 'wait-for', '-S', `${runtimeBuffer}-ready`], { stdio: 'pipe', encoding: 'utf8' })
            : null;
        if (loaded.status !== 0 || signaled?.status !== 0) {
            const stderr = ((loaded.stderr ?? signaled?.stderr) as string | undefined)?.trim() || 'unknown error';
            throw new ProvisioningRefusal(`tmux prompt transport failed: ${stderr}`);
        }
    }

    const paneId = effectiveWindow || placementTargeted
        ? windowPaneId
        : (spawnSync('tmux', [...seatSocket, 'list-panes', '-t', plan.sessionName, '-F', '#{pane_id}'], {
            stdio: 'pipe', encoding: 'utf8',
        }).stdout ?? '').trim().split('\n')[0] ?? '';
    if (!paneId) throw new ProvisioningRefusal('Could not resolve pane id for new session');

    applyPaneOptions(paneId, plan.paneOptions, (command, argv) => spawnSync(command, [...seatSocket, ...argv], { stdio: 'pipe' }));
    if (effectiveWindow || placementTargeted) {
        spawnSync('tmux', [...seatSocket, 'select-pane', '-t', paneId, '-T', sessionDisplayName], { stdio: 'pipe' });
    }
    if (issue) await assignIssueToRuntime(issue, runtime, paneId, worktreePath, { readyAfterMs });

    // CORE-2836: a targeted placement creates no session of its own, so plan.sessionName
    // names a session this launch never made. The pane is the postcondition and it names the
    // session it landed in; read that back once, for the event and the JSON outcome alike.
    const placedIdentity = (effectiveWindow || placementTargeted)
        ? resolveTmuxSessionIdentity(paneId, seatSocket) ?? windowIdentity
        : null;
    const launchedSessionName = (effectiveWindow || placementTargeted)
        ? placedIdentity?.sessionName ?? placement.session ?? ''
        : plan.sessionName;

    if (args.mode === 'role') {
        if (args.scrutinyDecision) recordLaunchDecision(args.scrutinyDecision, args.repoRoot ?? worktreePath);
        emitAgentRoleLaunched({
            pane: paneId,
            session: launchedSessionName,
            bead: issue ?? '',
            role: args.role.name,
            parent: parentSessionId,
            worktree: worktreePath,
            branch: branchName,
            task_prompt_renderer: args.renderedTask ? 'success' : 'not_requested',
            task_prompt_hash: args.renderedTask?.promptHash ?? '',
            task_prompt_components: args.renderedTask ? JSON.stringify(args.renderedTask.components) : '',
        });
    }

    if (effectiveWindow || placementTargeted) {
        if (placement.layout) spawnSync('tmux', [...seatSocket, 'select-layout', '-t', paneId, placement.layout], { stdio: 'pipe' });
        if (structuredOutput) {
            // CORE-2826: this path answered only the shell line, so `--json` silently lost the
            // outcome — and the caller that most needs it (the app host) has no client and
            // always asks for JSON. `placedIdentity` was read back from the placed pane above,
            // so the session reported is the one that holds it, not a session never created.
            if (!paneId || !placedIdentity?.sessionName) {
                throw new ProvisioningRefusal('Could not resolve the placed pane and its session');
            }
            const outcome = buildDetachedLaunchOutcome({
                runtime,
                runtimeVersion: readRuntimeVersion(runtimeExecutable, worktreePath),
                sessionSlug,
                sessionName: placedIdentity.sessionName,
                tmuxSessionId: placedIdentity.sessionId ?? null,
                paneId,
                worktreePath,
                branchName,
                metadataPersisted,
                insideTmux,
                placement: placementKind === 'pane'
                    ? 'pane'
                    : (placementKind === 'workers' || placementKind === 'named-window') && placement.existingWindow ? 'pane' : 'window',
                // CORE-2826 review: a window placement's side effect names the window it
                // created; the pane stays in the identity block.
                windowId: placementKind === 'pane' || ((placementKind === 'workers' || placementKind === 'named-window') && placement.existingWindow)
                    ? null
                    : resolvePaneWindowId(paneId, seatSocket),
                hookWarning: createHookWarning || null,
            });
            process.stdout.write(`${JSON.stringify(outcome)}\n`);
            process.exit(0);
        }
        // One line, same shape as --no-attach: <caller session>:<pane_id>. CORE-2802: the
        // resolved session may be an id ($N), so the observed name is what the caller reads.
        const placedSession = windowIdentity?.sessionName ?? placement.session ?? windowIdentity?.sessionId ?? '';
        process.stdout.write(`${placedSession}:${paneId}\n`);
        // CORE-2843: an interactive targeted launch leaves the operator on the placed pane.
        // switch-client takes a session target, so the window and pane are selected after it.
        if (placedSession && shouldFollowPlacedPane({
            follow: placement.follow,
            attach,
            json: structuredOutput,
            insideTmux,
            stdoutIsTty: Boolean(process.stdout.isTTY),
            dispatched: dispatchedCaller(),
        })) {
            spawnSync('tmux', [...seatSocket, 'switch-client', '-t', placedSession], { stdio: 'pipe' });
            spawnSync('tmux', [...seatSocket, 'select-window', '-t', paneId], { stdio: 'pipe' });
            spawnSync('tmux', [...seatSocket, 'select-pane', '-t', paneId], { stdio: 'pipe' });
        }
        process.exit(0);
    }

    if (!attach) {
        // Detached output remains exactly one line: the released
        // session_name:pane_id text, or the opt-in versioned JSON object.
        if (structuredOutput) {
            const sessionIdResult = spawnSync('tmux', [
                ...seatSocket, 'list-sessions', '-F', LIVE_SESSION_LISTING_FORMAT,
            ], { stdio: 'pipe', encoding: 'utf8' });
            const sessionIdentity = parseLiveTmuxSessionListing(
                sessionIdResult.status,
                sessionIdResult.stdout ?? '',
                plan.sessionName,
            );
            if (!sessionIdentity.ok) throw new ProvisioningRefusal(sessionIdentity.error);
            const tmuxSessionId = sessionIdentity.sessionId;
            const runtimeVersion = readRuntimeVersion(runtimeExecutable, worktreePath);
            const outcome = buildDetachedLaunchOutcome({
                runtime,
                runtimeVersion,
                sessionSlug,
                sessionName: plan.sessionName,
                tmuxSessionId,
                paneId,
                worktreePath,
                branchName,
                metadataPersisted,
                insideTmux,
                hookWarning: createHookWarning || null,
            });
            process.stdout.write(`${JSON.stringify(outcome)}\n`);
        } else {
            process.stdout.write(`${placement.kind === 'session' ? plan.sessionName : placement.session ?? plan.sessionName}:${paneId}\n`);
        }
        process.exit(0);
    }

    const attachCmd = chooseAttachCommand(plan.sessionName, insideTmux);
    const attachResult = spawnSync('tmux', [...seatSocket, ...attachCmd], {
        stdio: 'inherit',
    });
    process.exit(attachResult.status ?? 0);
    } catch (error) {
        if (!(error instanceof ProvisioningRefusal)) {
            // An unexpected error after the runtime is live must not destroy the tree the
            // runtime is working in; before it is live, nothing else cleans up.
            if (!runtimeLive) rollbackLaunch();
            throw error;
        }
        if (runtimeBuffer) deleteRuntimeBuffer(runtimeBuffer, seatSocket);
        const rolledBack = rollbackLaunch();
        process.stderr.write(kleur.red(`\n  ✗ ${error.message}\n`));
        // CORE-2827 review: a rolled-back --json launch answers in the same contract as a
        // pre-provisioning refusal, and says what it took back.
        emitLaunchRefusal({
            structured: structuredOutput,
            runtime,
            reasonCode: 'launch_failed_after_provisioning',
            summary: `${error.message}; ${rolledBack.length
                ? `rolled back ${rolledBack.join('; ')}`
                : 'nothing to roll back'}`,
            placement: outcomePlacement(placementKind),
        });
        process.exit(1);
    }
}
