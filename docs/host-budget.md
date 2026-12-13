# Host budget (I4)

A launch runs only while the host has room. `xt claude`, `xt pi`, `xt codex` and the
specialists dispatch run one gate themselves and refuse with the readings when it fails
(CORE-2920). A coordinator adds no gate call to a launch command.

## Readings and limits

| Reading | Source | Refuses when | Default |
|---|---|---|---|
| Memory pressure | `/proc/pressure/memory`, `full avg10` | above the limit | 10 |
| Available memory | `/proc/meminfo`, `MemAvailable` | below the limit | 4 GiB |
| Load | `/proc/loadavg`, first field | above the limit | 15 |
| Live agent processes | `/proc/<pid>/comm` of this user's `claude`, `pi`, `codex` | at or above the cap | 18 |

A reading that cannot be taken fails closed. The gate does not run on a host without `/proc` (not Linux).

The limits live in `DEFAULT_HOST_BUDGET` (`cli/src/core/host-budget.ts`). One optional file overrides
them: `~/.xtrm/config/host-budget.json` (or the path in `XTRM_HOST_BUDGET_CONFIG`) with the keys
`psiFullAvg10Max`, `memAvailableMinGb`, `load1Max`, `agentCap`, `agentComms`. A bad entry keeps its default and prints a warning.

## Commands

- `xt budget check [--json] [--subject <text>] [--issue <ref>] [--override <reason>]` runs the gate.
  Exit 0: open. Exit 1: refused. The specialists dispatch calls this command, so both share one config and one override record.
- `xt claude|pi|codex ... --override-host-budget "<reason>"` launches past a refusal.
  `XTRM_HOST_BUDGET_OVERRIDE=<reason>` is the same override for a path with no flag (`xt attach`, the specialists host).

## Override record

Every override appends one line to `~/.xtrm/state/host-budget-overrides.jsonl` (time, reason, subject, holder,
failing readings). With an Issue (`--issue`, or the launch's `--issue`) it also writes a Journal `decision` entry on that Issue.
The launch prints whether each write succeeded.

## Scope

Only launch-time refusal is enforced here. The fan-out gate (load1 <= 10, concurrency <= 2), the production-job gate
and the retry contract stay in the project-management doctrine (I4).
