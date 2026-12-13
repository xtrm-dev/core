import { appendFileSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kleur from 'kleur';

import { emitLaunchRefusal, type LaunchRuntime } from './launch-outcome.js';

/**
 * CORE-2920: the host budget (invariant I4 of the project-management doctrine).
 *
 * A launch runs only while the host has room: memory pressure (PSI full avg10),
 * available memory, one-minute load and the number of live agent processes are all
 * inside their limits. Before this module every coordinator had to put a `gate.py`
 * call in its launch command; one forgotten call risked a swap storm (2026-10-18).
 * `xt claude|pi|codex` and the specialists dispatch now run this one gate themselves
 * and refuse with the readings.
 *
 * The thresholds live in {@link DEFAULT_HOST_BUDGET} and in the optional file
 * `~/.xtrm/config/host-budget.json` (or the path in `XTRM_HOST_BUDGET_CONFIG`).
 * Nothing else restates them.
 */

export interface HostBudgetThresholds {
    /** Refuse when `/proc/pressure/memory` `full avg10` is above this value (percent). */
    psiFullAvg10Max: number;
    /** Refuse when `MemAvailable` is below this value (GiB). */
    memAvailableMinGb: number;
    /** Refuse when the one-minute load average is above this value. */
    load1Max: number;
    /** Refuse when this many agent processes already run (the new launch would pass the cap). */
    agentCap: number;
    /** Process names (`/proc/<pid>/comm`) that count as a live agent process. */
    agentComms: string[];
}

export const DEFAULT_HOST_BUDGET: HostBudgetThresholds = Object.freeze({
    psiFullAvg10Max: 10,
    memAvailableMinGb: 4,
    load1Max: 15,
    agentCap: 18,
    agentComms: Object.freeze(['claude', 'pi', 'codex']) as unknown as string[],
}) as HostBudgetThresholds;

export interface HostReadings {
    /** `null` means the reading could not be taken. */
    psiFullAvg10: number | null;
    memAvailableGb: number | null;
    load1: number | null;
    agentProcesses: number | null;
    /** Per process name, for the refusal text. */
    agentBreakdown: Record<string, number>;
}

export type HostBudgetReason = 'memory_pressure' | 'memory_available' | 'load' | 'agent_cap' | 'reading_unavailable';

export interface HostBudgetFailure {
    reason: HostBudgetReason;
    /** The reading, formatted with its unit; `unavailable` when it could not be taken. */
    reading: string;
    /** The limit, formatted with its comparison. */
    threshold: string;
    message: string;
}

export interface HostBudgetVerdict {
    ok: boolean;
    failures: HostBudgetFailure[];
    readings: HostReadings;
    thresholds: HostBudgetThresholds;
    /** Problems with the config file that did not stop the gate (defaults were used). */
    warnings: string[];
    /** True when the gate was skipped because the host has no /proc (not Linux). */
    skipped?: string;
}

const KIB_PER_GIB = 1024 * 1024;

export function hostBudgetConfigPath(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
    const override = env.XTRM_HOST_BUDGET_CONFIG?.trim();
    return override ? override : path.join(home, '.xtrm', 'config', 'host-budget.json');
}

function positiveNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** The thresholds in force: defaults, then the config file; a bad entry keeps the default and warns. */
export function loadHostBudgetThresholds(
    env: NodeJS.ProcessEnv = process.env,
    home: string = os.homedir(),
): { thresholds: HostBudgetThresholds; warnings: string[] } {
    const thresholds: HostBudgetThresholds = { ...DEFAULT_HOST_BUDGET, agentComms: [...DEFAULT_HOST_BUDGET.agentComms] };
    const warnings: string[] = [];
    const file = hostBudgetConfigPath(env, home);
    let raw: string;
    try {
        raw = readFileSync(file, 'utf8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warnings.push(`${file}: ${(error as Error).message}; defaults in force`);
        return { thresholds, warnings };
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        warnings.push(`${file}: not valid JSON (${(error as Error).message}); defaults in force`);
        return { thresholds, warnings };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        warnings.push(`${file}: expected a JSON object; defaults in force`);
        return { thresholds, warnings };
    }
    const entries = parsed as Record<string, unknown>;
    for (const key of ['psiFullAvg10Max', 'memAvailableMinGb', 'load1Max', 'agentCap'] as const) {
        if (!(key in entries)) continue;
        const value = positiveNumber(entries[key]);
        if (value === null) warnings.push(`${file}: ${key} must be a number >= 0; default ${thresholds[key]} in force`);
        else thresholds[key] = value;
    }
    if ('agentComms' in entries) {
        const comms = entries.agentComms;
        if (Array.isArray(comms) && comms.length > 0 && comms.every((c) => typeof c === 'string' && c.length > 0)) {
            thresholds.agentComms = [...(comms as string[])];
        } else {
            warnings.push(`${file}: agentComms must be a non-empty array of strings; default in force`);
        }
    }
    return { thresholds, warnings };
}

function readText(file: string): string | null {
    try {
        return readFileSync(file, 'utf8');
    } catch {
        return null;
    }
}

/** `full avg10=0.14 ...` from `/proc/pressure/memory`. */
export function parsePsiFullAvg10(text: string | null): number | null {
    if (!text) return null;
    const match = /^full\s+avg10=([0-9]+(?:\.[0-9]+)?)/m.exec(text);
    return match ? Number(match[1]) : null;
}

/** `MemAvailable:  5775452 kB` from `/proc/meminfo`, in GiB. */
export function parseMemAvailableGb(text: string | null): number | null {
    if (!text) return null;
    const match = /^MemAvailable:\s+(\d+)\s+kB/m.exec(text);
    return match ? Number(match[1]) / KIB_PER_GIB : null;
}

/** The first field of `/proc/loadavg`. */
export function parseLoad1(text: string | null): number | null {
    if (!text) return null;
    const value = Number(text.trim().split(/\s+/)[0]);
    return Number.isFinite(value) ? value : null;
}

/**
 * Live agent processes owned by this user: a `/proc/<pid>/comm` equal to one of
 * `comms`, the same rule as the doctrine's `ps -u $USER -o comm= | grep -cxE 'claude|pi'`.
 * Returns `null` when `/proc` cannot be listed.
 */
export function countAgentProcesses(
    procRoot: string,
    comms: readonly string[],
    uid: number | null,
): { total: number; breakdown: Record<string, number> } | null {
    let entries: string[];
    try {
        entries = readdirSync(procRoot);
    } catch {
        return null;
    }
    const breakdown: Record<string, number> = {};
    let total = 0;
    for (const entry of entries) {
        if (!/^\d+$/.test(entry)) continue;
        const comm = readText(path.join(procRoot, entry, 'comm'))?.trim();
        if (!comm || !comms.includes(comm)) continue;
        if (uid !== null) {
            try {
                if (statSync(path.join(procRoot, entry)).uid !== uid) continue;
            } catch {
                continue;
            }
        }
        breakdown[comm] = (breakdown[comm] ?? 0) + 1;
        total += 1;
    }
    return { total, breakdown };
}

export function readHostReadings(
    comms: readonly string[],
    procRoot: string = '/proc',
    uid: number | null = typeof process.getuid === 'function' ? process.getuid() : null,
): HostReadings {
    const agents = countAgentProcesses(procRoot, comms, uid);
    return {
        psiFullAvg10: parsePsiFullAvg10(readText(path.join(procRoot, 'pressure', 'memory'))),
        memAvailableGb: parseMemAvailableGb(readText(path.join(procRoot, 'meminfo'))),
        load1: parseLoad1(readText(path.join(procRoot, 'loadavg'))),
        agentProcesses: agents ? agents.total : null,
        agentBreakdown: agents ? agents.breakdown : {},
    };
}

const fmt = (n: number): string => (Number.isInteger(n) ? String(n) : n.toFixed(2));

/** Pure: compare readings with thresholds. A reading that could not be taken fails closed. */
export function evaluateHostBudget(
    readings: HostReadings,
    thresholds: HostBudgetThresholds,
): HostBudgetFailure[] {
    const failures: HostBudgetFailure[] = [];
    const unavailable = (name: string, source: string): HostBudgetFailure => ({
        reason: 'reading_unavailable',
        reading: 'unavailable',
        threshold: name,
        message: `${name} could not be read from ${source}; the gate fails closed`,
    });

    if (readings.psiFullAvg10 === null) failures.push(unavailable('PSI full avg10', '/proc/pressure/memory'));
    else if (readings.psiFullAvg10 > thresholds.psiFullAvg10Max) {
        failures.push({
            reason: 'memory_pressure',
            reading: `${fmt(readings.psiFullAvg10)}`,
            threshold: `<= ${fmt(thresholds.psiFullAvg10Max)}`,
            message: 'memory pressure (PSI full avg10) is above the limit',
        });
    }

    if (readings.memAvailableGb === null) failures.push(unavailable('MemAvailable', '/proc/meminfo'));
    else if (readings.memAvailableGb < thresholds.memAvailableMinGb) {
        failures.push({
            reason: 'memory_available',
            reading: `${fmt(readings.memAvailableGb)} GiB`,
            threshold: `>= ${fmt(thresholds.memAvailableMinGb)} GiB`,
            message: 'available memory (MemAvailable) is below the minimum',
        });
    }

    if (readings.load1 === null) failures.push(unavailable('load1', '/proc/loadavg'));
    else if (readings.load1 > thresholds.load1Max) {
        failures.push({
            reason: 'load',
            reading: fmt(readings.load1),
            threshold: `<= ${fmt(thresholds.load1Max)}`,
            message: 'load (load1) is above the limit',
        });
    }

    if (readings.agentProcesses === null) failures.push(unavailable('agent process count', '/proc'));
    else if (readings.agentProcesses >= thresholds.agentCap) {
        const detail = Object.entries(readings.agentBreakdown).map(([comm, n]) => `${comm}=${n}`).join(' ');
        failures.push({
            reason: 'agent_cap',
            reading: `${readings.agentProcesses} live${detail ? ` (${detail})` : ''}`,
            threshold: `< ${fmt(thresholds.agentCap)} before a launch`,
            message: 'agent cap: live agent processes; one more would pass the cap',
        });
    }
    return failures;
}

export interface CheckHostBudgetOptions {
    env?: NodeJS.ProcessEnv;
    home?: string;
    procRoot?: string;
    uid?: number | null;
    platform?: NodeJS.Platform;
}

export function checkHostBudget(options: CheckHostBudgetOptions = {}): HostBudgetVerdict {
    const env = options.env ?? process.env;
    const { thresholds, warnings } = loadHostBudgetThresholds(env, options.home);
    const emptyReadings: HostReadings = { psiFullAvg10: null, memAvailableGb: null, load1: null, agentProcesses: null, agentBreakdown: {} };
    // PSI and /proc exist on Linux only; another platform has no gate to run, not a failed one.
    if ((options.platform ?? process.platform) !== 'linux') {
        return { ok: true, failures: [], readings: emptyReadings, thresholds, warnings, skipped: 'host budget is read from /proc and applies on Linux only' };
    }
    const readings = readHostReadings(thresholds.agentComms, options.procRoot, options.uid);
    const failures = evaluateHostBudget(readings, thresholds);
    return { ok: failures.length === 0, failures, readings, thresholds, warnings };
}

/** One line of readings for a journal or log: stable field order, fixed names. */
export function formatReadings(readings: HostReadings): string {
    const part = (name: string, value: number | null): string => `${name}=${value === null ? 'n/a' : fmt(value)}`;
    return [
        part('psi_full_avg10', readings.psiFullAvg10),
        part('mem_available_gb', readings.memAvailableGb),
        part('load1', readings.load1),
        part('agents', readings.agentProcesses),
    ].join(' ');
}

export const HOST_BUDGET_OVERRIDE_FLAG = '--override-host-budget';
export const HOST_BUDGET_OVERRIDE_ENV = 'XTRM_HOST_BUDGET_OVERRIDE';

/** The refusal text: every failing reading with its limit, the full readings line and the override. */
export function formatHostBudgetRefusal(verdict: HostBudgetVerdict, subject: string): string {
    const lines = [`Host budget refuses ${subject}:`];
    for (const failure of verdict.failures) {
        lines.push(`  - ${failure.message} (reading ${failure.reading}, required ${failure.threshold})`);
    }
    lines.push(`  readings: ${formatReadings(verdict.readings)}`);
    lines.push(
        `  limits: psi_full_avg10<=${fmt(verdict.thresholds.psiFullAvg10Max)} mem_available>=${fmt(verdict.thresholds.memAvailableMinGb)}GiB `
            + `load1<=${fmt(verdict.thresholds.load1Max)} agents<${fmt(verdict.thresholds.agentCap)} (config ${hostBudgetConfigPath()})`,
    );
    lines.push(`  Retry when the host recovers, or reap an agent. Operator override, recorded in the audit log: ${HOST_BUDGET_OVERRIDE_FLAG} "<reason>" (or ${HOST_BUDGET_OVERRIDE_ENV}).`);
    return lines.join('\n');
}

export function hostBudgetOverrideLogPath(home: string = os.homedir()): string {
    return path.join(home, '.xtrm', 'state', 'host-budget-overrides.jsonl');
}

export interface HostBudgetOverrideRecord {
    ts: string;
    reason: string;
    subject: string;
    holder: string | null;
    issue: string | null;
    failures: HostBudgetFailure[];
    readings: HostReadings;
}

export interface OverrideRecordResult {
    logged: boolean;
    journaled: boolean;
    detail: string[];
}

/** Runs `sb <args>` with `input` on stdin. */
export type JournalRunner = (args: string[], input: string) => { status: number | null; stderr?: string };

const defaultJournalRunner: JournalRunner = (args, input) => {
    const result = spawnSync('sb', args, { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'], timeout: 15000 });
    return { status: result.status, stderr: result.stderr };
};

/**
 * Record an operator override: always append to the audit log, and when an Issue is bound
 * (`issue`) write a Journal `decision` entry on it. A failure to record is reported to the
 * caller; the launch still proceeds because the operator asked for it.
 */
export function recordHostBudgetOverride(
    input: { reason: string; subject: string; verdict: HostBudgetVerdict; issue?: string | null; env?: NodeJS.ProcessEnv },
    deps: { home?: string; now?: () => Date; journal?: JournalRunner } = {},
): OverrideRecordResult {
    const env = input.env ?? process.env;
    const record: HostBudgetOverrideRecord = {
        ts: (deps.now ? deps.now() : new Date()).toISOString(),
        reason: input.reason,
        subject: input.subject,
        holder: env.SUBSTRATE_HOLDER?.trim() || null,
        issue: input.issue?.trim() || null,
        failures: input.verdict.failures,
        readings: input.verdict.readings,
    };
    const result: OverrideRecordResult = { logged: false, journaled: false, detail: [] };
    const logPath = hostBudgetOverrideLogPath(deps.home);
    try {
        mkdirSync(path.dirname(logPath), { recursive: true });
        appendFileSync(logPath, `${JSON.stringify(record)}\n`);
        result.logged = true;
    } catch (error) {
        result.detail.push(`audit log ${logPath}: ${(error as Error).message}`);
    }
    if (record.issue) {
        const summary = `Host budget override for ${input.subject}: "${input.reason}". Refused on: `
            + `${input.verdict.failures.map((f) => `${f.reason} (${f.reading}, required ${f.threshold})`).join('; ') || 'nothing (gate was open)'}. `
            + `Readings ${formatReadings(input.verdict.readings)}.`;
        const run = deps.journal ?? defaultJournalRunner;
        const outcome = run(['journal', 'append', record.issue, '--kind', 'decision', '--summary-file', '-'], summary);
        if (outcome.status === 0) result.journaled = true;
        else result.detail.push(`journal append on ${record.issue} failed (exit ${outcome.status ?? 'none'})${outcome.stderr ? `: ${outcome.stderr.trim().slice(0, 200)}` : ''}`);
    }
    return result;
}

export interface HostBudgetDecision {
    /** `proceed`: launch may start. `refuse`: it may not. */
    action: 'proceed' | 'refuse';
    verdict: HostBudgetVerdict;
    /** Human text for stderr: the refusal, or the override notice. */
    message: string | null;
    overridden: boolean;
    override?: OverrideRecordResult;
}

/**
 * The launcher entry point. `overrideReason` comes from `--override-host-budget`; the
 * environment variable is the same override for paths that carry no flag (attach, the
 * specialists host).
 */
export function enforceHostBudget(
    input: { subject: string; overrideReason?: string | null; issue?: string | null; env?: NodeJS.ProcessEnv },
    deps: CheckHostBudgetOptions & { journal?: JournalRunner; now?: () => Date } = {},
): HostBudgetDecision {
    const env = input.env ?? deps.env ?? process.env;
    const verdict = checkHostBudget({ ...deps, env });
    if (verdict.ok) return { action: 'proceed', verdict, message: null, overridden: false };
    const reason = (input.overrideReason ?? env[HOST_BUDGET_OVERRIDE_ENV] ?? '').trim();
    if (!reason) return { action: 'refuse', verdict, message: formatHostBudgetRefusal(verdict, input.subject), overridden: false };
    const override = recordHostBudgetOverride(
        { reason, subject: input.subject, verdict, issue: input.issue, env },
        { home: deps.home, now: deps.now, journal: deps.journal },
    );
    const notes = [
        `Host budget overridden for ${input.subject}: "${reason}".`,
        ...verdict.failures.map((f) => `  - ${f.message} (reading ${f.reading}, required ${f.threshold})`),
        `  recorded: audit log ${override.logged ? 'yes' : 'NO'}${input.issue ? `, journal ${override.journaled ? 'yes' : 'NO'}` : ''}`,
        ...override.detail.map((d) => `  ! ${d}`),
    ];
    return { action: 'proceed', verdict, message: notes.join('\n'), overridden: true, override };
}

/**
 * The gate every `xt claude|pi|codex` launch runs before it creates a worktree, branch or pane.
 * A refusal prints the readings and the limits, emits the `--json` refusal outcome and exits 1.
 */
export function gateLaunchOnHostBudget(args: {
    runtime: LaunchRuntime;
    structured: boolean;
    overrideReason?: string | null;
    issue?: string | null;
    name?: string;
}): void {
    const subject = `xt ${args.runtime} launch${args.name ? ` ${args.name}` : ''}`;
    const decision = enforceHostBudget({ subject, overrideReason: args.overrideReason, issue: args.issue });
    for (const warning of decision.verdict.warnings) console.error(kleur.yellow(`  ! host budget config: ${warning}`));
    if (decision.action === 'proceed') {
        if (decision.message) console.error(kleur.yellow(`\n${decision.message}\n`));
        return;
    }
    const first = decision.verdict.failures[0];
    emitLaunchRefusal({
        structured: args.structured,
        runtime: args.runtime,
        reasonCode: `host_budget_${first?.reason ?? 'refused'}`,
        summary: `host budget refuses the launch: ${decision.verdict.failures.map((f) => `${f.message}`).join('; ')}`,
    });
    console.error(kleur.red(`\n  ✗ ${(decision.message ?? '').replace(/\n/g, '\n  ')}\n`));
    process.exit(1);
}
