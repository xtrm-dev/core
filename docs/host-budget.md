# Host budget (I4)

A launch runs only while the host has room. `xt claude`, `xt pi`, `xt codex` and the
specialists dispatch run one gate themselves and refuse with the readings when it fails
(CORE-2920). A coordinator adds no gate call to a launch command.

## Readings and limits

| Reading | Source | Refuses when | Default |
|---|---|---|---|
| Memory pressure | `/proc/pressure/memory`, `full avg10` | above the limit | 10 |
| Available memory | `/proc/meminfo`, `MemAvailable` | below the limit | 4 GiB |
| Load | `/proc/loadavg`, first field | above the limit | 20 (operator, 2026-12-03) |
| Live agents | processes plus in-process activations (below) | at or above `agentCap` | **off** (opt-in) |

### The agent cap is opt-in

Operator decision 2026-12-13: the shared host runs about 29 agents, so a default cap of 18 would refuse every launch. `agentCap` is `null`
by default: the count is read and shown in the readings line, and never refuses. Set `"agentCap": <n>` in the config to enforce it
(a launch is refused when `n` or more agents already run; `null` turns it off again). The memory and load gates stay on.

A reading that cannot be taken fails closed. The gate does not run on a host without `/proc` (not Linux); the launcher prints one line saying so.

### What the agent count measures

`agents` = live processes of this user whose `/proc/<pid>/comm` is `claude`, `pi` or `codex`, minus executables under
`agentExcludeExePrefixes` (default `/usr/lib/chatgpt/`, the ChatGPT desktop app's `codex` servers), plus the in-process
activations that live specialists hosts report.

- Every `xt` pane is one `pi` or `claude` process. Every Claude-bridge activation is one child `claude` process. Both are counted as processes.
- A Pi-runtime activation runs inside its specialists host (a `bun` MCP server, or the Pi process itself) and has no process. Each host writes
  `~/.xtrm/state/live-agents/<pid>.json` = `{"schema":"xtrm.live-agents.v1","pid":<host pid>,"inProcessActivations":<n>}` (directory override
  `XTRM_LIVE_AGENTS_DIR`) and removes it on exit. The gate sums the files whose pid is a live process of this user and ignores the rest.
  A host reports only activations without a child process, so nothing is counted twice.
- Operator sessions (a Claude desktop session, the operator's own `pi`) are counted: they use the same memory.

### A reading the host does not have

A kernel without PSI has no `/proc/pressure/memory`. The gate then refuses with `reading_unavailable` and names the key that resolves it:
`"notApplicable": ["psi"]` in the config skips that reading (also `memAvailable`, `load1`, `agents`). A skipped reading is not read and not
evaluated; the readings line shows `n/a(config)`, the refusal lists it, and a passing launch prints one dim line naming it (`XTRM_HOST_BUDGET_QUIET=1` silences that line only; the test suite sets it).

The limits live in `DEFAULT_HOST_BUDGET` (`cli/src/core/host-budget.ts`). One optional file overrides
them: `~/.xtrm/config/host-budget.json` (or the path in `XTRM_HOST_BUDGET_CONFIG`) with the keys
`psiFullAvg10Max`, `memAvailableMinGb`, `load1Max`, `agentCap` (number or `null`), `agentComms`, `agentExcludeExePrefixes`, `notApplicable`. A bad entry keeps its default and prints a warning.

## Commands

- `xt budget check [--json] [--subject <text>] [--issue <ref>] [--override <reason>]` runs the gate.
  Exit 0: open. Exit 1: refused. The specialists dispatch calls this command, so both share one config and one override record.
- `xt claude|pi|codex ... --override-host-budget "<reason>"` launches past a refusal.
  `XTRM_HOST_BUDGET_OVERRIDE=<reason>` is the same override for a path with no flag (`xt attach`, the specialists host).

## Override record

Every override appends one line to `~/.xtrm/state/host-budget-overrides.jsonl` (time, reason, subject, holder,
failing readings). With an Issue (`--issue`, or the launch's `--issue`) it also writes a Journal `decision` entry on that Issue.
The launch prints whether each write succeeded.

## Placement

The launcher runs the gate after the cheap argument, placement and repository checks and before the first resource (worktree, branch, pane)
exists. An argument the launch refuses on its own (an invalid layout, a nested worktree) therefore records no override. Later checks still run
after the gate: role resolution (`sp view`, unknown role, coordinator checks) and, for codex, runtime and path checks. A launch that one of
them refuses can have recorded an override first.

## Scope

Only launch-time refusal is enforced here. The fan-out gate (load1 <= 10, concurrency <= 2), the production-job gate
and the retry contract stay in the project-management doctrine (I4).
