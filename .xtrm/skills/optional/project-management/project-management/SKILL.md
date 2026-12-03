---
name: project-management
description: >
  Coordinate a multi-week engineering project with Substrate as the only record and Jira as
  the operator view. One manager session per project and one lead session per workstream plan,
  dispatch workers as tmux windows, audit, and keep /goal alive; a board helper is the only Jira
  writer. Use when starting, resuming or handing over a project or a workstream; when turning a
  list of fixes into themes, sprints and worker contracts; or when the operator asks for a project
  status in Jira. Not for implementing code (workers do that), single issues (use planning), or
  production windows themselves (use the project's release skill, production-ops).
index:
  paragraphs:
    - {id: roles, title: "Who does what", when: "Choosing manager or lead mode; deciding who owns a GO, launch, review, close, Jira write or operator message"}
    - {id: two-systems, title: "The rule: two systems, bound files", when: "Deciding where anything is written; scratch versus durable documents"}
    - {id: shape, title: "Shape of a project", when: "Creating epics, themes, stories, sprints"}
    - {id: start, title: "1. Start", when: "Starting a project"}
    - {id: run, title: "2. Run", when: "Journaling, PRs, reviews, closes, Jira status moves"}
    - {id: fleet, title: "3. Workers (fleet)", when: "Dispatching or supervising agents: when a split is justified, preflight, caps (rules 1-3)"}
    - {id: goal, title: "4. /goal keeps everyone alive", when: "Writing manager, lead or worker goals"}
    - {id: continuity, title: "5. Continuity", when: "Compaction, resume, handover, session hooks, bili"}
    - {id: modes, title: "Modes", when: "Choosing Light vs Full"}
    - {id: pitfalls, title: "Pitfalls", when: "Before fan-out, Jira creates, approvals"}
    - {id: operations, title: "Daily operations", when: "Rules 14-58 (48-50 are the slim way, 44 the reviews, 58 verification); manager.md holds the daily items"}
    - {id: eval, title: "Evals", when: "Before and after any change to this pack or to a role prompt"}
  paths:
    - {path: references/instructions.md, when: "Lost, new to the system, or explaining it to a human: the whole system end to end, what to run", see: [roles, two-systems, run]}
    - {path: references/manager.md, when: "Acting as manager: rhythm, crons, production windows, operator talk, status board, merges, wind-down", see: [roles, operations, run]}
    - {path: references/lead.md, when: "Launching, resuming or acting as a workstream lead", see: [roles, operations]}
    - {path: references/worker.md, when: "Every worker, at launch and after every compaction", see: [fleet]}
    - {path: references/launching.md, when: "Launch syntax, liveness, reaping, specialists, limits (mechanics only)", see: [fleet]}
    - {path: references/handover.md, when: "Manager handover to the next day's manager, in order", see: [continuity]}
    - {path: references/continuity.md, when: "Compaction, resume, handover, session hooks", see: [continuity]}
    - {path: references/eval.md, when: "The reference coordination tasks, how to run them twice and compare before and after a change", see: [eval]}
    - {path: references/project-start.md, when: "Starting a project; creating epics, themes, stories, sprints", see: [shape, start]}
    - {path: references/setup.md, when: "First-time setup of the pack: tools, settings, config file, secrets, routing roles, session hooks, pm_check.py", see: [start, roles]}
    - {path: references/substrate.md, when: "Contract, issue, journal, claim renewal, links command syntax", see: [start, run, continuity]}
    - {path: references/jira.md, when: "Jira fields, windows, ticket description, comments through post-guard, batch log, transition ids", see: [shape, run]}
    - {path: references/worked-example.md, when: "Full worked pass before acting", see: [start]}
    - {path: references/agentrun.md, when: "Board-scale audit; read the STATUS box first", see: [run]}
    - {path: scripts/jira.py, when: "Jira REST reads, moves, links, attachments (never comments)", see: [run]}
    - {path: scripts/post-guard.py, when: "Every Jira comment; --mention-first for the operator", see: [run]}
    - {path: scripts/route_target.py, when: "Addressing the manager, a lead, the board helper or the team by role", see: [roles]}
    - {path: scripts/pm_park.py, when: "Park a long-idle lead and wake it by time or event (references/continuity.md, Park and wake)", see: [roles]}
    - {path: scripts/pm_session.py, when: "First step of every session and after compaction: role, bound issue, kit, common goal", see: [roles, operations]}
    - {path: ../journal-search/SKILL.md, when: "Finding where something was decided, reported or handed off without knowing the issue", see: [run]}
---

# Project coordination

A project is work of days or weeks that needs several workers. The manager and the leads plan, dispatch, audit and decide; workers build;
reviewers review. Neither the manager nor a lead builds or reviews code. Before a critical or unexpected decision, ask the advisor (Agent, Opus,
read-only) with VERIFIED/UNVERIFIED facts and numbered questions. It counts toward the 2-subagent cap and does not replace verification.

**Lost?** `references/instructions.md` explains the whole system end to end. **First-time setup.** The pack holds no instance data: the Jira site,
project key, Substrate prefix, epic, repo, operator identity, status names and paths are settings (env var or
`~/.config/xtrm/project-management.json`). Read `references/setup.md` and run `scripts/pm_check.py` before the first command; below, `$PM_*` and
`$JIRA_*` name those settings. **Rule numbers are stable ids.** A retired number is not reused; the numbers missing below were merged or deleted by
CORE-2866 (map: `references/instructions.md`, "Retired rule numbers"). **Slim way (operator, 2026-11-07).** Rules 48-50 batch by code area, merge on arrival
and batch the rulings; where an older rule is heavier, they win.

## Who does what

Operator, 2026-11-01 and 2026-11-17: less micro-management. Leads decide and journal; the manager rules at its hourly read (rule 40). One lead per
workstream (2026-10-31). Roles come from the launch (`--role manager|lead|worker|board-helper`; `.pm-role` file, then name, as fallbacks:
`references/setup.md`, "Routing roles"). Every session starts with `scripts/pm_session.py show` (`references/launching.md`, "Session kit").

| Role | Owns | Does not |
|---|---|---|
| **Manager** (Opus, one per project) | Production GOs (window, promotion, deploy), release windows, merges that deploy, ride a promotion or span workstreams, calendar, escalations, advisor and quant rulings, the operator channel (rules 15, 36), keeping the team staffed: launches the leads, the board helper and its own successor (`references/handover.md`). Reads every lead journal once per hourly cycle and rules there (rule 40). | Route messages between peers, launch builders, write fix lists, relay reviews, tail operator inboxes, ask a lead for status, acknowledge a message, send a lead more than one message per cycle. |
| **Lead** (Sonnet high, one per workstream) | Its workstream end to end: build order, agents within caps, rule-44 reviews, fix lists, reaping; self-GO inside the workstream; merges its own master-only PRs (rule 49); closes its own Substrate issues and orders its own Jira moves through the board helper (rule 54); settles a cross-workstream dependency with the other lead directly. Opens each batch with the no-trust audit. Decides, journals, and wakes the manager only by rule 40. | Merge a PR that deploys or rides a promotion, write Jira, wait for an answer it does not need. |
| **Board helper** (`xt pi board-helper`, role `board-helper`) | The only Jira writer (an `@operator` comment too, rule 36), on the order of the manager or the owning lead, with before/after re-reads. Decides alone where each operator comment goes (no routing table). Sends close-sweep mismatches to the owning lead; to the manager only items with no workstream parent (rule 54). | Mutate Jira on its own; let other agents write Jira or read the operator inbox. |
| **Worker** (a kept-alive `worker` specialist, or `--role worker`) | One attested issue at a time: build, run its own tests, journal, `result`; closes it when the contract grants closure (rule 54). | Pick its next issue, review its own PR, write Jira. |

**Address peers by role or name, never by socket path:** `scripts/route_target.py manager|board_helper|lead|--team`, else `SendMessage` to the
session name.

## Read-when index (references are NOT loaded with this skill; open what the trigger names)

- Start and every compaction: `pm_session.py show`, your role file (`manager.md`, `lead.md`, `worker.md`), `launching.md`. Lost: `instructions.md`.
- Manager: window, cron, report §1, §3, §6, §11; production window §4, §5; operator, cleanup, wind-down §8, §10, §12, §13; `handover.md`.
- Status board: `status-board-keeper` (rule 14). New project: `project-start.md`, `worked-example.md`. Board audit: `agentrun.md`. Merge, close,
  link repair: `substrate.md` "Merges: the review at the exact head", "Links and the close gate". Evals: `eval.md`.

## 3. Workers (fleet)

**Mandatory fleet rules (operator, 2026-10-23: they were ignored).** Re-read this section and "Daily operations" after every compaction and every 4 h.

1. **Fewer, richer agents** (operator, 2026-12-02, from the Anthropic article "Building agents: when to fold subagents into your main agent loop",
   2026-10-22; replaces the 2026-11-17 ruling that made specialists the default for most work, and the 2026-10-29 rule 6 "MUST delegate heavy and critical work").
   - **Default: the work stays in the lead's or worker's own loop**, with skills and tools (`/code-graph`, `service-knowledge`, `sb`, `gh`,
     targeted tests). No agent per task, per role or per problem type.
   - **A subagent, specialist or second session is allowed only for:** (a) context overload you measured (the loop degrades, the read or output is
     large; measure with `ccusage` or the transcript, not by impression); (b) real parallelism with disposable contexts; (c) black-box verification
     (a reader with no stake in the author's reasoning: review, adversarial test, quant ruling, rule 58); (d) permission isolation (a role that must
     not write, or has no network); (e) one agent cannot choose its tools, or its prompt holds conflicting rules. Write the letter in the dispatch.
   - **Split by context, never by role or problem type.** A split task needs little from the rest and returns a compact result.
   - **A call is a tool call, not a handoff.** Input: the issue ref and one question. Output: the shared result schema (verdict, evidence refs, risks,
     follow-ups: `docs/specialists/handoff-schema.md`), never a conversation. The caller checks the conclusion against live data before it acts (rule
     40, "Verify").
   - **No summary chain.** Where a Substrate record already holds the state, pass refs (issue, journal seq, PR head SHA), not a retelling: each retelling
     loses facts and wakes a reader.
   - **Shape, when a split is justified** (syntax: `references/launching.md`, "Dispatch surface"): a `specialist` (kept alive and given the next task
     of its role; stop it when none is queued); a native subagent for a one-off read; `xt claude` only for what a specialist lacks (a session the
     operator talks to, `gh`/push/docker with long ownership, tmux, Jira); `xt pi` for light continuous work (default
     `commandcode/deepseek/deepseek-v4.1-flash`, never Muse Spark). State model and effort: Opus or Sonnet high for heavy reasoning, Sonnet for routine.
2. **Run the budget preflight before ANY launch** (worker, specialist, subagent) and keep its line:
   ```
   read l1 _ </proc/loadavg; f=$(sed -n 's/^full avg10=\([0-9.]*\).*/\1/p' /proc/pressure/memory); echo "preflight $(date -u +%H:%MZ) load1=$l1 nproc=$(nproc) psi_full_avg10=$f agents_host=$(ps -u "$USER" -o comm= | grep -cxE 'claude|pi')"
   ```
   - **2.2 Gate by action class** (advisor, 2026-10-28; operator row open):
      - Merges and promote-merge: memory gate only (PSI full avg10 <= 10, MemAvailable >= 4 GB), read in the same command.
      - Launches: load1 <= 15 plus the memory gate. Fan-out and per-item loops (a loop of per-item local CLI calls is fan-out): load1 <= 10,
        concurrency <= 2, one bulk read where possible.
      - Production jobs: memory gate, fail closed; log load1; refuse above 2 x nproc.
   - **2.3 Caps** (operator, 2026-10-24; host cap 2026-11-13):
      - Per lead: 3 live agents it launched (specialists and `xt` sessions alike), 2 subagents, 1 test run. The manager launches no builders:
        its agents are the leads, the board helper and its helpers; 2 subagents.
      - The cap counts every live agent process (idle sessions included), not issues; `agents_host` counts the whole host. Over a cap: refuse, reap
        first.
      - Host cap (operator, 2026-11-13): up to 18 live agent processes at any hour while the memory gate holds (PSI full avg10 <= 10, MemAvailable
        >= 4 GB) in the same command as the launch; the load1 <= 15 launch gate still applies. A launch that would pass 18 is refused.
   - **2.4** Put the preflight line in the launch journal entry. Reap an `xt` worker 2 h after its last result; stop an idle specialist when its role has no queued work (a `pr-reviewer`: when its PR family is merged, rule 44).
3. **Save context and tokens.**
   - Fresh context per scope (operator, 2026-10-30): a new scope gets its own contract. An `xt` session ends with its scope. A kept-alive specialist
     keeps its role, not its scope: it takes the next issue of its role through `specialist_reply` and re-reads the new contract first.
   - Same scope may stay with the same worker (operator, 2026-11-04, cost): a fix lane on the same PR, a delta fix after review, or the next issue on
     the same files. The worker writes its `result`, runs `/compact`, claims the next issue and journals `continues-from <old ref>`. Guards: the lead
     assigns the next issue; one claim at a time, the done report on the old issue first; at most 3 issues or the 60% context line per worker; the
     reviewer checks the diff against the new contract's SCOPE.
   - The manager and leads compact; they do not rotate by context percentage (operator, 2026-10-31): rule 35 and `references/continuity.md`.
   - Routine Opus steps at effort low; rules in skills, not CLAUDE.md; disable unused MCP servers.

Many items judged alike are an AgentRun workflow (`references/agentrun.md`), never per-item API loops. Every worker gets its own attested issue; the
contract is its brief. Roster, placement, reaping, identity, leases, naming, `PM_PROJECT`, liveness: `references/launching.md`. Never leave a worker
stale: each cycle check every window and act. The operator answers destructive or privileged prompts. A session that cannot continue hands its remainder
to a named owner and releases its claim.

## Daily operations

Each rule was learned from a failure or an operator ruling; where an older rule is heavier, rules 48-50 win. The daily items (rhythm, crons, windows,
operator talk, cleanup, handoff, merge lists) are `references/manager.md` §1-§15 and `references/lead.md`.

14. **Status board** (operator, 2026-10-26; skill `status-board-keeper`): one page, data changed only through its store by the `status_board_sync` timer
    and the keeper (an hourly Haiku subagent given the cycle's verified facts). Never a republish or a daily page. The keeper copies, never judges.
15. **Pending operator items are Status board `questions` rows** (operator, 2026-10-28): doc `<manager or lead name>`, rows `{id, ref, by, q, rec, why}`,
    one row per question, refreshed after 5 turns without follow-up, removed once answered. The `operator-desk` mod (or, without it,
    `hooks/operator-questions.py`, XTRM-763) reminds after N silent turns (default 5) and names `scripts/pm_question.py add|refresh|close --ref <ref> --q <text> --rec <text>`, which
    writes the Substrate blocker/decision AND the row. Cron prompts start with `[cron`.
16. **Worker audits and research become review pages** (operator, 2026-10-28, 2026-10-31): skill `here-now`, never a Claude artifact; the project's visual
    style skill (light grey page, white cards). Point the `questions` row at it; a file path is not a deliverable.
17. **Keep the bases synced** (operator, 2026-10-28): a `systemd-run --user` timer every 10 min fast-forwards the manager and lead worktrees and the primary
    master to `origin/master` (hold the primary when the range touches `config/`); check it hourly, run it after every merge. New worktrees start from
    fresh `origin/<default>` (CORE-2340; `--base` overrides).
18. **Rules go into this skill, not private memory** (operator, 2026-10-28); commit in `~/.xtrm`, through a worker if the edit boundary blocks the path.
    A rule a tool or guard can enforce goes into the tool or guard, not prose. A new rule replaces the rule it supersedes in the same commit (no appended
    exceptions: the article's "Frankenprompt"); one change at a time, measured by `references/eval.md`. The manager owns this skill's cross-cutting quality.
19. **DRY is per target:** `make promote` ignores `DRY=1` and opens the real PR; only `make promote-merge` honours it. Read the target first.
20. **Every time comes from `date -u`, and every cron or GO prompt names the band** (operator, 2026-11-07): a GO/DRY comment citing load1, PSI or free
    memory writes the UTC time beside it, read in the same command. Name the restart band by its DST label as the repo's DEPLOY.md defines it (CDT or
    CST), never a bare UTC hour.
21. **Prefer a hotfix to a promotion when stable must take one change:** branch from stable, cherry-pick, PR into stable, deploy, back-merge the same day
    from a branch cut at stable (`git push origin origin/stable:refs/heads/backmerge/<ref>`), never `stable` as head (`delete_branch_on_merge: true`
    deleted `stable` on 2026-10-30).
23. **Gate by cost; never skip silently** (operator, 2026-10-28): light work (board cycles, Jira scans, keeper) gates on memory only; heavier classes use
    rule 2.2. A refused gate arms a retry in the same command (gate-watch under a <=25-minute Monitor, or the next background wake); the entry names
    reading, retry task id and deadline; no retry id means a skip. `$PM_LANE_DIR/gate.py --mode check|watch` (exit 0 open, 1 shut or unknown, 2 timeout).
24. **Before `/new` on a pane owning loops or timers, stop them at a planned boundary or write the restart into the handoff and resume line.**
27. **Several changes per night** (operator, 2026-11-04): a night, halt or window carries several changes, of any service, each a row of the plan with
    its own pre-written verify check and rollback. Capacity or a real conflict is the only reason to move a second change. Image changes first, then
    config, applied separately with verify between (a swap script allows one swap per halt). A `deploy-watcher` or `production-monitor` specialist
    watches from the reopen to +60 min, reading Prometheus through mcpq and health checks; the plan names the executor and attribution order.
29. **The manager is Opus, with advisor and quant rulings; all else is Sonnet or pi, except reviews (rule 44):** leads Sonnet high, builders Sonnet or
    `xt pi` by rule 40, board helper and light fixes on `xt pi`. A PR depending on data meaning (timezones, roll rules, bar semantics) also needs an
    Opus quant ruling before GO-ready.
30. **On "usage limit reached", 429, 401 or a stall** (2026-10-28; operator 2026-10-30: "when one stops working, we just switch it"): switch to a working
    provider, journal it, do not ask or park; if none works, pause launches and tell the operator in one line. After the reset send each pane "limit
    reset; resume from your last journal entry; renew your claim; report". Default `commandcode` DeepSeek V4.1 Flash; `opencode-go` second (operator, 2026-12-02: it replaces the 2026-10-30 "opencode-go unused" note, because DeepSeek reviews are now routed there).
31. **Pane monitors check liveness, not geometry, and match prompts, not words:** `#{pane_dead}`, pane existence, "usage limit reached", `401: {`;
    prompts `Allow execution?`, `Do you want to proceed`, `(y/n)`, `[y/N]`. A closed pane shows in `tmux list-panes -a -F '#{pane_id}'`. Re-arm after
    each launch or reap.
33. **Service knowledge first** (2026-11-23): `knowledge_evidence_for_files` before reading service source, `knowledge_search` before grep,
    `knowledge_status` if stale, `knowledge_drift` after changes; service facts go into the pack's update flow, never this skill or `DEPLOY.md`; each stable promotion needs a journaled `service-knowledge-sync` from the stable SHA,
    its claims checked against that code. **Code-structure evidence** (operator, 2026-12-02: GitNexus is retired): `/code-graph`: `ast-grep` for code
    shapes; the CodeGraph CLI (`codegraph callers|impact|affected`, gated on `codegraph status --strict`) for call chains and blast radius.
34. **A window's PASS/STOP criteria come from a traced artefact** (PR-head output plus a live read-only count), never a message; store its path in the
    window (2026-10-29: a message-stated "64 or 61" accepted a STOP case; the traced output showed 61).
35. **Lessons and rotation.** Paste a SHA in a GO, merge or journal entry from `gh`/`git`, never type it. Read the latest handoff's fleet line before
    reaping a pane: operator-owned panes stay. The outgoing launches the successor and the successor reaps the outgoing (`references/handover.md`);
    leads and workers rotate at 24 h, the manager at the day boundary (`references/continuity.md`). Traps: `references/manager.md` §14.
36. **Operator attention goes to Jira with a mention** (operator, 2026-10-30): one comment starting `@operator`, posted only by the board helper through
    `scripts/post-guard.py <KEY> <file> --run <WORD> --mention-first` (`jira.py` refuses comment posts). A worker sends the text to its lead (none: the
    manager); on the lead's or manager's order the board helper posts it. Plain words: what and why, recommendation first, links to every artifact; the
    owner also keeps the `questions` row (rule 15). Worker side: `references/worker.md` section 2.
37. **Every dispatch points the worker to its rules** (operator, 2026-10-30): each launch prompt, specialist contract and post-compaction resume line
    names `project-management` and `references/worker.md`. The attested contract is the prompt (`references/launching.md`, "Dispatch a builder").
39. **Token economy** (operator, 2026-10-30), binding for all:
   - Chat output is minimal ASD-STE100: state, decision, next step. One script per step, filtered in the script, returning counts and matching lines.
     Peer messages: one fact per line, pointers not pastes.
   - **MANDATORY: batch tool calls, the same discipline on Claude and on pi.** Independent calls go in one step: one codemode cell (skill `/codemode`:
     `Promise.allSettled`, filter in the cell, return the digest) where code mode is on, else parallel calls in one message and chained shell
     commands. Dependent or destructive steps stay in their own call.
   - **Code mode is a TRIAL** (operator, 2026-12-02): launch Claude sessions with `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1` in the pane's environment
     (`xt` forwards only four names into a pane, so a prefix on `xt claude --window` does not arrive: set it in the `env` block of the Claude settings the pane reads, or `export` it in the pane before `claude`, and check `echo $CLAUDE_CODE_EXPERIMENTAL_CODE_MODE` in the session; adding the name to `LAUNCH_FORWARDED_ENV` is an `xt` follow-up). Measure: tokens per hourly cycle (session total tokens from `bunx ccusage@20.0.48 session
     --since <YYYYMMDD> --json`, divided by session hours) for the manager and each lead, the day before and the first day after; record it as a
     `finding` on the project epic. The manager keeps or drops it from that measurement. A session started without the variable says so in its first
     journal entry.
   - Every ~3 h rank sessions by cost (`ccusage`, top 6) and act on the top one. The manager and leads compact at a clear checkpoint (a decision batch, a
     window close, a handoff entry), never mid-window; in Claude Code the `breakpoint` mod finds the checkpoint (a natural break past its 40% floor; at its 75% ceiling, the next quiet point), elsewhere context size (~150k) is a cue to find one, not a trigger. A lead whose context may be
     rotted rotates at a checkpoint: handoff entry first, then a fresh session.
   - When only time-gated work remains, arm ONE background wake and end the turn. Re-homed duties carry their premises as UNVERIFIED: check the one
     load-bearing premise with one command; drop the duty when stale.
40. **Report by journal, message by exception** (operator, 2026-11-04; 2026-11-17: a manager sent 388 messages in 34 h; every message wakes the receiver
    and costs a full read of its context). The single source for who wakes whom:
   - A lead decides inside its workstream, journals the decision, and messages the manager only for what cannot wait for the hourly read: a production
     anomaly, a data-correctness finding, a blocker it cannot settle, a decision due within 2 h (a window or promotion GO). Proposals, merge-ready and
     merged records, done, status and progress go to its journal. The manager reads every lead journal once per hourly cycle (`sb journal since <ref>
     <seq>`), rules in one batched message per lead or not at all, never asks for status, never acknowledges. A worker messages its lead for the lead's
     wake reasons and for a decision, a contract conflict or a scope deviation. A secret exposure, a usage limit, a provider stop or shared state you changed by mistake is a blocker.
   - **No relays** (rule 1): the journal and the issue hold the state; a message carries a pointer (issue ref, journal seq, PR head SHA), not a retelling
     of a journal entry, a review or a result. Ask before answering: a peer message that needs no decision gets no reply.
   - **Verify.** Every peer claim and specialist result gets one live read (git, `gh`, the tree, a test, the system) before it drives an action or reaches
     the operator.
   - Before you wake the manager, ask the advisor (kept alive, reused) and journal its answer. Measure your own cost with `ccusage` or
     `scripts/pm_wakes.py` (wakes by source, messages sent and received): gaps, contradictions and wasted work are findings.
   - The manager or the owning lead orders Jira by intent (what, why, which rows); the board helper words it and journals ids once per batch. Dictate
     comment text only for an `@operator` comment. A faster way toward the goal changes the schedule: do it, journal it, order the board to match the same
     day; never wait for a successor.
   - The contract is the main lever on builder quality, for pi more than for Sonnet: a clear, well-scoped issue (`/planning`, `/substrate:using-substrate`);
     a pi builder gets tight SCOPE and VALIDATION, a check of its first journal entry and first diff, and a rule-44 review.
41. **Reconstruct the window lineage before every deploy or window GO** (operator, 2026-11-04: "no work that might be newer, already merged, or
    planned"). The manager and the owning lead, at the 60-minute check and again just before the make target:
   - Run `scripts/window-lineage.py --repo <repo> --service <service-registry key> --vehicle <SHA> --term <service word>` (read-only).
   - Answer from its output: (a) the vehicle is on stable and carries the newest commit for those paths that should ship; (b) each newer master commit on
     the paths is named "rides the next promotion", or the window waits for it; (c) each open PR on the paths is `stack` (ships in this window under rule
     27), `after` (a later window, named) or `conflict` (stop and rule); (d) planned Substrate issues and Jira windows on the same service do not
     supersede or reorder this window.
   - Put the four answers in the GO entry. A GO without them is not a GO. gh or sb failure prints UNKNOWN, never zero. The script once printed a false 0
     open PRs (MMD-3928): pass a literal `--paths`, or answer (c) with `gh`.
43. **Prerequisite check is the GO owner's duty (operator, 2026-11-05: "not mechanically merging whatever a 3 weeks old session decided").** Before a
    window is scheduled, at its T-60 and before every GO or merge, the manager (or the lead, for a self-GO inside its workstream) proves each
    precondition is DONE now, with one live read per precondition (running image or env, table, flag, PR state, CI, gate result), never from the ticket,
    an old ruling or a peer report.
   - Write the list in the GO entry: precondition, live evidence, UTC time. One unmet or UNKNOWN precondition = no slot, or NO-GO and re-slot with the
     missing item named and owned. Old decisions are inputs, not authority: re-check their premise against today's code and production.
   - Upstream infrastructure (CI runners, images, tokens) is a precondition too: a stalled build is diagnosed and fixed at once, not waited on.
44. **Reviews** (operator 2026-11-06, seq 2885, 3023; three paths 2026-11-13; revised 2026-12-02: kept-alive delta reviewers, Claude only for substantive
    code, DeepSeek for the rest; the single source for review paths). Merge-ready needs an `xtrm-reviewer[bot]` review at the exact head with "Ledger
    check: exit 0" (the merge guard refuses a merge without one).
   - **Substantive code gets the Claude `pr-reviewer`:** code, scripts, schema or config that changes runtime behaviour, data meaning, production or
     security, and agent doctrine (role prompts, this pack's rules). Path, in order: the `pr-reviewer` specialist through `claude-bridge` (`model_override`
     for Opus on HIGH/CRITICAL, data-meaning, production or schema PRs); the native `reviewer` subagent in PR review mode (it sets `XTRM_ROLE=reviewer` on
     every `gh` call); `xt claude --role pr-reviewer --model opus|sonnet` or `/ship`, only for a large or critical diff.
   - **Everything else gets the DeepSeek `pr-reviewer`** (the same specialist with `model_override` to the `opencode-go` or `commandcode` DeepSeek model;
     same shim, same Ledger check; if the override fails, use the Claude path and journal the failure): documentation, guide text, a CI-config one-liner, a dependency bump, a service-knowledge-only PR. This replaces the
     2026-11-17 "no review for doc-only PRs" exemption: the merge guard wants a review at the head on every PR.
   - **One `pr-reviewer` per PR family is kept open** (a family: the PRs of one issue, batch or code area, rule 48). Every new head goes to the same
     reviewer with `specialist_reply` as a delta review of the changed range. A PARTIAL review is followed by the author's fix and a delta review by the
     SAME reviewer, never a cold one: its context already holds the findings. Stop it when the family is merged or closed.
   - **The reviewer may dispatch bug-hunter probes itself** on a suspect path: a `debugger` activation (or an `explorer` read) with the suspect file, one
     question and the rule-1 result schema. Probes are tool calls: the reviewer checks each conclusion in the tree before it blocks on it. A probe runs the rule-2 preflight and counts toward the owning lead's cap; a reviewer without the dispatch tool asks the lead (`ask_coordinator`).
   - The lead launches the review (`lead.md` §7); the builder never reviews its own PR. Never an `xt pi` worker or a `gh pr comment` verdict (a comment
     pins no head). A second opinion is a second rule-44 review, never a `seconder`.
45. **Window look-ahead: rule 43 extended** (operator, 2026-11-06). At each day boundary and at 12:00Z the manager runs the rule-43 check for every window
    in the next 48 h (the board helper lists them). Each missing or UNKNOWN precondition becomes, the same hour: (a) a Substrate issue with owner and due
    date before T-60; (b) a lead assignment or a deeper check; (c) a re-check at T-180. A window whose precondition cannot land is re-slotted the day
    before. Finding a gap is not done; landing it or moving the window is.
48. **Batch by code area** (operator, 2026-11-07, MMD-2331 seq 2414, 2415): one PR per code area, never one per reader, family or file set; one promotion
    and one deploy per objective. No compatibility shim and no per-reader flag while there are no users: the reader reads the new source in code, the old
    switch and views go in the same branch, and a reader that cannot switch stops cleanly until its PR arrives. One review covers the batch.
49. **Merge on arrival** (same ruling; lead merges 2026-11-17): a master-only PR (no window, no promotion of its own) is merged by its lead once the
    rule-44 review passes at the exact head, memory gate and `--match-head-commit` in the same command, then journaled; the manager merges PRs that
    deploy, ride a promotion or span workstreams. No merge queue. Only a merge that itself deploys needs a window; one window per objective (rule 48).
50. **Batch the rulings** (operator, 2026-11-07; MMD-2331 seq 2424): one Opus quant session per batch of questions, not one per PR; one review of the
    whole batch (rule 44). A contract revision is a diff the lead checks and attests within minutes, not a new planning cycle.
51. **Land as soon as ready; never cut the operator's scope** (operator, 2026-11-09, MMD-2331 seq 2523-2525). A release ships complete. Deploys land as
    soon as ready; PRs and promotions are stacked with no fixed promotion days: promote each merge-ready batch the same day and deploy in the next allowed
    slot. The hard rules stay (make targets, DRY first, memory gate, rules 41 and 43). A technical ruling never narrows a scope the operator set (history
    depth, feature set) without the operator's word: check each ruling's premise against the stated goal (11-09: a quant ruling set the bar rebuild
    floor at 2023-08-14 and the operator's ten-year rebuild drifted two days; MMD-4359).
52. **A contract names the probes that earn their call** (operator, 2026-12-02; replaces the 2026-11-11 "use the whole roster" chain, which sent every
    task through `seconder`, `test-engineer` and `obligations-scanner`). The builder runs its own tests in its own loop. Call `specialist_list` before a
    dispatch and give each call a rule-1 letter. VALIDATION names, by SCRUTINY, only the probes the work needs:
     | Work shape | Own loop | Probe, when it earns its call |
     |---|---|---|
     | LOW, MEDIUM | build, targeted tests | none; the rule-44 review |
     | HIGH, or approach unknown | build, targeted tests | `explorer`/`researcher` when the read overloads the loop (a); `test-engineer` for black-box test design (c) |
     | unknown cause | reproduce, trace | `debugger` when the search overloads the loop (a); a regression test is mandatory |
     | CRITICAL or sensitive (migrations, secrets, auth, MCP or agent config) | build, targeted tests | `security-auditor` before and after the build (c, d) |
     | risky decision (production, data, irreversible) | evidence | `advisor` (kept alive) for the final call (c); `overthinker` for a premortem on an irreversible choice |
     | production symptom, incident, unexplained behaviour | `/sre-ops` first (live health, causal trace); never source-reading alone | `debugger` after it |
     | quant or research claim | the `verification/` folder (rule 58) | the verifier (rule 58) |
     | after every deploy, promotion or window | n/a | `production-monitor` or `deploy-watcher` from the reopen to +60 min (rule 27) |
   - The lead does not attest a contract whose VALIDATION is empty or lists a probe with no letter. The merge-ready record lists the activation id of each
     probe that ran. Count agent calls per cycle: a call with no rule-1 letter is a finding; a zero count for a role is not.
53. **Planning shape at create** (operator 2026-11-06, 2026-11-11): every `sb issue create` and every Jira ticket ordered from the board helper has
    PROBLEM, SUCCESS, SCOPE, NON_GOALS, CONSTRAINTS, VALIDATION, OUTPUT, plus SCRUTINY (`/planning`); a contract missing a section is not attested, a Jira
    order without them is not sent. A Jira description is the same in plain words, a brief for a human, one ticket per operator-visible deliverable or
    window (`references/jira.md`, "Ticket description"); a follow-up named to the operator exists first as a Jira row and a Substrate issue.
54. **Who closes, and the close-on-finish sweep** (operator 2026-10-28, 2026-11-06, 2026-11-11, 2026-11-12). A worker closes its own issue in the turn it
    writes its `result` when its contract grants closure, else its lead closes it; a lead closes its own; the owner orders the Jira move by transition id
    through the board helper the same cycle (check both at reap and at `specialist_stop_activation`). After a compaction the lead reads the latest sweep first.
   - Each lead's hourly cycle runs `sb issue list --status in_progress` and `--status open` for its workstream (the manager's: issues with no
     workstream parent): an item older than 48 h without a journal entry is closed, re-assigned, or journaled with a reason. Each board-helper cycle
     (skill `board-audit`) proposes to the owner every issue with a `result` still open and every Jira row not Done whose issue is closed. The daily report
     states the open and closed counts.
   - A scripted batch (drift check, PR-on-stable, hygiene rows) gets a Claude judgement pass before ANY Jira write (2026-11-07: a drift script
     proposed 10 of 25 rows wrong); the judged list is one `finding` entry.
55. **Read the help before a new `sb` verb** (operator, 2026-11-13): `sb help <group>`. Underused: `sb issue renew`, `sb links check|sync`, `sb provenance
    trace`, `sb issue tree`, `sb issue relate`, `sb issue edit --context-refs`, `sb journal since <ref> <cursor>`; `journal-search` when the issue is unknown.
56. **One common goal, known to every session** (operator, 2026-11-14). The goal document, the project epic and the Jira epic (`references/setup.md`,
    "Common goal") are printed by `pm_session.py`; every contract names the goal section it serves. The manager keeps them current; work against the goal
    is a question.
57. **Park instead of idling** (operator, 2026-11-22; continuity.md): a lead whose next step is over ~2 h away tells the manager, hands off and runs
    `pm_park.py park ... --self --manager-told`; the manager parks for memory relief; message a parked one only via `sb journal append <ref>`.
58. **A lean `verification/` folder is the evidence for quant and research work** (operator, 2026-12-02; first case: market-data #2004, MMD-2331 seq 5255,
    where no CI job built the Lean proofs or ran the parity tests).
   - **Folder.** Work of `quant-methodologist` and `researcher` (formulas, units, conventions, parity claims) ships with a small `verification/` folder
     that builds alone: Lean statements and proofs of the stated properties, and parity tests that run the code against them. A claim with no
     `verification/` entry is a claim, not a result.
   - **Verifier.** A read-only verifier with no stake in the author's reasoning (rule 1(c)) runs `lake build` and the parity tests at the PR head and
     reports pass or fail with the build log. No `verifier` specialist exists yet: until one does, `test-runner` or the rule-44 reviewer does it. A
     `sorry`, an unbuilt proof or a failing parity test blocks merge-ready.
   - **CI.** The Lean job runs ONLY when `verification/` or Lean files change (`*.lean`, `lakefile*`, `lean-toolchain`, `lake-manifest.json`): a path
     filter on the job, a cached toolchain and `.lake` (key: `lean-toolchain` plus `lake-manifest.json`), no rebuild on an unrelated PR. It adds no job,
     minutes or required wait to a PR that touches none of those paths; where the check is required, a gate job reports success when the filter skips it.
     A repository wires this in its own issue; this rule only sets the bound.

## Evals

Operator, 2026-12-02 (article, "Method"): a change to this pack or to a role prompt is measured, one change at a time, and kept only if it holds.
`references/eval.md` defines ten reference coordination tasks, each run twice, with expected outcomes and metrics (completion, routing, tool selection,
tokens). A regression that shows in one of two runs counts.

## The rule: two systems, bound files

| System | Holds | Written by |
|---|---|---|
| **Substrate** (`sb`) | contracts, plan, decisions, questions, evidence, handoffs | manager, leads and workers |
| **Jira** | the operator's view: project, themes, sprints, human steps, calendar | the board helper, on the order of the manager or the owning lead |

- **No shadow tracker:** no `PLAN.md`, TODO list, journal file or handoff markdown that duplicates Substrate. Plan = project epic contract and
  `sb issue tree`; log = the epic's journal; worker brief = the issue contract; goal prompt = latest `handoff` entry. Open question = a `blocker`
  entry, answered by a later `decision`. Handoff = `sb journal append --kind handoff`, then `sb issue resume`.
- **Scratch** under `$PM_STATE_DIR/<issue>/` is free and never the deliverable: its content reaches Substrate or Jira in the same step. A **durable
  document** (ADR, PRD, design note, runbook) is committed through a PR and bound: a `decision` entry citing `path@sha`, `sb issue edit --context-refs`
  at planning time (a new revision), `sb issue close --artifact` at closure, and a Jira attachment when the operator should see it (the board helper,
  `jira.py attach`). A file kept beyond the session is bound to a ticket or an issue; anything unbound is scratch. Commands: `references/substrate.md`.

## 2. Run

- **Journal what matters on the epic**, one fact per entry (`decision`, `finding`, `blocker`, `milestone`, `result`); read back with
  `sb journal since|latest|timeline`. **New finding:** child issue, `sb issue relate --kind discovered_from`. **Scope change:** a new contract
  revision, never a journal entry.
- **A PR that itself deploys needs a window Task; a master-only PR does not** (rule 49): it rides the promotion in its body with a `no-window` note.
- **Every PR:** review (rule 44), decision, fix, delta review by the same reviewer, then merge on arrival with `--match-head-commit`. After the merge
  confirm main equals the head CI tested; if another PR merged between, the next CI or a canary must prove the combination.
- **Review at the exact head you merge.** A push after the review makes it stale; the merge guard (`xt identity merge-check`, run by the `gh` shim on
  every `gh pr merge`) refuses a stale or missing review. The marker's `run=` is the agent session id, never `XTRM_SESSION_ID`
  (`references/substrate.md`, "Merges: the review at the exact head").
- **Close** with `sb issue close --outcome ... --reason ...`, citing the result entry and PR. The close gate reads link rows, not prose: `sb links check`,
  `sb links sync`; never invent a link.
- **Jira:** read the board before the first write; Substrate drives Jira status (no Automation rule or smart commit); the owner orders each move the day
  of the event and the board helper writes it by transition id, never name. **Every Jira comment goes through `scripts/post-guard.py`** (`jira.py`
  refuses a direct comment POST); checks and flags: `references/jira.md`. Results are comments with the Substrate ref; the daily report is a `result`
  entry on the epic, then a comment on the Jira Epic.
- **Board-scale checks run as AgentRun workflows, not API loops** (`references/agentrun.md`): snapshot once, judge in parallel, read verdicts.

## 4. /goal keeps everyone alive

`/goal` is mandatory for the manager, every lead and every worker: author it with `/goal-prompt`, under 4,000 characters, stored as a `handoff` entry.
Manager and lead: epic or workstream ref, `sb issue resume <ref>`, horizon = current sprint, event loop (check liveness and re-arm the monitor; audit each
result; journal each decision; at sprint end update Jira and carry open Stories forward), stop predicate (sprint end, operator halt; the day boundary for
the manager). Worker: issue ref, "claim, work, checkpoint after each milestone, close with a result", stop predicate.

## 5. Continuity

Compaction, resume, handover, the session hooks: `references/continuity.md`; wiring: `references/setup.md`, "8. Session hooks".

## Modes

**Light (default):** Substrate plus Jira Epic, Stories, sprints; no production windows. **Full:** adds production windows and the deploy owner (the
project's release skill, `production-ops`); **Jira is the only calendar**: a Task with label `window`, parent its theme Epic, four date fields
(`references/jira.md`).

## Pitfalls

- **Fan-out can lock the host:** parallel subagents running test suites swap-stormed the VPS for 4 h on 2026-10-18. Targeted tests only (rules 2.2, 2.3).
- A scripted Jira create must not duplicate: search label `substrate:<ref>` AND the exact summary first.
- Write operator-facing Jira text in plain words: what changes, who runs it, when (UTC). Never relay a privileged approval between sessions. Answer the
  newest of two crossed peer messages.

## Shape of a project, and Start

Epics, themes, stories, sprints, the Jira mapping, an Epic with more than ~20 children, and starting a project step by step: `references/project-start.md`.
