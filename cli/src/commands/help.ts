import { Command } from 'commander';

function section(title: string, lines: string[]): string {
    return [title, ...lines, ''].join('\n');
}

export function createHelpCommand(): Command {
    return new Command('help')
        .description('Show rich CLI help in a plain text format')
        .action(async () => {
            const blocks: string[] = [];

            blocks.push(section('XTRM CLI', [
                '  xtrm and xt are equivalent commands.',
                '  Use xt for short workflow commands (xt claude, xt pi, xt end).',
            ]));

            blocks.push(section('USAGE', [
                '  xtrm <command> [subcommand] [options]',
                '  xt <command> [subcommand] [options]',
            ]));

            blocks.push(section('CORE WORKFLOW', [
                '  1) Start a runtime session in a worktree:',
                '     xt claude [name]   or   xt pi [name]',
                '  2) Do your work in that worktree/branch.',
                '  3) If the session closes unexpectedly, re-attach:',
                '     xt attach [slug]',
                '  4) Publish that worktree with:',
                '     xt end',
                '  5) Manage old worktrees when needed:',
                '     xt worktree list | xt worktree doctor | xt worktree clean',
            ]));

            blocks.push(section('PRIMARY COMMANDS', [
                '  xtrm init [options]',
                '    Bootstrap xtrm in this project with a phased installer:',
                '      1. Preflight     — inventory system state (no mutations)',
                '      2. Plan          — show what will change',
                '      3. Confirm       — single gate before all mutations',
                '      4. Machine       — install system tools (sb, pi, pnpm)',
                '      5. Claude        — .xtrm/hooks wiring into .claude/settings.json',
                '      6. Pi            — extensions + packages sync',
                '      7. Project       — sb init, AGENTS.md/CLAUDE.md',
                '      8. Verify        — unified outcome summary',
                '    Options: --dry-run, --yes/-y, --global, --prune, --substrate-dir <path>',
                '',
                '  xtrm update [--apply] [--force] [--strict-registry] [--all-repos] [--repo <path>] [--root <dir>] [--json]',
                '    Routine refresh and repair for xtrm-managed files, runtimes, hooks, skills, and packages.',
                '    Default is dry-run for the current repo; --apply writes changes.',
                '    --force refreshes global payloads; retained for deprecated xt bootstrap.',
                '    --repo targets one repo; --root discovers repos with .xtrm/registry.json.',
                '',
                '  xtrm status [--json] [--check]',
                '    Show status and optionally sync target environments.',
                '',
                '  xtrm clean [deprecated] [options]',
                '    Compatibility cleanup alias; use xt update [--apply].',
                '    Options retained: --dry-run, --hooks-only, --skills-only, --yes/-y',
                '',
                '  xtrm docs --help',
                '    Documentation inspection and drift-check submenu.',
                '    Subcommands: show, list, cross-check, verify',
                '',
                '  xtrm docs cross-check [--days <n>] [--json]',
                '    Validate docs against recent PR activity and closed Issue data.',
                '',
                '  xtrm debug [options]',
                '    Stream xtrm event log (tool calls, gates, session/issue lifecycle).',
                '    Options: --follow, --all, --session <id>, --type <domain>, --json',
                '',
                '  xtrm reset [--yes/-y]',
                '    Clear saved CLI preferences.',
                '',
                '  xtrm doctor [--cwd <path>] [--json] [--check-drift]',
                '    Health check for xtrm-managed surfaces: CLAUDE.md fragments, Cat B',
                '    skills/hooks drift, runtime views, and duplicate canonical names.',
                '',
                '  xtrm review prepare <pr> [--repo <owner/repo>] [--out <dir>] [--json]',
                '  xtrm review prepare --from <base> --to <head> [--out <dir>] [--json]',
                '    Write a review evidence bundle (bundle.json + summary.md): CI rollup and failing logs,',
                '    OCR preflight, impact (codegraph or ast-grep sweep), dead code introduced by the diff,',
                '    and markers added. Read-only and fail-open: a missing tool becomes a not_run entry.',
                '    Exit 2 only for invalid input. Tools: xt doctor lists them under "Review tools".',
                '',
                '  xtrm release prepare [--major|--minor|--patch] [--from <ref>] [--to <ref>]',
                '    Draft the next release from xt reports via the changelog script surface.',
                '    Note: prepare currently depends on specialists issue unitAI-dnmcg to make',
                '    changelog drafting script-compatible.',
                '',
                '  xtrm release publish [--gh-release]',
                '    Publish an already-prepared release: create annotated tag, push commits/tags,',
                '    and optionally create a GitHub release.',
                '',
                '  xtrm claude-sync [options]',
                '    Sync managed CLAUDE.md fragments via XTRM-MANAGED:* sentinels.',
                '    Modes: --check (default, exit 1 on drift), --apply --accept-overwrite,',
                '           --list, --add <fragment>. Use --json on --check or --list for',
                '           machine-readable output. Templated fragments use --repo-name /',
                '           --repo-stats overrides.',
                '',
                '  xtrm help',
                '    Show this help page.',
            ]));

            blocks.push(section('RUNTIME COMMANDS', [
                '  xt claude [name]',
                '    Launch Claude in a sandboxed xt/<name> worktree.',
                '  xt claude install [--dry-run] [--yes/-y]',
                '    Targeted Claude hook repair; routine repair belongs to xt update --apply.',
                '  xt claude status',
                '  xt claude reload|reinstall [deprecated] → xt claude install',
                '  xt claude doctor [deprecated] → xt doctor',
                '',
                '  xt pi [name]',
                '    Launch Pi in a sandboxed xt/<name> worktree.',
                '  xt pi setup [--check] [--yes/-y]',
                '    Interactive first-time credentials setup; --check is retained → xt pi status.',
                '  xt pi status',
                '  xt pi doctor [deprecated] → xt doctor',
                '  xt pi reload [--yes/-y] [deprecated] → xt update --apply',
            ]));

            blocks.push(section('COMPATIBILITY COMMANDS', [
                '  xt bootstrap [--force] [deprecated] → xt update --apply --force',
                '    Compatibility alias retained through v0.13.0.',
                '  xt migrate, xt reset, xt skills, and xt claude-sync remain distinct commands.',
            ]));

            blocks.push(section('WORKTREE COMMANDS', [
                '  xt attach [slug]',
                '    Re-attach to an existing worktree and resume the Claude or Pi session.',
                '    Picks the most recent worktree if no slug is given; shows a picker when',
                '    multiple exist. Resumes with --continue (claude) or -c (pi). Sets SUBSTRATE_HOLDER',
                '    again from the worktree directory name, so the resumed session keeps its Journal identity.',
                '',
                '  xt worktree list',
                '    List active xt/* worktrees with runtime, last activity, last commit, and',
                '    a ready-to-run resume hint.',
                '  xt worktree doctor',
                '    Diagnose nested/prunable/orphaned worktree state and show cleanup commands.',
                '  xt worktree audit-prs [--json]',
                '    Audit PR merge-state for xt worktrees; reports needs-rebase/conflicts/blocked states without modifying branches.',
                '  xt worktree branch-gc [--prefix xt/] [--apply --yes] [--json]',
                '    Dry-run branch cleanup for managed PR branches; deletes only closed/merged PR branches when --apply is explicit, and keeps a released branch whose CLOSED PR left commits off the default branch (see the release log).',
                '  xt worktree restart-audit [--prefix xt/] [--json]',
                '    Startup/cron-safe audit of orphaned dirs, branch/worktree drift, PR attention, and cleanup suggestions.',
                '  xt worktree clean [--orphans] [--dry-run] [--yes/-y]',
                '    Remove merged worktrees; with --orphans also prune stale metadata and orphan dirs.',
                '  xt worktree remove <name> [--yes/-y]',
                '    Remove a specific xt worktree by name or path.',
                '  xt reap --sessions [--apply] [--idle <age>] [--operator <names>] [--json]',
                '    Close the pane of a finished xt worker: its Issue is terminal with a result entry, the agent',
                '    has been idle for --idle (default 15m), and the pane has a recorded launcher that is not',
                '    an operator. Dry run unless --apply. Kills by pane id, then releases the worktree.',
                '  xt reap install-timer [--interval <age>] [--dry-run]',
                '    Install the systemd user timer that runs xt reap --sessions --apply every 5 minutes.',
            ]));

            blocks.push(section('JIRA AGENT IDENTITY', [
                '  xt jira setup [--email <email>] [--site <site>] [--token-file <path>]',
                '    Create the xtrm-bot acli profile from the token file, then install the acli shim.',
                '    Agent processes (SUBSTRATE_HOLDER set, or a claude/pi/codex ancestor) then act in',
                '    Jira as the bot; XTRM_JIRA_AS=operator forces your own account.',
                '  xt jira doctor [--json]',
                '    Check identity.json, token file mode, bot profile, bot login, the shim and that it is current',
                '    (a stale shim reports "run xt jira setup"). Exit 1 on failure.',
                '  xt jira sweep [--apply] [--days <n>]',
                '    List tickets the bot reported without an assignee; --apply assigns them to the bot.',
                '    Agent-created tickets (create, create-bulk) are assigned to the bot by default (shim and jira.py).',
                '  Agent writes through the shim and jira.py are attributable: a comment starts with',
                '    [agent:<holder> | run:<id>] (holder = SUBSTRATE_HOLDER, else <runtime>-<worktree> + "| fallback";',
                '    run = SUBSTRATE_RUN_ID, else 6 hex chars per agent process). Comment create/update get the header;',
                '    create, create-bulk, edit and transition add the label actor=agent (existing labels are kept).',
                '    Not wrapped: --editor, acli run by hand, other write verbs. A missing holder never blocks a write.',
                '    After a shim change run xt jira setup. See docs/jira-identity.md.',
            ]));

            blocks.push(section('HOST BUDGET (CORE-2920)', [
                '  xt budget check [--json] [--subject <text>] [--issue <ref>] [--override <reason>]',
                '    The gate every launch runs: PSI full avg10 <= 10, MemAvailable >= 4 GiB and load1 <= 20. A cap on live',
                '    agents (claude|pi|codex processes plus in-process specialist activations) is OFF unless agentCap is set',
                '    in the config. Exit 0 open, 1 refused (readings and limits printed).',
                '  xt claude|pi|codex ... --override-host-budget "<reason>"',
                '    Launch past a refusal; the reason goes to ~/.xtrm/state/host-budget-overrides.jsonl and, with',
                '    --issue, to that Issue\'s Journal. XTRM_HOST_BUDGET_OVERRIDE=<reason> is the flagless form.',
                '    Limits: ~/.xtrm/config/host-budget.json (XTRM_HOST_BUDGET_CONFIG). See docs/host-budget.md.',
            ]));

            blocks.push(section('AGENT IDENTITY (GITHUB APPS)', [
                '  xt identity env [--json]',
                '    Print this session\'s git author env and role (CORE-2525/2528).',
                '    Name = SUBSTRATE_HOLDER; email = the operator email until the role Apps exist.',
                '    Empty for an operator session, so the load command is always safe.',
                '    KEY=VALUE lines; load with: eval "$(xt identity env | sed \'s/^/export /\')".',
                '  xt identity role-map | token --repo <owner/name> | credential <get|store|erase>',
                '    Role routing (reviewer | coordinator | worker), one-hour App tokens, and the',
                '    git credential helper that answers only for this role\'s App.',
                '  xt identity review-post --repo <r> --pr <n> --body-file <file>',
                '    One formal review. The body carries line 1 "Review by <role> (<model>) at head',
                '    <sha12>" and exactly one "- Verdict: PASS|PARTIAL|FAIL"; head, model and event are',
                '    derived from it, a disagreeing flag is refused, and the tool adds the line-2 marker.',
                '    Agents reach it through the gh shim: plain `gh pr review`.',
                '  xt identity merge-check --repo <r> --pr <n>',
                '    Allow or refuse a merge; called by the gh shim and by the xtrm-review-gate hook.',
                '    Allows only a reviewer-App review at the current head (or PARTIAL plus a Journal',
                '    decision). Override: XTRM_MERGE_GUARD_OVERRIDE=<reason>, coordinator/operator only.',
                '  xt identity marker-derive --argv <json> [--cwd <dir>]',
                '    The marker a create should be born with, derived from --title or the',
                '    current branch, SUBSTRATE_HOLDER and the worker runtime session id, or',
                '    the reason there is none. Called by the gh shim before a create with an',
                '    inline --body: a PR born without a marker cannot be reviewed or merged',
                '    (review-post and the merge guard both refuse it). Fail-open: every skip',
                '    leaves the create byte-identical.',
                '  xt identity marker-check --argv <json> [--cwd <dir>]',
                '    Refuse a gh pr create/edit whose xtrm marker puts a tmux session id',
                '    ($0, $1, $7 - what XTRM_SESSION_ID carries, quoted or not) in run=; the',
                '    refusal names PI_SESSION_ID (Pi) or the Claude session id. Called by the',
                '    gh shim before gh runs, so an agent never creates a PR with a run= that',
                '    cannot attribute it. Fail-open: only a refusal blocks.',
                '    Shims call it with XTRM_MARKER_CHECK_TIMEOUT_MS (ms, 50-60000, default',
                '    4000): a slower call is killed and the create proceeds unexplained.',
                '  xt identity setup | doctor [--json]',
                '    Install/refresh the gh shim, role map and routing reminder; report App and key state.',
                '    The GitHub Apps themselves are operator-created: see docs/github-apps-operator-runbook.md.',
            ]));

            blocks.push(section('SESSION CLOSE', [
                '  xt end [options]',
                '    Rebase onto the default branch, push, open PR, link issues, and optionally clean worktree.',
                '    Options: --draft, --keep, --yes/-y, --dry-run',
                '',
            ]));

            blocks.push(section('NOTES', [
                '  - xtrm init uses a single confirmation before all mutations.',
                '  - Use --yes/-y to skip the confirmation gate.',
                '  - For command-level details, run: xtrm <command> --help',
                '  - For subcommand details, run: xtrm <command> <subcommand> --help',
                '  - For docs workflow details, run: xtrm docs --help',
            ]));

            process.stdout.write(blocks.join('\n'));
        });
}
