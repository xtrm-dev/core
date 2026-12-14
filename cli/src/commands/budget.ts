import { Command } from 'commander';
import kleur from 'kleur';

import { enforceHostBudget, formatReadings, hostBudgetConfigPath } from '../core/host-budget.js';

/**
 * `xt budget check` (CORE-2920): the host budget gate as a command, so a caller that is not an
 * `xt` launcher (the specialists dispatch, a coordinator script) runs the same gate, with the
 * same thresholds and the same override record. Exit 0: the work may start. Exit 1: refused.
 */
export function createBudgetCommand(): Command {
    const cmd = new Command('budget').description('Host budget (I4): memory pressure, available memory, load and live agent processes');

    cmd.command('check')
        .description('Run the host budget gate; exit 0 when open, 1 when it refuses (prints readings and limits)')
        .option('--subject <text>', 'What is about to start, for the refusal text and the journal', 'a launch')
        .option('--override <reason>', 'Operator override: proceed past a refusal; the reason is written to the audit log (and the --issue Journal)')
        .option('--issue <ref>', 'Issue whose Journal receives the override decision')
        .option('--json', 'Print one JSON object (xtrm.host-budget.v1)', false)
        .action((options: { subject: string; override?: string; issue?: string; json?: boolean }) => {
            const decision = enforceHostBudget({ subject: options.subject, overrideReason: options.override, issue: options.issue });
            const { verdict } = decision;
            if (options.json) {
                console.log(JSON.stringify({
                    schema: 'xtrm.host-budget.v1',
                    ok: decision.action === 'proceed',
                    action: decision.action,
                    overridden: decision.overridden,
                    subject: options.subject,
                    failures: verdict.failures,
                    readings: verdict.readings,
                    thresholds: verdict.thresholds,
                    warnings: verdict.warnings,
                    ...(verdict.skipped ? { skipped: verdict.skipped } : {}),
                    ...(decision.override ? { override: decision.override } : {}),
                    config: hostBudgetConfigPath(),
                    message: decision.message,
                }));
            } else if (decision.action === 'refuse') {
                console.error(kleur.red(decision.message ?? 'host budget refuses'));
            } else if (decision.message) {
                console.error(kleur.yellow(decision.message));
            } else {
                console.log(`host budget open: ${formatReadings(verdict.readings)}${verdict.skipped ? ` (${verdict.skipped})` : ''}`);
            }
            if (!options.json) for (const w of verdict.warnings) console.error(kleur.yellow(`! config: ${w}`));
            process.exitCode = decision.action === 'proceed' ? 0 : 1;
        });
    return cmd;
}
