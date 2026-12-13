# Continuity

Read after every compaction, before a resume or a day-boundary handover.

- **The manager and the leads compact; the manager hands over at the day boundary** unless the operator says otherwise (operator, 2026-10-31,
  MMD-2331 seq 1913; sun01-coord ruling 2026-11-01: the 24 h rotation stays for leads and workers). The handover is autonomous:
  `references/handover.md`.

- Compact 2-3 times a day at a quiet point, never within 20 min of a window: write a checkpoint `handoff` first
  (`sb journal append <ref> --kind handoff`), compact, re-arm `/goal`. Before a window, hold `breakpoint` past it: call its
  `breakpoint_hold` tool with `until` (`HH:MMZ`, 20 min after the window) and the reason. While held it sends no reminder and does
  not compact, not even past its ceiling; clear your hold early with `{ clear: true }`. An agent's hold lasts at most 6 h; the
  operator's own (`/breakpoint hold`) stands over it.
- **Compact yourself** (operator, 2026-11-17): the manager and every lead decide when to compact, without waiting for the operator.
  - **Claude Code:** the `breakpoint` mod (`packages/claude-breakpoint` in xtrm-dev/core, installed as `breakpoint@xtrm`) does it. It watches the bound issue for natural
    breaks (a `result` or `handoff` entry, a merged PR, the issue closed or the claim released; two `milestone`s), and once the context is past
    its floor (40%, 25% after an idle gap longer than the cache lifetime) and its cooldown (60 min and 15 turns) it reminds the session.
    Call its `checkpoint_and_compact` tool with the handoff: `summary` (the handover itself: SHAs, windows, workers and reap conditions,
    crons, monitors, questions, PRs), `goal`, `next`, `open_promises`, and `completed`/`blocked` lists. It writes the `handoff` entry through
    `sb journal append` and compacts when the turn ends. Past its ceiling (75%) it asks at once. `/breakpoint` asks on demand. It runs in
    any Claude Code session bound to an issue, workers included (a worker's own compaction rule is in `references/worker.md`).
  - **Pi** (and Claude Code without the mod): after the handoff entry, run in one command, then end the turn (the detached shell types
    `/compact` into your own pane once the turn is over):
    ```
    (setsid sh -c 'sleep 20; tmux send-keys -t "${TMUX_PANE:?}" -l /compact; sleep 1; tmux send-keys -t "${TMUX_PANE:?}" Enter' >/dev/null 2>&1 &)
    ```
    The command needs `tmux` outside a sandbox: if your shell runs sandboxed, run it with the sandbox off, or nothing is typed.
  - After the compaction: in Claude Code the post-compact hook prints the resume checklist; a Pi session's resume nudge is below.
- The checkpoint `handoff` carries the goal prompt (key `goal`) and `open_promises[{promise,due_utc,timer_id}]` (operator 2026-11-16,
  XTRM-802/XTRM-804). With `breakpoint` installed its `checkpoint_and_compact` tool takes both as fields of the handoff (only `summary` and `next` are required, so name them); without the mod
  nothing checks it before the compaction. `post_compact.py` step 2 prints that saved goal prompt back for re-injection, with a WARNING naming both seqs when it is stale,
  instead of asking for a rewrite after the compaction; `promise-check.py` (Stop) flags an "I will … <time or event>" promise with no later
  CronCreate and no journal entry naming its key time. Each of them resolves the session's own bound issue (`.substrate-issue`,
  `SUBSTRATE_ISSUE_REF`): a lead gets its workstream epic, never another issue's ref.
- Why: a takeover costs about 4x the output tokens of a compaction recovery, and rotations lost an operator question and moved windows mid-flight.
- Resume: `sb issue resume <ref>` (the epic for the manager, the workstream issue for a lead). Set `SUBSTRATE_ISSUE_REF` to it; bind the
  worktree with `pm_session.py init --issue <ref>` (kept out of git by `.git/info/exclude`); keep a long-TTL claim for the edit gate, renewed with `sb issue renew`.
- **Session hooks** (operator, 2026-10-31) are part of the pack, in `project-management/hooks/`, wired by the operator in
  `~/.claude/settings.json` (`references/setup.md`, "8. Session hooks"). They act by the session role (`scripts/pm_role.py`: role file, launch role,
  then name). Workers and reviewers get no resume steps from these hooks.
   - Checkpoints come from the `breakpoint` mod (above), not a hook: ONE structured `handoff` entry, the handover itself and no file, its
     lists in `summary` and its goal, next action and open promises in their own fields, verified against live state, then the compaction.
   - Promises and operator questions come from the `operator-desk` mod (`packages/claude-operator-desk`): it flags a promise with no timer
     and no journal entry, and an unanswered operator question, and its reminder rides on the next prompt. Without the mod,
     `promise-check.py` (`promise_check_turns`, default 15) and `operator-questions.py` do the same as Stop hooks.
   - `post_compact.py` prints the resume steps after a compaction or a start, then the project's private `post_compact_extra` text file (its
     own fleet rules); with `post_compact_nudge` true it also types `post_compact_nudge_text` into `$TMUX_PANE`.
   - `action_gate.py` blocks the gated actions (merges, launches, attests, dispatches) until the session has re-read its role references.
   - Hooks load at session start: open `/hooks` once or restart. Pi sessions do not run these hooks: their checkpoint comes from their own goal.
- **billion-context (bili) pilot** (operator, 2026-10-31; sun01-coord first, review 11-01): launch through the per-session launcher, never
  `bili plugin install claude` (it writes the global `~/.claude/settings.json` and disables auto-compact in every Claude session).
   - Config `~/.config/billion-context/claude-coordinator.json` (1M window, nudge every 150k, forced fold at 70%; pi sessions keep the default
     config); restart script as scratch under `$PM_STATE_DIR/bili-pilot/`.
   - Fold rules (MMD-3017 board lane): fold at a boundary, many ranges in ONE `compress` call; keep decisions, GOs, windows, open questions, verbatim
     keys, SHAs, ids, UTC times, contract lines, paths.
   - Never fold an unapplied WORD or the contract you work against; a summary is not authority; recover with `search_context`, then `decompress`.
- **Compress only raw ranges, at a boundary, when context needs it** (operator, 2026-11-01, after sun01-coord folded mid-turn): your context shows
  past calls as shortened previews, so never call one truncated or correct without the operator's terminal or the tool input.
   - Pasting a preview or any text with an ellipsis as a summary destroys the original; the tool answers `applied` and `acp_status` shows nothing.
   - Name ranges by message ids (`mNNNNN`) you see in full, never block ids; write full summaries, no `…` or `...`.
   - Install the PreToolUse guard `compress_guard.py` (matcher `mcp__bili__compress`) in `.claude/settings.local.json` before launch; until then
     make no `compress` call.
   - Recovery: `decompress {blockId, full: true, toFile}`.
- **A Pi session (or a Claude Code one without `breakpoint`) compacts at a clear checkpoint with `/compact` sent into its pane through tmux**,
  by itself, its lead or the manager. After compaction the session gets a resume nudge (`sb issue resume <ref>`, renew the claim with `sb issue renew <ref>`, report);
  the sender's post-compaction steps include it.
- Session crons survive compaction, not process exit. Background sleeps die at the task cap (30 min for Monitor, about 2 h for bash); use
  `systemd-run --user` transient units for durable timers.
- `/new` in an `xt pi` pane drops its messaging name, skills and background tasks: the resume line re-loads skills (`/skill:<name>`), re-exports
  `SUBSTRATE_HOLDER`, names the handoff entry; the worker re-arms its own timers; tell peers the new name.

## Lead rotation

A lead compacts at a clear checkpoint and rotates at 24 h or when its context is rotted. It writes a `handoff` entry first, then launches
its successor itself on the same issue with `--role lead` (syntax: `references/launching.md`, "Dispatch surface") and checks the successor's kit
(`pm_session.py show --dir <worktree>`). The outgoing lead releases its claim, the successor claims, the outgoing deletes its own role file if it
has one (`pm_role.py clear --dir <its worktree>`) and exits, and the successor reaps it, as in `references/handover.md`. A lead launch prompt and
resume line say: "Load project-management; read references/lead.md first." Branch `xt/<name>`; session and holder names match; the
`<epic>-<area>-lead` name is a convention and the routing fallback.

## Park and wake (operator ruling, 2026-11-22; CORE-2764, CORE-2765)

A lead that only waits for hours holds about 0.85 GB for nothing. `scripts/pm_park.py` parks it and wakes it later from a systemd user
timer, which outlives every session (a cron held by a session dies with it).

- **Who parks:** the manager, to relieve a lead; a lead itself, after it has told the manager its intention and wake (`--self --manager-told`).
  A lead does not park inside two hours of a GO or production duty, nor while it owns live children. Workers and specialists are not parked.
- **Park:** write the `handoff` entry as your last action on your issue, then
  `pm_park.py park <name> --ref <ref> --role <role> (--at <UTC> | --check '<cmd>' --deadline <UTC>) [--reason ...]`. It refuses unless the
  handoff is the session's last entry on `<ref>`, `--self` comes with `--manager-told`, and a wake is set. It writes
  `$PM_STATE_DIR/parked/<name>.json`, creates one timer, journals `park` on `<ref>` and prints the pane to close. Verify the record
  (`pm_park.py list`), then close the pane. Post one Jira comment for the whole park batch through the board helper.
- **Wake:** `--at` wakes at the time. `--check` runs `<cmd>` on every timer fire: exit 0 wakes, exit 1 means not yet, any other exit, a
  timeout or the `--deadline` wakes anyway and the `wake` entry says why. A shut launch gate (load1 15, memory PSI full avg10 10,
  MemAvailable 4 GB) retries later and never skips. The wake writes `parked/<name>.digest.md` (`sb issue resume`, journal entries since
  the park, answers-inbox rows naming the session, merged PRs), opens a tmux window in the same worktree, starts a FRESH session of the
  same runtime, name and role (not `--continue`), pastes the respawn nudge, then journals `wake`. After 3 failed attempts it journals a
  `blocker` for the manager. Stop a wrong park with `systemctl --user stop pm-park-<name>.timer`.
  When `pm_park.py` wakes a parked lead, it starts `xt attach <worktree> --fresh` in the recorded `session:window` when that window still
  exists. If the window is gone, omit the explicit target and let the project's block in `~/.xtrm/config/launch.json` choose the destination:
  the `worker`, `lead` and `manager` keys place a re-launched seat (`references/launching.md`, "Tmux placement"). Do not join panes or apply
  layouts by hand.
  A `--check` command is stored and journaled verbatim: never put a credential in it. Transient timers do not survive a reboot:
  `pm_park.py list` marks a parked record whose unit is missing (`MISSING`); re-park it or wake it by hand (`wake <name> --force`).
- **Peers write to the journal of a parked session's issue, not to its socket:** a message to a dead socket is lost. `route_target.py --team`
  shows parked sessions on a `parked` line. The woken session reads the handoff and the digest, finds the manager and tells it it is back.
- **Launch role at park:** `park` reads the session's `@agent_role` (and `@agent_issue`) from its pane and refuses when the pane is not readable; then pass `--launch-role <role>` (or `none` for a bare launch). The wake restarts with that role and gives `--issue` only when the pane had one.
- **Instance settings** (pm_config): `park_launch` (EXTRA runtime arguments, passed after `--`; default none: the wake starts the session with `xt attach <worktree> --fresh`, so the environment, runtime arguments and pane options are those of a normal xt launch), `park_xt` (the xt binary, default `xt`),
  `park_max_attempts`, `park_retry_s`, `park_nudge_delay_s`, `park_check_timeout_s`, and the gate limits `park_gate_load1`,
  `park_gate_psi_full`, `park_gate_mem_gb` (defaults as above; tune them to the host's core count).
