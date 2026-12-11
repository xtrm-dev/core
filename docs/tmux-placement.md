# Tmux placement

Status: CORE-2802, CORE-2826, CORE-2843. Scope: where a new seat opens its pane — `xt claude`, `xt pi`, `xt codex --window`, and `xt attach --fresh`.

This document is the single placement rule. It never moves or kills an existing pane; placement applies to new launches only.

Coverage, stated exactly, because the surfaces differ:

- `xt claude`, `xt pi` and `xt attach --fresh` apply the rule in full: the target session, then the role rule inside it.
- `xt codex --window` applies the whole rule to its own surface (`$TMUX` is no longer required, and order 3 counts); it always opens a new window, because codex has no role-rule flags.
- `xt codex` without `--window` keeps its own behaviour: it creates its own session named `codex-<name>` (or `role-codex-<role>-<issue>`), outside this rule, and records no session identity. Changing that launch is a separate issue.

## The rule

The target session is resolved in this order. The first source that resolves wins.

| Order | Source | How it resolves |
|---|---|---|
| 1 | Explicit flag | `--session <name>` (or `--pane <id>`/`<session>:<window>` for a pane target). A `<session>:<window>` target names the session itself, so the caller needs no session of its own. |
| 2 | The dispatcher's own session | In order: `$TMUX_PANE` (the pane the launch runs in), `$TMUX` (the client's session), `XTRM_SESSION_ID`, `XTRM_SESSION_NAME`, `XTRM_PARENT_SESSION_ID`, `XTRM_PARENT_PANE_ID`. Each value is confirmed with one `tmux display-message` query against the socket that identity came from, and skipped when stale or unconfirmed. |
| 3 | The configured default | `session` in `~/.xtrm/config/launch.json` (or the file named by `XTRM_LAUNCH_CONFIG`). |
| 4 | A new session | Last resort only, when a flag or a role rule asked for a session and none resolved. The launcher writes one warning to stderr: `warning: no tmux session to place this launch in; launching a new session instead`. A plain launch that asked for no placement outside tmux creates its session without a warning, because that session is the product, not a fallback. |

### The socket decides what an id means

A pane id (`%3`) and a session id (`$1`) are unique only inside one tmux server. Confirming `%3` against the default server would confirm a different pane that happens to share the number, which is how a launch lands in an unrelated session.

So order 2 also resolves the socket, and every query of that step runs against it: the socket of `$TMUX`, else the value of `XTRM_SESSION_SOCKET`. The launcher records that variable for the seats it creates — `xt pi`, `xt claude`, `xt codex --window` and `xt attach --fresh`; a bare `xt codex` records no session identity at all, and `xt attach` rebuilds the identity of an existing seat. When neither names a socket, no identity at that step is trusted — even a `%3` the process carries — and the launch falls through to order 3, saying why on stderr:

```text
warning: %3 names a tmux session, but the server it belongs to is unknown; not placing this launch in it (set $TMUX or XTRM_SESSION_SOCKET)
```

A plain launch with no role rule stays silent in that case, for the same reason order 4 stays silent. A launch with a role rule or a flag speaks, because it asked for a placement.

Each cause writes its own note, so one launch can print two — a dropped socket, then the last resort:

```text
warning: /tmp/tmux-1000/coord is recorded as this seat's tmux server, but nothing answers there; creating on the default server
warning: no tmux session to place this launch in; launching a new session instead
```

That pair appears only when nothing else names a session: an identity whose server is unknown, no `session` in the launch config, and a role rule or flag that needs one.

A recorded socket that nothing answers on is dropped for the whole launch, with that note and no other effect:

```text
warning: /tmp/tmux-1000/coord is recorded as this seat's tmux server, but nothing answers there; creating on the default server
```

Dropping it matters more than the note. `tmux -S <path> new-session` does not fail on a path that holds no server: it starts one there, so keeping a dead socket would create a seat on a phantom server that nothing else can see. After the drop the launch creates on the default server (or on the socket of an explicit target), and the create verb and every later call — the pane options, the published identity, the cleanup — carry the same binding. A failed launch cleans up on the socket it created on, never on the default one.

Order 2 is why a child lands in its parent's session even when the launch process has no `$TMUX`: a dispatched agent, an in-process specialist, the app and a remote caller keep the pane id, the socket and the exported identity of the session they live in, and the parent session recorded by CORE-2801 (`@agent_parent_session` / `XTRM_PARENT_SESSION_ID`) participates in the same order.

Inside the target session, the existing role rules apply:

| Role rule (`placement` in `launch.json`) | Result inside the target session |
|---|---|
| `same-window` | A pane split into the window the dispatcher's pane lives in (`$TMUX_PANE`, else `XTRM_PARENT_PANE_ID`), so a thread stays in one window. A full window overflows to the same name, numbered (`chains-2`), when `groups["same-window"].maxPanes` is set; by default it never overflows. |
| `window` / `new-window` | A new window in the target session, named by `--window-name`, else by the seat name. |
| `group:<name>` | A pane in the first `<name>` window of the pool with capacity, else `<name>-2`, `<name>-3`, … `groups[<name>].maxPanes` decides capacity (default `workersMaxPanes`), `groups[<name>].layout` the layout. |
| `workers` | The `workers` pool: the same rule with the name `workers`. |
| `window:<name>` | A pane in the window `<name>` of the target session, created when missing. Like `workers`, the name is a pool base: `<name>` fills first (up to `workersMaxPanes`), then `<name>-2`, `<name>-3`, … A pane already in an existing `<name>` window is split; a missing one is created with `--layout`. |
| `pane:<target>` | The named pane or window of the target session. |
| `current` | The caller's own pane. It needs `$TMUX`; without `$TMUX` the launch opens a window in the resolved session, and a new session as the last resort. |
| `session` | A new session of its own. |

A launch with no explicit flag resolves its rule in one order: `placement[<the role asked for>]` (`--role pr-reviewer`), `placement[<its identity role>]` (`reviewer`), `placement.dispatched` when a launched seat is the caller, then `placement.default`.

With no rule at all the caller decides, and this is the placement default the launcher itself owns: a **launched seat** that dispatches a child places it with `same-window`, beside the dispatcher, because a seat must never take its dispatcher's pane; an **operator** typing the launch in their own shell keeps the caller's pane (`current`) when `$TMUX` is set, and otherwise opens a window in the target session or, silently, a new session. A configuration is needed only to overrule that default, for example to pool workers into `group:workers` or to give every lead its own `new-window`.

`same-window` is the thread view's rule: a dispatched seat joins the window its dispatcher works in. It falls back to a window of the resolved session when no dispatcher window can be found (no pane identity, a dead pane, an unreachable server), and says why on stderr.

A rule that cannot be honoured, or one the file cannot parse, is reported and ignored; the launch continues with the next rule in the order, never with a silent substitution.

`--window` needs a session, not a client: a caller without `$TMUX` whose session order 2 resolves may use it, and `--window --session <s>` needs neither. `--window-name <name>` on its own means `window:<name>`: it joins or creates that named window in the resolved session. With `--window` it only names the new window.

### Placement without a tmux client (CORE-2826)

A caller with no attached client — the thread app host is one: it runs with `--no-attach --json`, no `$TMUX` and no exported identity — places a launch through the flags alone. Each flag reaches its target on the server named by `XTRM_SESSION_SOCKET`:

| Flag | Target |
|---|---|
| `--pane <session>:<window>` | A pane split into that window of that session. The session comes from the target, so no caller session is needed. |
| `--pane %<id>` | That pane, on the recorded socket. |
| `--window [--session <s>] [--window-name <n>]` | A new window in `<s>`, named by `--window-name`. |
| `--window-name <n>` alone | A pane in `<n>` of the resolved session, created when missing; overflow is `<n>-2`. The session comes from the same order, and the flag is refused without one. |
| `--new-session` | A new session named after the seat. |

Every one of them accepts `--json` with `--no-attach`, and the outcome names what the server holds: `identity.session_name` and `identity.tmux_session_id` of the session the pane is in, `identity.pane_id` of the created pane. A placement into an existing session reports `authoritative_mutation.kind = interactive-session.pane-placed` for a pane and `interactive-session.window-created` for a window, with `tmux.pane.created` or `tmux.window.created` as its side effect, never `tmux.session.created`. That side effect names the resource the verb created: the pane id for a pane, the window id for a window, with the pane id still in the `identity` block. An unsupported combination is refused before any side effect — no worktree, no branch, no pane:

```text
  ✗ --window requires a tmux session: run inside tmux, launch from an agent whose session is known, or set "session" in the launch config
  ✗ --pane requires a tmux session: pass <session>:<window>, or set "session" in the launch config
  ✗ --workers requires a tmux session: run inside tmux, launch from an agent whose session is known, or set "session" in the launch config
  ✗ --window-name requires a tmux session: run inside tmux, launch from an agent whose session is known, or set "session" in the launch config
  ✗ --json requires --no-attach
```

A bare `--pane <window>`, `--workers` and `--window` each name a window of a session. With no session resolved there is no target, and the launcher refuses the flag instead of creating a session it did not ask for; it states the refusal alone, without first announcing the session it would not create. A role rule in the launch config (`"placement": {"worker": "workers"}`) states a preference rather than a target, so it keeps the announced fallback of order 4; the refusal applies to the flags the caller names. With `--json` the refusal is a `xtrm.command-outcome.v1` object with `status: "rejected"`, `runtime` naming the runtime that refused, `reason_code: "pane_target_requires_session"`, `"workers_requires_session"`, `"window_name_requires_session"` or `"window_requires_session"`, and no side effects.

A server whose global `after-new-window` or `after-split-window` hook needs a client — for example `refresh-client -S` — runs that hook after the pane exists and reports the hook's failure as the create verb's exit status (`no current client`). The launcher does not lose the pane: when the verb printed a pane id and that pane exists on the placement socket inside the session the placement resolved, the launch continues with one warning and reports the pane. A create that printed no such pane still fails. The `--json` outcome carries the same fact as a `tmux.create.hook-reported-failure` side effect with status `degraded`, so no reader depends on a warning stream.

### Following the placed pane (CORE-2843)

A targeted placement — `--window`, `--workers`, `--pane`, `--window-name` or a `window:<name>` rule — normally prints `<session>:<pane_id>` and exits. When the caller is interactive, it then moves that caller's tmux client to the placed pane: the session, its window and the pane are selected, on the socket the launch used. `switch-client -t <session>` selects the session, then the placed pane's window and pane are selected, so the operator lands in the new seat rather than in the session's previous window.

It follows only when all of these hold:

- the launch runs inside `$TMUX` (there is a client to switch; outside tmux the existing attach/new-session behaviour is unchanged);
- `--no-attach` is not given (a dispatcher must keep its own client);
- `--json` is not given (the app host has no client and reads the outcome);
- stdout is a TTY (a script capturing the line is not interrupted);
- `follow` is true — the default. `--no-follow` or `"follow": false` in `launch.json` opts out.

A non-interactive caller is never switched. The three calls are best-effort after the seat exists: the launch has already succeeded, so a client that disappeared does not turn it into a failure.

### A failed launch takes back what it created (CORE-2827)

A placement that fails after provisioning must not leave the worktree, its branch or a pane behind: the next launch of the same name would collide with them. The launcher takes them back in the failure path, in this order:

1. The pane this launch created, killed on the launch's own socket. A session kill states the session this launch created, so a launch that never created one cannot end a same-named session.
2. The worktree, with `git worktree remove --force`, only when this launch created it.
3. The branch with `git branch -D`, only when the branch did not exist before the launch.

A launch that continues in a reused worktree removes none of it: that tree may hold work this launch did not create. Every failure after provisioning throws to one rollback site, so a failure path cannot forget the cleanup. The same rollback runs on `SIGINT`, `SIGTERM` and `SIGHUP`, and only until the runtime is live in its pane: from that moment the handlers still exit but destroy nothing, so a later interrupt cannot remove the tree the runtime is working in.

The rollback states what it took back, and stays silent only when it took nothing:

```text
  ↩ rolled back: killed pane %12; removed worktree /repo/.xtrm/worktrees/core-xt-pi-fix and branch xt/fix
```

A branch that existed before the launch is named as kept, and never deleted. The codex launcher applies the same branch rule.

Three validations run before any resource exists, so their refusal has nothing to roll back: an explicit `--pane <target>` is probed with `list-panes -t <target>` on the placement socket; `--parent <session>` is resolved on that socket; and the placement flag combinations are checked. A target the server does not hold, or a parent it does not know, is refused by name.

```text
  ✗ tmux target 'nosuchsession:0' does not exist on the tmux server at /tmp/tmux-1000/private; nothing was created
```

A probe that cannot answer is not a missing target. When `list-panes` fails for any other reason — no server on the socket, a transient error, a missing binary — the refusal says it could not inspect the target and quotes tmux's own message:

```text
  ✗ could not inspect tmux target 'operator:1' on the tmux server at /tmp/tmux-1000/default: no server running on /tmp/tmux-1000/default; nothing was created
```

A `--window` or `--workers` placement resolves its session from the caller's identity, which the placement rule has already verified on that socket; when its create still fails, the rollback above applies.

## Configuration

`~/.xtrm/config/launch.json` (schema version 1 or 2; version 2 adds `groups`). `XTRM_LAUNCH_CONFIG` names a different file.

```json
{
  "version": 2,
  "session": "operator",
  "workersMaxPanes": 4,
  "follow": true,
  "placement": {
    "manager": "new-window",
    "lead": "new-window",
    "worker": "group:workers",
    "pr-reviewer": "same-window",
    "dispatched": "same-window",
    "default": "window"
  },
  "groups": {
    "workers": { "maxPanes": 4, "layout": "tiled" },
    "leads": { "maxPanes": 3, "layout": "even-horizontal" }
  }
}
```

`session` is optional. When it is absent, a launch outside every session named above creates one session per launch, as before. `follow` is optional and defaults to true; `"follow": false` is the same opt-out as `--no-follow`. A dispatch never follows, even with `follow` on: the client belongs to whoever is watching the dispatcher.

A value the file does not accept (a misspelt rule, a bad `groups` entry) is reported by key on stderr and skipped, so one typo cannot block every launch of every role. The file itself must still parse, and `version` must be 1 or 2.

## Examples

A lead pane in session `operator` launches a worker. The launch shell has no `$TMUX`:

```text
xt pi worker-core-2802 --issue CORE-2802
# $TMUX_PANE = %3 and XTRM_SESSION_SOCKET = /tmp/tmux-1000/default
# both belong to $0 (operator); the pane is confirmed on that socket
# placement: worker -> workers; workerMaxPanes 4
# result: a new pane in operator:workers
```

A caller in another project's session stays in that session:

```text
# $TMUX_PANE = %9, which belongs to $1 (other-project)
xt pi worker-x --role worker
# result: a new pane in other-project:workers, never in operator
```

Two servers both hold a `%0`; the socket decides:

```text
# $TMUX_PANE = %0, XTRM_SESSION_SOCKET = /tmp/tmux-1000/coord (server A)
xt pi worker-y
# result: a pane in A's session, and server B's session untouched
```

A cron job or a CI runner with no session and no configured default:

```text
xt pi nightly --no-attach
# stderr: warning: no tmux session to place this launch in; launching a new session instead
```

## Identity

The parent session a child records is `@agent_parent_session` (`XTRM_PARENT_SESSION_ID`). The launcher takes it from `--parent` when given, else from the dispatcher environment of CORE-2801, else from the session this rule resolved. Pane options and the full identity schema are in [agent-identity.md](agent-identity.md).

## A note on tmux format strings

tmux rewrites a TAB inside a format argument to `_` under a non-UTF-8 locale (`LC_ALL=C`: `display-message -p '#{session_id}\t#{session_name}'` returns `$0_operator`), while a UTF-8 locale preserves it. Every tmux format in the launcher therefore separates its fields with `|`, which tmux never rewrites; a TAB-separated listing arrives collapsed and a live pane or session reads as missing (CORE-2811).

## Tests

- `cli/src/tests/tmux-placement.test.ts`: the resolution order, one case per source and per socket rule, with `env: {}` or an explicit env so a case never depends on the host. It also covers `window:<name>` creation, joining an existing window, `<name>-2` overflow and `workersMaxPanes`, the `follow` default and config opt-out, and the empty-name refusal for a `window:` value.
- `cli/src/tests/launch-rollback.test.ts`: an interactive targeted launch drives `switch-client`, `select-window` and `select-pane` on the launch socket, and `--no-attach`, `--json` or `--no-follow` drives none; then the mocked failure paths of the real `launchWorktreeSession`. A refused `--pane` target creates no worktree and no branch and issues no create verb; a failed window create removes the worktree and the branch this launch made; a failed `new-session` never kills a session it did not create; a reused worktree survives the failure untouched.
- `cli/src/tests/tmux-placement-noclient.test.ts`: a private tmux server with no attached client, carrying the operator's `refresh-client -S` hooks. `--pane <session>:<window>`, `--window --session` and `--new-session` each place the pane where asked under `--no-attach --json`, the outcome names the real session id, name and pane, the placed pane carries the placement identity, a refused combination leaves no worktree, branch or pane, and a create that placed nothing still fails.
- `cli/src/tests/tmux-detached-output-session.test.ts`: the shipped listing format and the shipped `xt pi --json` launcher argv against a private tmux server, so a TAB separator that the operator's tmux collapses fails the test instead of silently reporting the detached session as gone.
- `cli/src/tests/tmux-placement-session.test.ts`: private tmux servers under a private `TMUX_TMPDIR`. It creates and then joins a `window:<name>` group and checks the `<name>-2` overflow against real tmux. The resolver gets the caller's environment only, never a binding, and its runner fails any call it did not expect to be bound — so the test fails on a tree whose placement does not bind. A caller without `$TMUX` places a worker in `operator:workers`, four launches fill the window, the fifth rolls over to `workers-2`, a caller in a second session stays in that session, two servers that both hold `%0` are told apart by their sockets, a dead recorded socket creates on the default server without starting a server at the dead path, an identity with no known socket is refused, and the last resort writes the warning.
- `cli/src/tests/codex-worktree-session.test.ts`: `xt codex --window` binds its window to the resolved session without `$TMUX`, takes order 3 when the caller carries no identity, and refuses a caller whose session nothing resolves.
- `cli/src/tests/worktree-session-beads-noise.test.ts`: a failed launch on a private socket cleans up on that socket — every `kill-*` and buffer call carries `-S <socket>`.
- `cli/src/tests/worktree-session-identity.test.ts`: an identity the server does not answer for is not opened in, and a plain launch outside tmux writes no placement warning.
- Launcher tests that reach tmux through a stub assert the socket on every bound call instead of discarding the binding, so a call that loses it fails the test.
