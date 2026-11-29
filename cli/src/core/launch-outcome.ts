import type { CommandOutcomeAction, CommandOutcomeV1 } from '@xtrm/contracts';
import { TMUX_FIELD_SEP, splitTmuxFields, tmuxField } from './tmux-format.js';

export type LaunchRuntime = 'pi' | 'claude' | 'codex';
export type LaunchPlacement = 'session' | 'window' | 'pane';

export interface DetachedLaunchOutcomeInput {
    runtime: 'pi' | 'claude';
    runtimeVersion: string | null;
    sessionSlug: string;
    sessionName: string;
    tmuxSessionId: string | null;
    paneId: string;
    worktreePath: string;
    branchName: string;
    metadataPersisted: boolean;
    insideTmux?: boolean;
    /**
     * CORE-2826: where the pane went. A placement into an existing session creates no
     * session, so the outcome must not claim one.
     */
    placement?: 'session' | 'window' | 'pane';
    /**
     * CORE-2826 review: a window placement's own id. The side effect names the window it
     * created, and the pane id stays in `identity.pane_id` where the pane belongs.
     */
    windowId?: string | null;
    /**
     * CORE-2826 review: tmux reported a failure after the pane existed, which the launch
     * tolerates. It is reported as a degraded side effect, not on stderr alone.
     */
    hookWarning?: string | null;
}

export function checkStructuredLaunchOptions(input: {
    json: boolean;
    attach: boolean;
    reuse: boolean;
    sessionSlug?: string;
    role?: boolean;
    insideTmux?: boolean;
    newSession?: boolean;
    /** CORE-2826: an explicit pane target makes a new session unnecessary. */
    targeted?: boolean;
}): { ok: true } | { ok: false; reasonCode: string; error: string } {
    if (!input.json) return { ok: true };
    if (input.attach) return { ok: false, reasonCode: 'json_requires_no_attach', error: '--json requires --no-attach' };
    if (input.reuse) return { ok: false, reasonCode: 'json_reuse_conflict', error: '--json cannot be combined with --reuse' };
    if (input.role && input.insideTmux && !input.newSession && !input.targeted) {
        return { ok: false, reasonCode: 'role_requires_new_session', error: '--no-attach requires --new-session for role launches inside tmux' };
    }
    if (input.sessionSlug !== undefined) {
        try {
            assertOutcomeString('sessionSlug', input.sessionSlug, 256);
        } catch (error) {
            return {
                ok: false,
                reasonCode: 'invalid_session_slug',
                error: error instanceof Error ? error.message : 'xtrm.command-outcome.v1: invalid sessionSlug',
            };
        }
    }
    return { ok: true };
}

export function checkStructuredLaunchPaths(input: {
    json: boolean;
    worktreePath: string;
    branchName: string;
}): { ok: true } | { ok: false; error: string } {
    if (!input.json) return { ok: true };
    try {
        assertOutcomeString('worktreePath', input.worktreePath, 4096);
        assertOutcomeString('branchName', input.branchName, 4096);
        return { ok: true };
    } catch (error) {
        return {
            ok: false,
            error: error instanceof Error ? error.message : 'xtrm.command-outcome.v1: invalid launch path',
        };
    }
}

function quoteArg(arg: string): string {
    if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg;
    return `'${arg.replaceAll("'", `'"'"'`)}'`;
}

export function renderOutcomeArgv(argv: readonly string[]): string {
    return argv.map(quoteArg).join(' ');
}

const CONTROL_CHARACTER = /[\u0000-\u001F\u007F]/;

function assertOutcomeString(label: string, value: string, maxLength: number): void {
    if (value.length === 0 || value.length > maxLength || CONTROL_CHARACTER.test(value)) {
        throw new Error(`xtrm.command-outcome.v1: invalid ${label}`);
    }
}

export function sanitizeRuntimeVersion(value: string): string | null {
    try {
        assertOutcomeString('runtimeVersion', value, 128);
        return value;
    } catch {
        return null;
    }
}

export function parseLiveTmuxSessionId(status: number | null, stdout: string):
    | { ok: true; sessionId: string }
    | { ok: false; error: string } {
    if (status !== 0) return { ok: false, error: 'detached tmux session is no longer live' };
    const sessionId = stdout.trim();
    return /^\$[0-9]+$/.test(sessionId)
        ? { ok: true, sessionId }
        : { ok: false, error: 'detached tmux session returned an invalid identity' };
}

/**
 * The tmux listing format for a live session's identity (CORE-2811).
 *
 * '|' and not a TAB: tmux rewrites a control character inside a format argument
 * to '_' under a non-UTF-8 locale (CORE-2802), so a tab-separated listing arrives
 * collapsed and the detached-output path reports a live session as gone. Both
 * fields are quoted because '|' is legal inside a session name, and a name is
 * compared for equality here: an unquoted name would either shift the id or be
 * read as a different session.
 */
export const LIVE_SESSION_LISTING_FORMAT = [tmuxField('session_name'), tmuxField('session_id')].join(TMUX_FIELD_SEP);

export function parseLiveTmuxSessionListing(
    status: number | null,
    stdout: string,
    expectedName: string,
): ReturnType<typeof parseLiveTmuxSessionId> {
    if (status !== 0) return { ok: false, error: 'detached tmux session is no longer live' };
    const matches = stdout.split(/\r?\n/).filter(Boolean).flatMap((line) => {
        // Exactly two fields, or the row is unreadable: a session name holding the
        // separator keeps its id in field two, and a shifted row is never an identity.
        const { fields, ok } = splitTmuxFields(line);
        if (!ok || fields.length !== 2 || fields[0] !== expectedName) return [];
        return [fields[1] as string];
    });
    if (matches.length === 0) return { ok: false, error: 'detached tmux session is no longer live' };
    if (matches.length !== 1) return { ok: false, error: 'detached tmux session returned an invalid identity' };
    return parseLiveTmuxSessionId(0, matches[0] ?? '');
}

function assertDetachedLaunchInput(input: DetachedLaunchOutcomeInput): void {
    if (input.runtimeVersion !== null) assertOutcomeString('runtimeVersion', input.runtimeVersion, 128);
    assertOutcomeString('sessionSlug', input.sessionSlug, 256);
    assertOutcomeString('sessionName', input.sessionName, 256);
    assertOutcomeString('worktreePath', input.worktreePath, 4096);
    assertOutcomeString('branchName', input.branchName, 4096);
    if (input.tmuxSessionId !== null && !/^\$[0-9]+$/.test(input.tmuxSessionId)) {
        throw new Error('xtrm.command-outcome.v1: invalid tmuxSessionId');
    }
    if (!/^%[0-9]+$/.test(input.paneId)) {
        throw new Error('xtrm.command-outcome.v1: invalid paneId');
    }
    if (input.windowId != null && !/^@[0-9]+$/.test(input.windowId)) {
        throw new Error('xtrm.command-outcome.v1: invalid windowId');
    }
}

export function action(
    kind: CommandOutcomeAction['kind'],
    argv: string[],
    cwd: string,
    why: string,
): CommandOutcomeAction {
    return {
        kind,
        required: false,
        argv,
        display: renderOutcomeArgv(argv),
        cwd,
        why,
    };
}

/**
 * The summary line for one placement (CORE-2826 review, finding 4). A lookup instead of a
 * nested ternary: each placement says what it created and what it does not assert.
 */
function placementSummary(placement: NonNullable<DetachedLaunchOutcomeInput['placement']>, persisted: boolean, runtime: string): string {
    if (placement === 'session') {
        return persisted
            ? `Detached ${runtime} session created; runtime readiness is not asserted.`
            : `Detached ${runtime} session created, but exact resume metadata was not persisted.`;
    }
    if (placement === 'window') return `Detached ${runtime} window created in the requested tmux session; runtime readiness is not asserted.`;
    return `Detached ${runtime} pane created at the requested tmux target; runtime readiness is not asserted.`;
}

/**
 * The id a placement's `tmux.<placement>.created` side effect names (CORE-2826 review,
 * finding 3): the session for a new session, the window for a new window, the pane for a
 * pane — the resource the verb created, not whichever id happened to be closest to hand.
 */
function placementTargetId(
    placement: NonNullable<DetachedLaunchOutcomeInput['placement']>,
    input: DetachedLaunchOutcomeInput,
): string | null {
    if (placement === 'session') return input.tmuxSessionId;
    if (placement === 'window') return input.windowId ?? input.paneId;
    return input.paneId;
}

/**
 * The mutation a placement performs. A window and a pane are different resources, so the kind
 * names the one the launch would have created (CORE-2826 review).
 */
function mutationKind(placement: 'session' | 'window' | 'pane'): string {
    if (placement === 'session') return 'interactive-session.created';
    if (placement === 'window') return 'interactive-session.window-created';
    return 'interactive-session.pane-placed';
}

/**
 * A launch refused before it created anything (CORE-2826 review). Only the fields a rejection
 * must state are filled: there is no runtime identity, no worktree and no side effect yet.
 */
export function buildRefusedLaunchOutcome(input: {
    runtime: LaunchRuntime;
    reasonCode: string;
    summary: string;
    placement?: LaunchPlacement;
}): CommandOutcomeV1 {
    assertOutcomeString('reasonCode', input.reasonCode, 64);
    // The schema caps the summary at 240 characters; a refusal states itself inside that.
    assertOutcomeString('summary', input.summary, 240);
    return {
        schema_version: 'xtrm.command-outcome.v1',
        status: 'rejected',
        reason_code: input.reasonCode,
        summary: input.summary,
        // The runtime that refused: nothing ran, so there is no version to report.
        runtime: { name: input.runtime, version: null },
        authoritative_mutation: {
            completed: false,
            kind: mutationKind(input.placement ?? 'session'),
        },
        side_effects: [],
        next_actions: [],
    };
}

/**
 * One-line refusal text for the outcome `summary`: the schema forbids control characters and
 * caps the field at 240 characters, while the human reason may be a multi-line git or role error.
 */
export function refusalSummaryText(text: string): string {
    const oneLine = text.replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim();
    return (oneLine || 'launch refused').slice(0, 240);
}

/**
 * Emit the single refusal outcome a `--json` launch owes its caller. Human output stays the
 * caller's business, so the existing stderr text and exit status are unchanged.
 */
export function emitLaunchRefusal(input: {
    structured: boolean;
    runtime: LaunchRuntime;
    reasonCode: string;
    summary: string;
    placement?: LaunchPlacement;
}): void {
    if (!input.structured) return;
    const outcome = buildRefusedLaunchOutcome({
        runtime: input.runtime,
        reasonCode: input.reasonCode,
        summary: refusalSummaryText(input.summary),
        ...(input.placement ? { placement: input.placement } : {}),
    });
    process.stdout.write(`${JSON.stringify(outcome)}\n`);
}

export function buildDetachedLaunchOutcome(input: DetachedLaunchOutcomeInput): CommandOutcomeV1 {
    assertDetachedLaunchInput(input);
    const placement = input.placement ?? 'session';
    const safetyProfile = input.runtime === 'pi'
        ? {
            name: 'pi-native',
            sandbox: 'runtime-defined',
            approvals: 'runtime-defined',
            hook_trust: 'preserved' as const,
        }
        : {
            name: 'claude-bypass-permissions',
            sandbox: 'disabled',
            approvals: 'bypassed',
            hook_trust: 'preserved' as const,
        };

    const outcome: CommandOutcomeV1 = {
        schema_version: 'xtrm.command-outcome.v1',
        status: input.metadataPersisted ? 'ok' : 'degraded',
        reason_code: input.metadataPersisted
            ? 'session_created_readiness_unverified'
            : 'session_created_metadata_not_persisted',
        summary: placementSummary(placement, input.metadataPersisted, input.runtime),
        runtime: { name: input.runtime, version: input.runtimeVersion },
        identity: {
            thread_id: null,
            session_name: input.sessionName,
            tmux_session_id: input.tmuxSessionId,
            pane_id: input.paneId,
        },
        worktree: { path: input.worktreePath, branch: input.branchName, owner: 'core' },
        readiness: { status: 'unverified', source: 'tmux-pane' },
        safety_profile: safetyProfile,
        persistence: { completed: input.metadataPersisted, kind: 'worktree.session-metadata' },
        authoritative_mutation: { completed: true, kind: mutationKind(placement) },
        side_effects: [
            { kind: 'worktree.created', status: 'ok', id: input.sessionSlug },
            {
                kind: `tmux.${placement}.created`,
                status: 'ok',
                id: placementTargetId(placement, input),
            },
            // The launch kept a pane that tmux reported a failure for, because an after-* hook
            // needed a client that does not exist here. The pane exists; the exit status did not
            // describe it, and this entry is where a reader learns that (CORE-2826 review).
            ...(input.hookWarning
                ? [{ kind: 'tmux.create.hook-reported-failure', status: 'degraded' as const, id: input.paneId }]
                : []),
            { kind: 'runtime.readiness', status: 'skipped', id: null },
        ],
        next_actions: [
            action(
                'attach',
                ['tmux', input.insideTmux ? 'switch-client' : 'attach-session', '-t', input.sessionName],
                input.worktreePath,
                'Attach to the live detached session.',
            ),
            ...(input.metadataPersisted ? [action(
                'resume',
                ['xt', 'attach', input.branchName],
                input.worktreePath,
                'Resume the runtime in this worktree after the tmux session ends.',
            )] : []),
            action(
                'repair',
                ['xt', 'doctor'],
                input.worktreePath,
                'Inspect runtime and managed configuration drift.',
            ),
            action(
                'end',
                ['xt', 'end'],
                input.worktreePath,
                'Close the worktree session through the existing Core lifecycle.',
            ),
        ],
    };
    return outcome;
}
