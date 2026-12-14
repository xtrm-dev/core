# Launching: agents as windows in the project's session

Mechanics only: launch syntax, liveness, reaping, specialists, limits. Who launches what and when: SKILL.md "Roles" and the defaults D1, D2 and D10, `references/manager.md`,
`references/lead.md`.

## Tmux placement

Placement is a property of the seat, not of the command: it comes from the user-owned `~/.xtrm/config/launch.json` (override with
`XTRM_LAUNCH_CONFIG`), so the recipes below carry no placement flags. A project states its placement once, at setup:

```json
{
  "version": 2,
  "session": "<project session>",
  "placement": {
    "manager": "new-window",
    "lead": "new-window",
    "board-helper": "group:command",
    "worker": "group:workers",
    "pr-reviewer": "same-window",
    "dispatched": "same-window",
    "default": "new-window"
  },
  "groups": {
    "workers": { "maxPanes": 4, "layout": "tiled" },
    "command": { "maxPanes": 3, "layout": "main-vertical" }
  }
}
```

The launcher resolves a rule by the role asked for, then its identity role, then `dispatched`, then `default`. With no file at all it still does
the safe thing: a seat that dispatches a child places it beside itself (`same-window`, never in the dispatcher's pane), and an operator typing a
launch keeps the pane they typed in. Flags are single-launch exceptions: `--pane <target>`, `--window`, `--window-name <name>`, `--workers`,
`--session <name>`, `--layout <layout>` override the file. `--pane` splits an existing window; `--workers` fills a `workers*` window up to
`workersMaxPanes` (default 4) and rolls over to the next. `xt attach <slug> --fresh --no-attach` starts a new runtime in an existing worktree
(plain `xt attach <slug>` continues it). Vocabulary and the full order: the core repository's `docs/tmux-placement.md`.

## Rule

All agents of a project live in one tmux session, the manager's: the manager window holds the manager and its helpers as panes, each lead has its
own window, every worker is a pane of a tiled `workers` window (at most 4 panes each), never one window per worker. `tmux list-windows` is the
roster the operator sees.

## Dispatch surface (verified 2026-10-24 from `--help` and the MCP schemas)

`xt claude|pi|codex` and `specialist_dispatch` run the host budget gate themselves (`xt budget check`) and refuse with the readings; add no gate call to a launch command. Record the refusal or the readings line in the launch entry.

| Shape | Exact syntax | Notes |
|---|---|---|
| **Worker** | `specialist_dispatch {specialist: "worker", issue_ref}`; next issue of its role: `specialist_reply` / `specialist_resume` | A build that needs its own issue and context (SKILL D1, D10); kept alive and reused; no pane. Stop with `specialist_stop_activation` when its role has no queued work. |
| **PR review** | `specialist_dispatch {specialist: "pr-reviewer", issue_ref[, model_override]}`; new head, PARTIAL fix, next PR of the family: `specialist_reply` | SKILL D5. Claude through `claude-bridge` (Opus by `model_override`) for substantive code; `model_override` to the `opencode-go` or `commandcode` DeepSeek model for docs, guide text, CI-config one-liners, dependency bumps. One reviewer open per PR family; a delta review always goes to the same reviewer. |
| `xt claude` worker | `xt claude <name> --model sonnet\|opus --prompt '/<skill> ... /goal ...' -- --effort low\|medium\|high\|xhigh\|max` | Effort goes after `--`. `--thinking` is dropped with a warning. |
| worker role (`xt`) | `xt claude\|pi <name> --role worker --issue <ref> [--model sonnet\|opus] [-- --effort high]` | `~/.specialists/user/worker.specialist.json` (MMD-3200). Loads this skill and using-specialists at turn 1; Claude default `sonnet`, pi default DeepSeek V4.1 Flash. `--issue` is the prompt. |
| `xt pi` worker | `xt pi <name> --model <provider/id> --thinking off\|minimal\|low\|medium\|high\|xhigh --prompt '/skill:<name> ... /goal ...'` | Default `deepseek/deepseek-v4.1-flash` (provider `commandcode`), thinking high; never Muse Spark (it stops mid-task, operator 2026-10-30). `--skill <name>` repeats. |
| Role session | `xt claude\|pi --role <role> [--issue <id>] [--model ...]` | `--model` overrides the role's; `--issue` and `--prompt` exclude each other. |
| Manager | `xt claude <name> --role manager --issue <ref> --model opus -- --effort high` | The launch role gives the role; any name. Then the session kit ("Session kit" below). |
| Lead | `xt claude <name> --role lead --issue <epic-ref> --model sonnet -- --effort high` | One per workstream; any name. |
| Board helper | `xt pi board-helper --role board-helper` | The only Jira writer; one per project; the launch role gives `board_helper`. |
| Resume, hotfix base | `xt attach <slug\|dir\|branch>` (name only); `--base origin/stable` | Default base is fresh `origin/<default>`. |
| Specialist | `specialist_list` -> `specialist_dispatch {specialist, issue_ref}` (optional `model_override`, `thinking_override`, `epic_context_depth` 1-2) -> `specialist_status {wait_for_change: true, timeout_s: 60}` -> `specialist_reply {message_id, body}` -> `specialist_result {activation_id}` -> `specialist_stop_activation {activation_id, reason}` | One of `issue_ref` or `contract`; the issue must be READY. An inline `contract` needs `parent_ref`. |

**Roles on Claude: pin the model (fri30-coord, 2026-10-31, MMD-3200).** `xt claude --role <role>` takes system prompt and model from
`sp view <role> --raw --surface claude`; the first user message comes from `sp render-task`.
- `~/.config/specialists/user.json` sets most roles to `commandcode/deepseek/...` and cannot set `surface_models`; the `xt` foreign-model
  guard lacks `commandcode`, so Claude refuses the model at turn 1.
- Neither `xt` nor `sp` has an inline system-prompt flag (`xt` rejects `--system-prompt` and `--append-system-prompt` after `--`); write one with
  `sp edit <role> --set specialist.prompt.system _ --file <f>`.
- Rule: launch any role but `worker` on Claude with `--model sonnet|opus`; `worker` pins `surface_models.claude: sonnet`.
- Open fixes (specialists `surface_models` override; core `FOREIGN_MODEL_PROVIDERS`) wait for a design session: do not change the specialists or core
  repos from a project session.

### Session kit

The launch role is the session's role: `--role manager`, `--role lead`, `--role worker`, `--role board-helper` (mapped by the
`launch_roles` setting; `references/setup.md`, "Routing roles"). `--issue <ref>` binds the issue. Right after the launch command, before any message
to the session, the launcher checks the kit and adds what the launch did not give:

```
python3 <pack>/project-management/scripts/pm_session.py show --dir <worktree>      # role (source), project, bound issue, KIT lines, goal
                                                                                  # (launch role from the agent host, or --launch-role <r>)
python3 <pack>/project-management/scripts/pm_session.py init --dir <worktree> [--role <r>] [--issue <ref>]
```

`<pack>` is the pack directory (`~/.xtrm/skills/optional/project-management`); `<worktree>` is the session's worktree, which `xt` creates under
`<repo>/.xtrm/worktrees/`. `init --role` writes the role file `.pm-role` only when the launch role does not already give that role: a session
launched under the shared `project-manager` role, or a running session from before the split. A role file always wins over the launch role.
`init --issue` writes `.substrate-issue`; both files stay out of git (info/exclude). The worker's own first step (`pm_session.py show`,
`references/worker.md`) prints the common goal, so the prompt needs no paste; the contract names the goal section it serves (step 1 below).

### Identity and restore

`xt` exports `XTRM_DISPATCHER_PARTICIPANT` (the participant named by the explicit `--dispatcher <participant>` flag, else the caller's own
`SUBSTRATE_HOLDER` — never discovered from an ancestor process: the name a worker messages and claims by), `XTRM_DISPATCHER_NAME`
(display name) and `XTRM_DISPATCHER_ADDRESS` (its `uds:` socket, when it publishes one); `SUBSTRATE_HOLDER=<name>` is the worker's OWN holder. Values
with neither the flag nor a caller holder are absent. Every launch with `--issue` records the dispatcher on the Issue's ExecutionBinding (`sb provenance dispatch`) and writes the binding id
into `.xtrm/session-meta.json`; `xt attach` restores the dispatcher from that binding, refreshed against live sessions, so a restarted lead is found again.
The values are advisory: they never authorize a claim, a merge, a release or a production change. Check a worker's first journal entry after launch
(`participantId = <name>`), not the pane.

## Launch

- **Code mode (TRIAL, operator 2026-12-02; SKILL D9):** start Claude sessions with `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1` in the
  pane's environment: `xt` forwards only four names (`LAUNCH_FORWARDED_ENV`), so a prefix on `xt claude` does not arrive. Set it in the `env` block of
  the Claude settings the pane reads, or `export` it in the pane before `claude`, and check `echo $CLAUDE_CODE_EXPERIMENTAL_CODE_MODE`; the session loads `/codemode`. Pi has its own code-mode cell; batching
  discipline is the same on both.
- Every launch prints `<session>:<pane_id>`: keep that id, it is the stable target. Window names can repeat (`<runtime>-<slug>`, lower
  case): target the pane id, never the name.
- The worktree is made in the repo of the current directory. Another repo: `(cd ~/dev/<repo> && xt claude <name> --prompt '...')`. `xt codex`
  starts only from the main checkout.
- `--prompt` starts the session; a leading `/<skill>` loads a skill on turn 1. Builder skills:
  `/using-xtrm /multiplexing /engineering-quality /code-graph`. Investigator: `/using-xtrm /multiplexing /service-knowledge /sre-ops`; add
  `/using-substrate` if the runtime lacks it.
- A prompt names skills, the issue ref, "report with `SendMessage` and journal on your issue" and `/goal`:
  `xt claude <name> --prompt '<skills> Resume CORE-2401 and follow its contract. Report with SendMessage and journal on your issue. /goal ...'`
- Verify after launch: `tmux list-windows -t "$S" -F '#{window_name} #{pane_id}'`, then the worker's first journal entry shows
  `participantId = <name>` (`sb journal latest <ref> --json`).
- Address a peer by role or session name (`scripts/route_target.py`, SKILL.md "Roles"), never by socket path. Address a forked session by
  its full marked name (including `⑂`) and keep the Substrate journal as backup: a bare name can reach the offline original.

### Dispatch a builder (worker role)

One issue per task, one contract per scope (SKILL D3); the worker reads `references/worker.md` first and may coordinate specialists and
consult the advisor.
1. **Contract** (the issue is the prompt; a restart resumes from `sb issue resume <ref>`; no `briefs/` folder):
   `sb issue create --project <id> --title <t> --kind task --parent <ref> --scrutiny LOW|MEDIUM|HIGH|CRITICAL --contract <file>`; `validation` is
   `{check}` objects, `output` `{artifact}` objects. The contract is the prompt, so it names files, the branch base (`origin/master`), the tests to
   run and the stop conditions. OUTPUT follows `references/substrate.md` "Two systems, bound files": rulings and reviews go into the journal (`--semantic`)
   and a Jira comment text; a durable document is committed and bound. CONTEXT names the part of the common goal the issue serves
   (`sb issue edit <ref> --context-refs <file|json>` before attesting, naming `<goal document>#<section>`; SKILL.md "Goal").
2. **Attest:** `sb issue attest <ref> --outcome ready --policy default --attested-by <you>`; `sb issue show <ref> --json` must show `readinessState`
   `ready`, `dispatchable` `true`.
3. **Launch** (the launcher runs the host budget gate, SKILL I4): a `worker` specialist, `specialist_dispatch {specialist: "worker", issue_ref: <ref>}`,
   or the next issue to a kept-alive one with `specialist_reply`. For a long-lived builder (SKILL D10), from the main checkout:
   `xt claude <name> --role worker --issue <ref> --model sonnet|opus -- --effort high` or `xt pi <name> --role worker --issue <ref>`.
   Effort defaults to medium: pass high for builders (Opus for maths and data meaning). Pi or Sonnet builder: by the contract's scrutiny (SKILL D2); a
   pi builder needs a tight contract and a first-diff check. Refuse or queue when the launcher
   refuses on the budget or a per-lead cap fails; a new builder launch waits for the operator's word when the operator has ruled so. A start-up line "could not read <ref>" is harmless.
4. **Supervise by exception:** `specialist_status` for a specialist, the pane monitor for an `xt` worker; verify claims against the live tree. A
   different scope means a new issue. When the issue closes: reap an `xt` pane by id, or keep the specialist for its role's next issue.

Another role (`--role executor`) is not a worker: on Claude it must pass `--model sonnet|opus` or the session dies at turn 1. A PR review follows SKILL D5.

### When the launch cannot find your tmux session

After a restart `$TMUX` can be lost, and a placement that needs a session (a configured `new-window`, a group pool) then refuses or falls back with a
reason. Never use a raw `tmux new-window`; restore from your own pane, then rerun in the same shell:

```
p=$$; pane=""
while [ "$p" -gt 1 ]; do
  pane=$(tmux list-panes -a -F '#{pane_pid} #{pane_id}' | awk -v p="$p" '$1==p{print $2}')
  [ -n "$pane" ] && break
  p=$(ps -o ppid= -p "$p" | tr -d ' ')
done
export TMUX_PANE="$pane" TMUX=$(tmux display -p -t "$pane" '#{socket_path},#{pid},#{session_id}' | tr -d '$')
xt claude <name> --prompt '...'
```

No pane found: the launching session is not in tmux; tell the operator.

### Resume a worker

`xt <runtime> <name>` refuses an existing worktree: `xt attach <name>`, then one line, the issue ref and "resume with `sb issue resume <ref>`". Never
re-send the brief.

## The worker's brief is its issue

The issue is the prompt ("Dispatch a builder", step 1); another role's prompt names only the issue ref, skills and `/goal`.

## Prompt hygiene (every worker)

- Ban secret-dumping commands (`env`, `printenv`, `docker inspect` without a format, `cat .env`). Reviewers never `git checkout` in primary,
  manager or lead worktrees: `git worktree add --detach $PM_STATE_DIR/rev-<pr>/wt <sha>`; check `git status` and HEAD after.
- Review and audit roles run READ_ONLY; a writer needs the workspace lease. After send-keys into a Claude pane send `C-m` and check the input line is
  empty.
- Send pi panes a one-line brief path, never a multiline paste: pi submits on the embedded newline and truncates.
- Every review brief includes the review pass the repo requires and a delta-review rule for new heads.
- Say: claim with `--ttl-ms` covering your checkpoint interval, renew at every checkpoint with `sb issue renew <ref>`, claim again only after the
  lease expired.

## Liveness: never leave a worker stale

Check every worker each cycle; every check ends in an action.

| State (xtmux) | Launcher action |
|---|---|
| `running` | none |
| `needs-input` | read the prompt; alert the operator in one line with window and prompt; never approve it yourself |
| `done` | `sb journal latest <ref>`: result written and issue closing, collect and reap; work left, steer |
| `off` / window dead | resume in a new window from `sb issue resume <ref>` |
| `running`, silent | look at the pane; if stuck, steer, then restart from the capsule |

State: `xtmux topology --json` (`agent.state`). Prompt text, silence from `#{window_activity}`:

```
tmux capture-pane -p -t <pane-id> | tail -15
PROMPT='Allow execution\?|y/enter: allow|Do you want to proceed|\(y/n\)|\[y/N\]|Allow project MCP'
```

- Who answers a prompt: the operator answers destructive, privileged or unfamiliar ones. A lead answers a routine prompt only when the operator
  said that class is allowed; it never approves `sudo` and never relays an approval between sessions (SKILL I5).

**Monitors.** A background monitor every 30-60 s over the launcher's windows prints one line per change: `WAITING <window> | <prompt>`,
`DONE <window>`, `DEAD <window>`, `SILENT <window> <seconds>`, keyed on pane id, state in the loop. Match a bare prompt line only (a looser pattern
gave false DEAD alerts); exempt keeper and deploy roles from SILENT. Monitors die with the session: re-arm after every launch, restart or handoff and
list them in the `handoff`. A line is a trigger, not a verdict.

## Reaping: close finished windows

Forgotten windows keep runtimes alive: ten once pushed server load to about 700.
1. Finished means the issue is closed, or `done` with its result collected; confirm `sb journal latest <ref> --kind result` first. Do not close a
   window whose result entry is missing: steer the worker or restart it from the capsule first.
2. Same cycle: `tmux kill-pane -t <pane-id>`; never `kill-window` (one once closed the manager and the operator's monitor pane). Check the id:
   `tmux display-message -p -t <pane-id> '#{window_name}'`.
3. Every `handoff` lists the open windows (`tmux list-windows -t "$S" -F '#{window_name} #{pane_id}'`) with issue refs.

## Specialists and AgentRun

A specialist is a role you call when it adds what your own loop cannot (SKILL D1, D10): one question in, the compact result schema out.

**Specialists**
- Dispatch through the plugin MCP, not the `sp` CLI; `specialist_status` is authoritative. Create the issue under its theme and attest it first: an
  inline `contract` makes a parentless issue and `sb` cannot set a parent later.
- **Keep-alive:** a specialist that finished its issue waits; give it the next issue of its role with `specialist_reply` (it re-reads the new
  contract) or `specialist_resume`. A warm reviewer or builder skips the cold start, which for an Opus reviewer is the largest single cost, and
  a delta review needs the context of the first review. Stop it
  with `specialist_stop_activation` when its role has no queued work; a `pr-reviewer` when its PR family is merged (SKILL D5).
- Default specialists have no network, `gh`, tmux, ListAgents or host writes: that work goes to an `xt` worker. Exception `board-helper` (LOW +
  `execution.lease_waiver`, v1.7.0): per-Issue worktree with `gh pr view/list`, `git merge-base --is-ancestor`, `python3 scripts/jira.py` and `sb`
reads; Jira writes only through the board helper, journal writes only on the order of the manager or the owning lead. A `board-helper`
specialist does not write Jira: it proposes, and the board helper writes on that order (sun01-coord, 2026-11-01); `denied_bash_patterns` enforce it: still no tmux,
  ListAgents, host writes outside the
  worktree, repo edits, production actions or `gh` mutations.
- Long jobs: Claude `Bash` `run_in_background`; Pi `BashBackground` plus `Monitor`; `TaskStop` stops either. Stay silent while healthy, escalate only
  on a problem; read the output file with `read`, never tail it in the turn. Delegated-agent and fusion workflows are retired (CORE-2443 M1,
  host-memory pressure).
- After editing a definition restart the host or rename it: the loader caches.
- A specialist counts toward the host cap of live agent processes (SKILL I4). Before a restart settle or stop each activation; release a stopped one's claim with
  `sb issue release <ref> --holder specialist::<name> --activation <id>`.

**AgentRun**
- Findings are claims: sample-check before acting (a Jira audit run had about 30% false positives).
- Route on the decision's choice value, not its confidence; Jev decisions first for semantic choices, code for exact checks. A run cannot watch
  liveness: the monitor loop does.

## Limits and health

- **Host memory, not worker count, is the hard limit.** On 2026-10-18 three coordinators fanned out subagents running full test suites beside 8 pi
  workers, the databases and feeds: the VPS swap-stormed for 4 hours (load 150, 9 GB swap, memory stall 52%) until the operator killed every Claude
  process.
  - In-process subagents count toward the host budget (SKILL I4); at most one runs tests at a time. Subagents die with their parent: long builds belong in a specialist or an
    `xt` worker.
  - No full suite or `make ci-light` locally while other workers are live: targeted files, one at a time, under `ulimit -v 4000000` and `timeout 600`;
    hosted CI is the full-suite evidence.
  - The launcher runs the launch gate; for fan-out loops run the class gate (SKILL I4) yourself. Do not dispatch when swap use rises or `full avg60` is above 5.
  - Hosted CI shares this VPS: stagger pushes, never re-trigger with empty commits or manual dispatches while runs queue, count running CI jobs in the
    memory check.
- Cap: SKILL I4 (a host cap on live agents is opt-in: off unless the operator sets `agentCap` in the host-budget config; there is no per-lead cap). Quota 429: pause dispatch, tell the operator in one line. Compacting a Pi worker: `references/continuity.md`.
- Reviewer, investigator, release or monitor roles are specialists (or `xt` workers, SKILL D10) with their own issue.
- Naming: a worker is `<story-key>-<slug>` (`PROJ-260-pi-runtime`): branch `xt/<name>`, window `claude-<name>` lower case, so the Jira key reaches
  branches, PRs and commits. Several projects in one config: every launch, timer and lead sets `PM_PROJECT=<name>` (`references/setup.md`, "Several
  projects"); the scripts stop rather than guess. A claim is a lease (about 15 minutes): claim with `--ttl-ms` covering the checkpoint interval, renew
  with `sb issue renew <ref>`.
- Reaping: read the latest handoff's fleet line first; panes the operator owns ("never reap") stay. Superseding a manager or lead: collect its
  full report as a `handoff` entry, take over every live duty, journal the takeover list, then `kill-pane` its panes one by one.
- Pi panes: send `Enter` after `send-keys -l` text and capture the pane to confirm it was submitted.
