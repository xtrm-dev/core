/**
 * `xt reap` — close what a finished agent leaves behind (CORE-2910).
 *
 * `--sessions` closes the pane of an xt worker whose Issue is terminal, from the topology
 * projection. Worktrees are reclaimed by `xt worktree reap`; this command only closes the
 * pane that stops it from doing so. Dry run unless `--apply`.
 */

import { Command } from 'commander';
import kleur from 'kleur';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
    DEFAULT_SESSION_IDLE_MS,
    applySessionReap,
    buildSessionPlan,
    productionDeps,
    type CloseOutcome,
    type SessionCandidate,
    type SessionReapDeps,
    type SessionReapPlan,
} from '../core/session-reap.js';
import { confirmDestructiveAction } from '../utils/confirmation.js';
import { t } from '../utils/theme.js';
import { resolveXtBinary } from './worktree.js';

/** `15m`, `2h`, `90s`, `1d` or a bare number of minutes. */
export function parseDurationMs(value: string, fallbackMs: number): number {
    const match = /^(\d+(?:\.\d+)?)\s*([smhd]?)$/i.exec(value.trim());
    if (!match) return fallbackMs;
    const unit = (match[2] || 'm').toLowerCase();
    const factor = unit === 's' ? 1_000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
    return Math.round(Number(match[1]) * factor);
}

export function parseParticipants(value: string | undefined): Set<string> {
    return new Set((value ?? '').split(',').map((name) => name.trim()).filter(Boolean));
}

const age = (ms: number | null): string => {
    if (ms === null) return 'no stamp';
    const minutes = Math.floor(ms / 60_000);
    return minutes >= 120 ? `${Math.floor(minutes / 60)}h` : `${minutes}m`;
};

function describe(candidate: SessionCandidate): string {
    const place = `${candidate.session_name}:${candidate.window_name ?? '?'}`;
    return `${candidate.pane_id.padEnd(5)} ${place}  ${kleur.dim(`holder ${candidate.holder ?? '-'} · ${candidate.state ?? 'no state'} · idle ${age(candidate.idle_ms)}`)}`;
}

export function printSessionPlan(plan: SessionReapPlan, outcomes: CloseOutcome[] | null, out: (line: string) => void = console.log): void {
    out(t.bold('\n  xt reap --sessions\n'));
    out(kleur.dim(`  mode: ${plan.mode} · idle threshold ${age(plan.idle_threshold_ms)} · agent panes ${plan.summary.agent_panes} · other panes ${plan.ignored_panes}`));
    for (const source of plan.degraded_sources) out(kleur.yellow(`  ! source not ok — ${source}`));

    const close = plan.candidates.filter((c) => c.action === 'close');
    const keep = plan.candidates.filter((c) => c.action === 'keep');
    const outcomeOf = (paneId: string) => outcomes?.find((o) => o.pane_id === paneId);

    out(t.bold(`\n  ${plan.mode === 'apply' ? 'close' : 'would close'} (${close.length})`));
    for (const candidate of close) {
        out(`  ${kleur.yellow('close')} ${describe(candidate)}`);
        out(kleur.dim(`    ${candidate.reason}`));
        const outcome = outcomeOf(candidate.pane_id);
        if (outcome) {
            const mark = outcome.status === 'closed' ? kleur.green('✓') : kleur.red('✗');
            out(`    ${mark} ${outcome.status}: ${outcome.detail}`);
            if (outcome.worktree) out(kleur.dim(`      worktree ${outcome.worktree.action}: ${outcome.worktree.detail}`));
            if (outcome.issue) out(kleur.dim(`      journal on ${outcome.issue}: ${outcome.journaled ? 'written' : 'not written'}`));
        }
    }

    out(t.bold(`\n  keep (${keep.length})`));
    for (const candidate of keep) {
        out(`  ${kleur.dim('keep ')} ${describe(candidate)}`);
        out(kleur.dim(`    ${candidate.reason}`));
    }
    out('');
}

export interface SessionsRunOptions {
    apply: boolean;
    yes: boolean;
    json: boolean;
    idle: string;
    operator?: string;
    socket?: string;
}

/** The command body, separate from commander so a test can pass fake dependencies. */
export async function runSessionsReap(
    opts: SessionsRunOptions,
    deps: SessionReapDeps = productionDeps({ tmuxArgs: opts.socket ? ['-S', opts.socket] : [] }),
    env: NodeJS.ProcessEnv = process.env,
    out: (line: string) => void = console.log,
): Promise<number> {
    const planOptions = {
        idleMs: parseDurationMs(opts.idle, DEFAULT_SESSION_IDLE_MS),
        operatorParticipants: parseParticipants([opts.operator, env.XTRM_OPERATOR_PARTICIPANTS].filter(Boolean).join(',')),
        ownPaneId: env.TMUX_PANE,
    };

    let plan = await buildSessionPlan(deps, planOptions, opts.apply ? 'apply' : 'dry-run');
    let outcomes: CloseOutcome[] | null = null;

    if (opts.apply && plan.summary.close > 0) {
        const proceed = await confirmDestructiveAction({
            yes: opts.yes,
            message: `Close ${plan.summary.close} finished xt pane(s)?`,
            initial: false,
        });
        if (proceed) outcomes = await applySessionReap(plan, deps);
        else plan = { ...plan, mode: 'dry-run' };
    }

    if (opts.json) out(JSON.stringify({ ...plan, ...(outcomes ? { outcomes } : {}) }, null, 2));
    else printSessionPlan(plan, outcomes, out);

    return outcomes?.some((o) => o.status === 'failed') ? 1 : 0;
}

export interface SessionReapTimerUnit {
    path: string;
    content: string;
}

/** Units for the periodic run. `intervalMs` is both the first delay after boot and the period. */
export function renderSessionReapTimer(opts: { intervalMs: number; xtCommand: string; pathEnv: string; unitDir: string }): SessionReapTimerUnit[] {
    const seconds = Math.max(60, Math.round(opts.intervalMs / 1_000));
    return [
        {
            path: join(opts.unitDir, 'xt-reap-sessions.service'),
            content: `[Unit]
Description=xt reap --sessions: close the panes of finished xt workers
Documentation=https://github.com/xtrm-dev/core

[Service]
Type=oneshot
Nice=10
IOSchedulingClass=idle
Environment="PATH=${opts.pathEnv}"
ExecStart=${opts.xtCommand} reap --sessions --apply --yes
`,
        },
        {
            path: join(opts.unitDir, 'xt-reap-sessions.timer'),
            content: `[Unit]
Description=Run xt reap --sessions every ${seconds / 60} minutes

[Timer]
OnBootSec=${seconds}s
OnUnitActiveSec=${seconds}s

[Install]
WantedBy=timers.target
`,
        },
    ];
}

export function createReapCommand(): Command {
    const cmd = new Command('reap');

    cmd
        .description('Close what a finished agent leaves behind; --sessions closes the panes of finished xt workers')
        .option('--sessions', 'Close agent-launched xt panes whose Issue is terminal, with a result entry, idle long enough, and not operator-owned', false)
        .option('--apply', 'Close the panes (default is a dry run)', false)
        .option('-y, --yes', 'Skip confirmation with --apply', false)
        .option('--idle <age>', 'Idle time before a finished pane is closed (15m, 2h, 90s)', '15m')
        .option('--operator <names>', 'Comma-separated participants the operator owns; their panes are never closed (also XTRM_OPERATOR_PARTICIPANTS)')
        .option('--socket <path>', 'tmux socket of the server to act on (default: the caller\'s own server)')
        .option('--json', 'Print the machine-readable plan', false)
        .addHelpText('after', `
A pane is closed only when every condition holds:
  - it has a recorded launcher (@agent_dispatcher) and holder, and neither is an --operator participant;
  - it works in an xt worktree and its agent state is idle, done or exited;
  - the agent last changed state at least --idle ago;
  - its Issue is terminal and has a result journal entry.
The pane is killed by pane id (never the window), its worktree is released through
\`xt worktree release --worktree\`, and a note is journaled on the Issue.
A dry run prints every agent pane with the reason it is closed or kept.`)
        .action(async (opts: SessionsRunOptions & { sessions: boolean }) => {
            if (!opts.sessions) {
                console.error(kleur.red('\n  ✗ choose what to reap: xt reap --sessions\n'));
                process.exitCode = 1;
                return;
            }
            process.exitCode = await runSessionsReap(opts);
        });

    cmd.command('install-timer')
        .description('Install the systemd user timer that runs xt reap --sessions --apply')
        .option('--interval <age>', 'Period of the timer', '5m')
        .option('--dry-run', 'Print the unit files without writing them', false)
        .action((opts: { interval: string; dryRun: boolean }) => {
            const unitDir = join(homedir(), '.config', 'systemd', 'user');
            const units = renderSessionReapTimer({
                intervalMs: parseDurationMs(opts.interval, 5 * 60_000),
                xtCommand: resolveXtBinary(),
                pathEnv: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
                unitDir,
            });

            if (opts.dryRun) {
                console.log(t.bold('\n  xt reap --sessions timer (dry run)\n'));
                for (const unit of units) {
                    console.log(kleur.dim(`  ── ${unit.path} (mode 0644)`));
                    console.log(unit.content);
                }
                return;
            }

            mkdirSync(unitDir, { recursive: true, mode: 0o755 });
            chmodSync(unitDir, 0o755);
            console.log(t.bold('\n  xt reap --sessions timer\n'));
            for (const unit of units) {
                writeFileSync(unit.path, unit.content, 'utf8');
                chmodSync(unit.path, 0o644);
                console.log(t.success(`  ✓ wrote ${unit.path}`));
            }
            for (const args of [['--user', 'daemon-reload'], ['--user', 'enable', '--now', 'xt-reap-sessions.timer']]) {
                const r = spawnSync('systemctl', args, { encoding: 'utf8', stdio: 'pipe' });
                console.log(kleur.dim(r.status === 0
                    ? `    systemctl ${args.join(' ')} ok`
                    : `    systemctl ${args.join(' ')} failed: ${(r.stderr ?? '').trim() || 'unknown error'}`));
            }
            console.log('');
        });

    return cmd;
}
