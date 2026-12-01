# Fleet window-dispatch (same-session variant)

For coordinated bounded work — an epic, a wave of related Issues, a batch of verification jobs — dispatch workers as **windows inside the current tmux session** instead of as fresh top-level tmux sessions. Native messaging is identical either way; the difference is inventory, cleanup, and cognitive load.

**When it fits.** A parent coordinator drives 3–10 short-to-medium-lived workers whose lifetime is bounded by the current task. Not for long-lived independent peers that must outlive the coordinator, and not when workers must survive an accidental parent-session kill — those still want separate sessions.

**Canonical recipe: `xt <runtime> <slug> --window`.** Run it from the coordinator's own shell
(the agent's Bash tool), at the main repo root. It opens a detached window `<runtime>-<slug>` in
the caller's tmux session and prints `<session>:<pane_id>`. Because the coordinator runs `xt`
itself, `xt` resolves the dispatcher and exports to the worker, with no typing:

| Variable | Value |
|---|---|
| `SUBSTRATE_HOLDER` | `<slug>`; overrides the coordinator's own value |
| `XTRM_DISPATCHER_PARTICIPANT` | `--dispatcher <participant>` when given, else the caller's own `SUBSTRATE_HOLDER`: the name a worker addresses by `SendMessage` and claims by; never a display name and never an ancestor |
| `XTRM_DISPATCHER_NAME` | display name of the live session holding that participant, else the participant itself |
| `XTRM_DISPATCHER_ADDRESS` | `uds:<messagingSocketPath>` of that live session, when it publishes one |
| `XTRM_PARENT_SESSION_ID`, `XTRM_PARENT_PANE_ID` | the coordinator's tmux session and pane |

The launch also records the dispatcher on the Issue's ExecutionBinding (`sb provenance dispatch --dispatcher-participant/--dispatcher-session`), and remembers that binding's id in the worktree's `.xtrm/session-meta.json`. After a pause, `xt attach` restores the dispatcher from THAT binding, refreshed against the live sessions by participant: a restarted lead is found again, and an absent one leaves the keys absent. It never adopts the attacher's own dispatcher, and it does not fall back to "the newest binding on the Issue", so two workers on one Issue each get their own. A binding participant that is not a Substrate label, or a registry name carrying control characters, is omitted rather than exported (CORE-2740).

`XTRM_SESSION_ID` and `XTRM_PARENT_SESSION_ID` are tmux **session** ids (`$0`, `$1`,
`$7`), and every window in one session shares the same value — five windows of
session `xx` all carry `$1`. They identify the session, never a worker. The
worker's own run identity is its runtime session id: `PI_SESSION_ID` for Pi, the
Claude session id for Claude. A PR marker's `run=` takes that id, never
`XTRM_SESSION_ID` (CORE-2619; the `gh` shim refuses a `$N` run=).

Without `--dispatcher` or a caller `SUBSTRATE_HOLDER`, every dispatcher value is absent: launch never inspects an ancestor process and never inherits `XTRM_DISPATCHER_*`. A host that started under `env -i` therefore cannot stamp a dispatcher it did not declare.
The worker's session-start primer names the dispatcher and the reply address.

**Manual recipe (no dispatcher identity).** The recipe below makes the tmux server, not the
coordinator, the parent of `xt`, so the dispatcher stays unknown. Use it only when `--window`
is unavailable.

**Canonical recipe (proven).** Run from the parent's shell. `xt claude` / `xt pi` refuse to create nested worktrees, so the launch command MUST `cd` to the main repo root before invoking `xt`. New windows must be created empty then sent the command; `tmux new-window "cmd"` runs the cmd in the window's default shell and exits when it returns, which kills the pane before the agent boots.

```bash
SESSION=$(tmux display-message -p '#{session_name}')
MAIN=/path/to/main/repo/root      # NOT a worktree — nested worktrees are refused
SLUG=worker-slug                  # short kebab-case; becomes window name

tmux new-window -t "${SESSION}:" -n "$SLUG" -d
PANE=$(tmux list-panes -t "${SESSION}:${SLUG}" -F '#{pane_id}' | head -1)
tmux send-keys -t "$PANE" \
  "cd $MAIN && xt claude --issue $BEAD --prompt 'Read /tmp/.../brief.md and execute it exactly.'" Enter
```

(`--issue` binds the Issue to the launched session; `--bead` is a deprecated alias.)

For `xt pi`, replace `xt claude` with `xt pi --model <name>`; skill loading uses `/skill:<name>` in the prompt.

**Landmines actually hit and fixed.**

- **Zsh `:l` parameter modifier eats the target.** `"$SESSION:$SLUG"` becomes lowercased garbage. Quote as `"${SESSION}:"` (with braces) and pass the slug separately, or use `"${SESSION}:${SLUG}"`.
- **Nested-worktree refusal.** `xt claude` / `xt pi` explicitly refuse to create a worktree from inside an existing worktree. Always `cd` to the main repo root first, even when the current shell is already there — a stale `PWD` after a session pause can lie.
- **Inline command in `new-window`.** `tmux new-window -d "cmd"` exits the pane when `cmd` returns; the agent never boots visibly. Create the window empty, then `send-keys` the command so the shell persists.
- **Peer name collisions and roster drift.** `ListAgents` timestamps can be stale and peer entries can vanish while a process is still running. Trust the pane capture and the durable work state (Issue Closure, PR opened) over the roster when they disagree.

**Prompt shape.** Keep the initial prompt single-line; put the load-bearing instructions in a brief file and use a pointer prompt like `Read /tmp/.../brief.md and execute it exactly.` The tmux `send-keys` fallback rules still apply: never multiline-paste, never embed `$(...)` or backticks in a sent shell string.

**Ping-back.** Every worker's brief MUST identify the parent coordinator by its stable native peer name (visible in `ListAgents`) and require SendMessage on: start, each meaningful state change (Issue close, PR opened, block, escalation), and final completion. Silence is not a disposition.

**Kill / reuse.** Finished workers → `tmux kill-window -t "${SESSION}:${SLUG}"`. To reuse a window for the next task, send `/exit` (or Ctrl-D twice) to the running agent, `rename-window` to the new slug, then `send-keys` the next `xt` command. Killing and spawning fresh is safer; reuse is fine when the same pane's shell state is desirable.

**Do not use for.** Long-lived independent peers, cross-machine workers, or anything you need to survive the parent tmux session dying. Also do not use when the workers themselves need to spawn further windows into the same tmux session — nested fleet-mode has not been evaluated.

**Cleanup.** `tmux list-windows -t "$SESSION"` is the whole inventory. No `list-sessions` sweep needed.
