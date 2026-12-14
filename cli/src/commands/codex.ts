import { Command, Option } from 'commander';

import { launchCodexWorktreeSession } from '../utils/codex-worktree-session.js';

export function createCodexCommand(): Command {
    return new Command('codex')
        .description('EXPERIMENTAL: launch Codex in an xt-owned worktree with persisted hook trust')
        .argument('[name]', 'Optional session name — used as xt/<name> branch (random if omitted)')
        .option('--role <name>', 'Launch Codex with a Specialists role')
        .option('--issue <id>', 'Bind an issue to the session; with --role, render it as the initial task')
        .addOption(new Option('--bead <id>', 'Deprecated alias of --issue').hideHelp())
        .option('--prompt <text>', 'Use text as the initial user prompt')
        .option('--model <name>', 'Forward --model to Codex')
        .option('--skill <name-or-path>', 'Invoke an additional $skill-name at startup (repeatable)', (value: string, previous: string[]) => [...previous, value], [])
        .option('--no-attach', 'Create the tmux session detached')
        .option('--json', 'With --no-attach: emit one xtrm.command-outcome.v1 JSON object')
        .option('--yolo', 'Disable sandboxing and approval prompts (default)', true)
        .option('--no-yolo', 'Use workspace-write sandboxing with on-request approval')
        .option('--new-session', 'Open the worker in a fresh detached tmux session (default outside $TMUX)')
        .option('--ns', 'Alias for --new-session')
        .option('--window', 'Open the worker as a detached new window in the caller\'s tmux session (from $TMUX, or the session the placement rule resolves); prints <session>:<pane_id>')
        .option('--window-name <name>', 'Place in window <name> of the resolved session, creating it when missing')
        .option('--pane <target>', 'Split into an existing tmux window (session:window, window name, or pane id)')
        .option('--workers', 'Place in the first workers* window with capacity, or create the next workers window')
        .option('--no-follow', 'Do not switch the client to the placed pane (default: an interactive targeted launch follows)')
        .option('--session <name>', 'Tmux session used as the placement target')
        .option('--layout <name>', 'Tmux layout for --pane/--workers (default: tiled)')
        .option('--base <ref>', 'Start the worktree branch at <ref> (e.g. origin/stable for hotfixes). Default: fresh origin/<default>, fetched first (CORE-2340)')
        .option('--override-host-budget <reason>', 'Operator override of the host budget gate (memory pressure, available memory, load, agent cap). The reason is written to the audit log and, with --issue, to that Issue\'s Journal')
        .option('--dispatcher <participant>', 'Substrate participant to stamp as @agent_dispatcher. Default: this caller\'s SUBSTRATE_HOLDER; if neither exists the dispatcher stays unset (never inferred from ancestor processes)')
        .allowExcessArguments(true)
        .allowUnknownOption(true)
        .addHelpText('after', `
Safety:
  The default --yolo profile emits --dangerously-bypass-approvals-and-sandbox.
  --no-yolo emits --sandbox workspace-write --ask-for-approval on-request.
  Both profiles preserve persisted hook trust. --dangerously-bypass-hook-trust is forbidden.

Status:
  This surface is EXPERIMENTAL until the K5 Codex parity promotion gate.
`)
        .action(async (name: string | undefined, opts: {
            role?: string;
            issue?: string;
            bead?: string;
            prompt?: string;
            model?: string;
            skill?: string[];
            attach?: boolean;
            json?: boolean;
            yolo?: boolean;
            base?: string;
            newSession?: boolean;
            ns?: boolean;
            window?: boolean;
            pane?: string;
            workers?: boolean;
            windowName?: string;
            session?: string;
            layout?: string;
            follow?: boolean;
            dispatcher?: string;
            overrideHostBudget?: string;
        }, command: Command) => {
            const passthrough = command.args.slice(name === undefined ? 0 : 1);
            await launchCodexWorktreeSession({
                name,
                role: opts.role,
                issue: opts.issue ?? opts.bead,
                prompt: opts.prompt,
                model: opts.model,
                skills: opts.skill,
                attach: opts.attach,
                json: Boolean(opts.json),
                yolo: opts.yolo !== false,
                base: opts.base,
                newSession: Boolean(opts.newSession || opts.ns),
                window: opts.window,
                pane: opts.pane,
                workers: opts.workers,
                windowName: opts.windowName,
                session: opts.session,
                layout: opts.layout,
                follow: opts.follow === false ? false : undefined,
                dispatcherParticipant: opts.dispatcher,
                overrideHostBudget: opts.overrideHostBudget,
                passthrough,
            });
        });
}
