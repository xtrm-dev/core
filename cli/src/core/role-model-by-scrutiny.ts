// SPECIALISTS-4542: `xt pi|claude --role <role> --issue <ref>` picks the role's model from the
// Issue's SCRUTINY, using the table the Specialists spec declares as
// `execution.model_by_scrutiny`. The table is read from `sp view <role> --raw`; nothing here
// restates it, so the mapping has one source (the specialist definition) for both the
// specialist_dispatch path and this launcher.
//
// The selection never blocks a launch: any gap (no table, no readable Issue, no entry for the
// level) leaves the role's own model in force and says so once on stderr.

import { spawnSync } from 'node:child_process';
import kleur from 'kleur';

export const SCRUTINY_LEVELS = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const;
export type ScrutinyLevel = (typeof SCRUTINY_LEVELS)[number];
export type ModelByScrutiny = Partial<Record<ScrutinyLevel, string>>;

const SB_TIMEOUT_MS = 5000;

/** The table out of a parsed `execution.model_by_scrutiny`, or undefined when absent or malformed. */
export function parseModelByScrutiny(raw: unknown): ModelByScrutiny | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const table: ModelByScrutiny = {};
    for (const level of SCRUTINY_LEVELS) {
        const value = (raw as Record<string, unknown>)[level];
        if (typeof value === 'string' && value.trim()) table[level] = value.trim();
    }
    return Object.keys(table).length > 0 ? table : undefined;
}

export type SbRunner = (args: string[], opts: { cwd: string; timeout: number }) => {
    status: number | null;
    stdout?: string | null;
};

const defaultSbRunner: SbRunner = (args, opts) =>
    spawnSync('sb', args, { cwd: opts.cwd, timeout: opts.timeout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

export type ScrutinyRead =
    | { ok: true; level: ScrutinyLevel }
    | { ok: false; reason: string };

/** SCRUTINY of the Issue's current revision, via `sb issue show --json`. */
export function readIssueScrutiny(ref: string, cwd: string, run: SbRunner = defaultSbRunner): ScrutinyRead {
    let result: ReturnType<SbRunner>;
    try {
        result = run(['issue', 'show', ref, '--json'], { cwd, timeout: SB_TIMEOUT_MS });
    } catch (error) {
        return { ok: false, reason: `sb could not run (${(error as Error).message})` };
    }
    if (result.status !== 0) return { ok: false, reason: `sb issue show ${ref} exited ${result.status ?? 'without an answer'}` };
    let envelope: { ok?: unknown; data?: { contract?: { scrutiny?: unknown } } } | null;
    try {
        envelope = JSON.parse(result.stdout ?? '') as typeof envelope;
    } catch {
        return { ok: false, reason: `sb issue show ${ref} returned output that is not JSON` };
    }
    const raw = envelope?.data?.contract?.scrutiny;
    const level = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
    if ((SCRUTINY_LEVELS as readonly string[]).includes(level)) return { ok: true, level: level as ScrutinyLevel };
    return { ok: false, reason: `Issue ${ref} carries no readable SCRUTINY level` };
}

export type RoleModelSelection =
    /** No table on the role, or no Issue: nothing to say. */
    | { kind: 'none' }
    | { kind: 'selected'; level: ScrutinyLevel; model: string }
    | { kind: 'fallback'; reason: string };

export function selectRoleModelByScrutiny(
    table: ModelByScrutiny | undefined,
    issue: string | undefined,
    cwd: string,
    run: SbRunner = defaultSbRunner,
): RoleModelSelection {
    if (!table || !issue) return { kind: 'none' };
    const read = readIssueScrutiny(issue, cwd, run);
    if (!read.ok) return { kind: 'fallback', reason: read.reason };
    const model = table[read.level];
    if (!model) return { kind: 'fallback', reason: `model_by_scrutiny has no entry for ${read.level}` };
    return { kind: 'selected', level: read.level, model };
}

/**
 * The model name Claude Code can run for a table entry, or undefined. The table is authored for
 * the pi surface: `anthropic/claude-sonnet-5-5` is Claude Code's `claude-sonnet-5-5`, and a
 * `claude-bridge/<id>` entry is pi's route to Claude Code, so the bare `<id>` is the Claude name
 * (the same mapping `buildRoleTmuxPlan` applies to role defaults, CORE-2608). Anything else (a
 * flash model) is not runnable here and the role's surface model, which `sp view --surface claude`
 * already resolved, stays.
 */
export function claudeModelForTableEntry(
    model: string,
    isRunnable: (candidate: string) => boolean,
    bridgeModelId: (model: string) => string | undefined = () => undefined,
): string | undefined {
    const trimmed = model.trim();
    const bridged = bridgeModelId(trimmed);
    const bare = bridged ?? (trimmed.toLowerCase().startsWith('anthropic/') ? trimmed.slice('anthropic/'.length) : trimmed);
    return isRunnable(bare) ? bare : undefined;
}

/** One `decision` the launcher owes the Issue once the launch has actually happened. */
export interface LaunchDecision {
    issue: string;
    summary: string;
}

export interface ApplyScrutinyModelInput {
    /** The role as `sp view --raw` resolved it. Mutated only through the returned `model`. */
    role: { name: string; model?: string; modelByScrutiny?: ModelByScrutiny };
    runtime: 'pi' | 'claude';
    issue: string | undefined;
    /** The operator's explicit model (flag or passthrough tail). It wins over the table. */
    explicitModel: string | undefined;
    cwd: string;
    /** Whether Claude Code can run this id; injected so the module stays free of the launcher. */
    isClaudeRunnable: (model: string) => boolean;
    /** `claude-bridge/<id>` -> `<id>`; injected for the same reason. */
    claudeBridgeModelId?: (model: string) => string | undefined;
}

export interface ApplyScrutinyModelDeps {
    run?: SbRunner;
    warn?: (message: string) => void;
    /** A normal selection is information, not a warning. */
    info?: (message: string) => void;
}

export interface ApplyScrutinyModelResult {
    /** The role model to launch with; unchanged from `role.model` when the table does not act. */
    model: string | undefined;
    applied: boolean;
    /**
     * Set when an explicit model replaced a different table pick. NOT written here: the launch can
     * still be refused after model selection, and a decision about a launch that never happened is
     * a false record. The launcher writes it with `recordLaunchDecision` once the seat exists.
     */
    decision?: LaunchDecision;
}

/**
 * Apply `model_by_scrutiny` to one launch. Order: an explicit operator model wins (the returned
 * `decision` records it when it differs from the table pick); otherwise the table's entry replaces
 * the role model; any gap keeps the role model and warns.
 */
export function applyScrutinyModel(input: ApplyScrutinyModelInput, deps: ApplyScrutinyModelDeps = {}): ApplyScrutinyModelResult {
    const { role, runtime, issue, explicitModel } = input;
    const warn = deps.warn ?? ((message: string) => { process.stderr.write(`  ⚠ ${message}\n`); });
    const info = deps.info ?? ((message: string) => { process.stderr.write(kleur.dim(`  ${message}\n`)); });
    const unchanged: ApplyScrutinyModelResult = { model: role.model, applied: false };
    if (!role.modelByScrutiny || !issue) return unchanged;

    const selection = selectRoleModelByScrutiny(role.modelByScrutiny, issue, input.cwd, deps.run);
    if (selection.kind === 'none') return unchanged;
    if (selection.kind === 'fallback') {
        if (!explicitModel) {
            warn(`role '${role.name}': model_by_scrutiny not applied (${selection.reason}); using the role model.`);
        }
        return unchanged;
    }
    // The name each side would launch under, so `--model claude-sonnet-5-5` and the table entry
    // `anthropic/claude-sonnet-5-5` compare as the same model on the claude runtime.
    const launchName = (model: string): string => {
        const trimmed = model.trim();
        if (runtime !== 'claude') return trimmed;
        return claudeModelForTableEntry(trimmed, () => true, input.claudeBridgeModelId) ?? trimmed;
    };
    if (explicitModel) {
        if (launchName(explicitModel) !== launchName(selection.model)) {
            return {
                ...unchanged,
                decision: {
                    issue,
                    summary: `model_override (xt ${runtime} --role ${role.name}): launch requested on ${explicitModel.trim()} by explicit --model, `
                        + `not the ${selection.level} model_by_scrutiny pick ${selection.model}`,
                },
            };
        }
        return unchanged;
    }
    let chosen: string | undefined = selection.model;
    if (runtime === 'claude') {
        chosen = claudeModelForTableEntry(selection.model, input.isClaudeRunnable, input.claudeBridgeModelId);
        if (!chosen) {
            warn(`role '${role.name}': model_by_scrutiny picks '${selection.model}' for ${selection.level}, `
                + 'which Claude Code cannot run; using the role model.');
            return unchanged;
        }
    }
    info(`role '${role.name}': model ${chosen} from ${selection.level} scrutiny of ${issue}.`);
    return { model: chosen, applied: true };
}

export interface RecordLaunchDecisionDeps {
    spawn?: (args: string[], opts: { cwd: string; input: string; timeout: number }) => {
        status: number | null;
        error?: Error;
    };
    warn?: (message: string) => void;
}

const defaultSpawn: NonNullable<RecordLaunchDecisionDeps['spawn']> = (args, opts) =>
    spawnSync('sb', args, { cwd: opts.cwd, input: opts.input, timeout: opts.timeout, encoding: 'utf8', stdio: ['pipe', 'ignore', 'pipe'] });

/**
 * Append the launch's `decision` to the Issue Journal. Called only after the seat was created. A
 * failed write (sb absent, non-zero exit, timeout) never fails the launch but is never silent
 * either: the operator is told the decision was not recorded.
 */
export function recordLaunchDecision(decision: LaunchDecision, cwd: string, deps: RecordLaunchDecisionDeps = {}): boolean {
    const warn = deps.warn ?? ((message: string) => { process.stderr.write(`  ⚠ ${message}\n`); });
    const spawn = deps.spawn ?? defaultSpawn;
    let reason: string | undefined;
    try {
        const result = spawn(['journal', 'append', decision.issue, '--kind', 'decision', '--summary-file', '-'], {
            cwd, input: decision.summary, timeout: SB_TIMEOUT_MS,
        });
        if (result.error) reason = result.error.message;
        else if (result.status !== 0) reason = `sb journal append exited ${result.status ?? 'without an answer'}`;
    } catch (error) {
        reason = (error as Error).message;
    }
    if (reason) {
        warn(`could not record the model decision on ${decision.issue} (${reason}); the launch continues without it.`);
        return false;
    }
    return true;
}
