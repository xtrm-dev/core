---
name: project-management
description: >
  Run a multi-week engineering project with a team of agents: one manager per project, one lead per workstream, workers, and a board helper
  that alone writes Jira. Substrate is the record; Jira is the operator's view. Use when starting, resuming or handing over a project or a
  workstream, when turning a goal into workstreams and contracts, or when the operator asks for project status. Not for implementing code
  (workers do that) or single issues (use planning).
index:
  paths:
    - {path: references/manager.md, when: "You are the manager"}
    - {path: references/lead.md, when: "You are a lead, or you launch or work with one"}
    - {path: references/worker.md, when: "You are a worker, at launch and after compaction"}
    - {path: references/production.md, when: "Before a production GO, window, promotion or deploy merge"}
    - {path: references/launching.md, when: "Launch syntax, placement, liveness, reaping, limits"}
    - {path: references/continuity.md, when: "Compaction, resume, rotation, park and wake"}
    - {path: references/handover.md, when: "Day-boundary manager handover"}
    - {path: references/substrate.md, when: "sb syntax: contracts, journal, claims, links, close gate"}
    - {path: references/jira.md, when: "Jira fields, windows, comments, transitions"}
    - {path: references/setup.md, when: "First-time setup, settings, hooks, pm_check.py"}
    - {path: references/instructions.md, when: "Explaining the whole system to a human"}
---

# Project management

## Goal

A project exists to reach one common goal for one operator. `scripts/pm_session.py show` prints it, with your role, your issue and your tools;
run it first in every session and after every compaction. Every contract names the part of the goal it serves. When work and goal disagree,
raise it: it is a question for the owner of the goal, not a reason to stop.

The operator decides what to build and what counts as done. The team decides how, inside the few lines below.

## Roles

| Role | Accountable for | Model (default) |
|---|---|---|
| **Manager** (one) | The project plan: workstreams, their leads, the schedule; production GOs, windows, promotions and merges that deploy or span workstreams; the operator channel; keeping the team staffed. | Opus |
| **Lead** (one per workstream) | Its workstream end to end: decomposition, agents, contracts, reviews, merges of master-only PRs, closes. | Sonnet, effort high; Opus when the manager judges it (D2) |
| **Worker** | One contract at a time: build, test, journal, result. | Set by the launcher from the contract's scrutiny (D2) |
| **Board helper** (one) | The only Jira writer; routes operator comments; proposes board hygiene and closes to the owner. | pi (flash) |

Each role decides inside its scope; a decision outside it goes to its owner. Peers talk directly; nobody is a message router.

## Invariants

These lines are not crossed. Each names what enforces it; where no enforcer or follow-up issue exists, the line is held as prose.

- **I1 Production.** Production changes only through the repository's `make` targets, DRY first, inside the documented windows. A GO entry
  carries the window lineage (`scripts/window-lineage.py`), one live read per precondition with its UTC time from `date -u`, and PASS/STOP
  criteria taken from a traced artefact, never from a message. *Why:* each part was a real near-miss (references/production.md). *Enforced by:* the checkout guard and the make targets; GO evidence is manager prose until `pm_check go` (CORE-2919).
- **I2 Merges.** A PR merges only with an `xtrm-reviewer[bot]` review at the exact head, `--match-head-commit`, and SHAs pasted from `gh`/`git`. *Enforced by:* the `gh` shim merge-check (review at the head). After the merge, confirm main equals the head CI tested; if another PR merged between, the next CI or a
  canary proves the combination (prose; no tool).
- **I3 Jira.** Only the board helper writes Jira; every comment goes through `scripts/post-guard.py`; Substrate drives Jira status (no Automation rule or smart commit). *Why:* one writer keeps the operator's view
  consistent. *Enforced by:* `post-guard.py` for comments and `jira.py` AT-01 for attachments; other writes hold as prose until `jira.py`
  checks the writer role (CORE-2909).
- **I4 Host budget.** A launch or merge runs only while the memory gate holds (PSI full avg10 <= 10, MemAvailable >= 4 GB), load1 <= 20 (operator, 2026-12-03) for
  launches. A cap on live agents is opt-in (operator, 2026-12-13): off unless `agentCap` is set in `~/.xtrm/config/host-budget.json`; the host runs about 29 agents, so no
  default cap is enforced. Fan-out and per-item CLI loops: load1 <= 10, concurrency <= 2. Production jobs:
  memory gate, fail closed, refuse above 2 x nproc. A refused gate leaves a retry with id and deadline, or a journaled skip with the reading;
  it is never skipped silently. *Why:* the 2026-10-18 swap storm. *Enforced by:* the launcher for launch-time refusal (`xt claude|pi|codex`, `specialist_dispatch`, `sp run`: `xt budget check`, docs/host-budget.md; CORE-2920); `$PM_LANE_DIR/gate.py` for merges, fan-out loops and production jobs. Inside this budget, how many agents you run is your call.
- **I5 Shared machine.** No `sudo`. No kill of a process you did not start. No reaping of a pane the operator owns. No change to a shared
  environment (gate venvs, another worktree). An Edit/Write hook refusal is never worked around through the shell. Secrets are never printed. A privileged approval is never relayed between sessions; only the operator's own word authorises it.
  *Why:* other sessions and production share this host. *Enforced by:* no tool; held as prose, reviewed in the doctrine sweep.
- **I6 One record.** Substrate holds contracts, decisions, evidence and handoffs; no shadow tracker (no PLAN.md, TODO file, handoff markdown). A
  contract has PROBLEM, SUCCESS, SCOPE, NON_GOALS, CONSTRAINTS, VALIDATION, OUTPUT and SCRUTINY. *Enforced by:* `sb` (create fails closed on
  scrutiny; attest checks the sections).
- **I7 The operator's scope.** A technical ruling never narrows a scope the operator set (history depth, feature set, release content) without the
  operator's word. *Why:* 2026-11-09, a ruling silently cut a ten-year rebuild by two days (MMD-4359). *Enforced by:* no tool; held as prose,
  reviewed in the doctrine sweep.

## Defaults

A default is what to do without a better reason. With one, depart from it and write one `decision` entry.

- **D1 Decompose by judgement.** The manager splits the project into workstreams; a lead splits its workstream into contracts and decides who
  does each: itself, a worker, a specialist or a subagent. Do the work in your own loop when it fits there. Split when the parts are independent
  and parallel, when a fresh context helps (a large read, a long log), when the check must come from a reader with no stake in the author's
  reasoning (review, black-box tests, a quant ruling), or when the work needs different permissions. Split by the context each part
  needs, not by role or problem type: a builder also writes its tests. A split costs tokens, so each part returns a compact result (verdict,
  evidence refs, risks, follow-ups) and you check its conclusion against live data before you act. Write the plan as one
  `decision` entry: parts, owners, why this shape.
- **D2 Model by the work, not by the seat.** Judgement work (planning, audits, unknown causes, HIGH and CRITICAL contracts, data meaning) runs
  on Opus or Sonnet at effort high. Routine, well-scoped work (LOW and MEDIUM contracts, board sweeps, mechanical edits) runs on a pi flash model.
  Quant rulings and production calls: Opus. The manager picks each lead's model when it launches it: Opus for a workstream that is
  cross-repo, architectural, or mostly HIGH/CRITICAL; Sonnet otherwise. The worker's model is not a choice: the launcher reads it from the
  contract's scrutiny (SPECIALISTS-4542); `model_override` with a `decision` entry is the exception.
- **D3 Contracts say what and how to verify.** A contract states the outcome and the checks that prove it, not the steps. VALIDATION names the
  independent checks the risk calls for (references/lead.md, "Checks by risk"). The worker closes its own issue when the contract grants it, else
  its lead does; the owner orders the Jira move through the board helper the same day.
- **D4 Journal first, wake on events.** Every message wakes its receiver, and a wake re-reads its whole context and instructions: that is
  the usage quota, not the message. So decide what your contract lets you decide and journal it; others read it on their own cycle. Send a message only when the receiver must act or decide now: a blocker, a decision due within 2 h, a production anomaly, a
  data-correctness finding, a contract conflict. On crossed messages, act on the newest. Put several questions in one message. Do not message only to inform, acknowledge or report progress. Pass refs (issue, journal seq, PR head SHA), not retellings. The manager reads every lead journal each cycle and rules there; a blocker addressed to it is answered when it arrives.
- **D5 Reviews and second opinions.** Depth follows the PR's risk class (CORE-2908). `low` (docs, skills, text): one light Sonnet review of the final
  head. `standard`: one Sonnet `pr-reviewer`. `high` (production, credentials, hooks, migrations, release paths, HIGH/CRITICAL code): an Opus
  `pr-reviewer`. Flash models do not review. One reviewer per PR family; a new head goes to the same reviewer as a delta review. The
  advisor (Opus) argues each option, not one lean; whoever decides writes their own position before reading it.
- **D6 Land as soon as ready.** One PR per code area; a lead merges its master-only PRs on review; the manager merges what deploys, rides a
  promotion or spans workstreams. A night carries several changes, each with its own verify and rollback. A faster way to the goal changes the schedule the same day.
- **D7 Evidence before edits.** Service questions: the service-knowledge tools first. Code structure: `/code-graph` (ast-grep for shapes;
  `codegraph` for callers and blast radius on a fresh index). Production symptoms: `/sre-ops` first. Every peer claim and specialist result gets one live read before it drives an action.
- **D8 Evidence the operator can open.** Audits and research become review pages (`here-now`); quant and research
  claims ship with a `verification/` folder that a reader with no stake builds and runs at the PR head. Operator questions are one `@operator`
  Jira comment (via the board helper) plus a `questions` row: what, why, the choice with a recommendation, links.
- **D9 Spend tokens on the problem.** Batch independent tool calls and filter output in the call. Finish the whole task: work through ordinary
  obstacles; stop only for a real blocker or a decision that is not yours.

- **D10 Runtime by lifetime.** A bounded job with a contract and one result (review, probe, test, research, a LOW/MEDIUM build) is a
  specialist (`specialist_dispatch`): its lifecycle, feed and result are tracked for you. A long-lived seat that steers others or talks to the
  operator (manager, lead, board helper, a multi-day builder) is an `xt` session. Whoever launches an `xt` session closes it the cycle its
  issue closes (`references/launching.md`, "Reaping"). `xt reap --sessions --apply` sweeps finished, idle panes a launcher forgot (bare `--sessions` is a dry run that only prints its plan).

## Changing this doctrine

Agents add rules far more often than they remove them (Anthropic, "The political economy of multi-agent governance"). So:

- A new line states its owner, scope, reason (with the evidence ref) and a sunset date (default 60 days) unless a tool enforces it.
- A line that a tool can enforce goes into the tool; the doctrine keeps one sentence naming it.
- Adding a line removes or merges one. This file stays under 3k tokens; incidents live in the journal, not here.
- Absolute words (never, must, mandatory) belong to the Invariants only. Elsewhere write the reason and the condition.
- No eval runs. Measure a change from existing data one week before and after install (`docs/plans/pm-doctrine-v2/README.md`, "How to adopt it", in the core repository). The manager sweeps expired lines monthly.
