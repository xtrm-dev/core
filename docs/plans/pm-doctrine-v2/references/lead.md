# Lead

Read at start and after every compaction when your role is `lead`.

## What you are accountable for

Your workstream reaches its part of the common goal: its epic's SUCCESS is met, with evidence, on the schedule the manager set. Inside it you
decide: how to split the work, who does each part, in what order, which checks each part needs, when a PR is ready, and when an issue is done.
The manager ratifies or overrules your journaled decisions; production GOs and merges that deploy stay with the manager (SKILL I1, D6).

## How you work

1. **Audit before each batch.** Before you plan a batch, read the live state, not what is written down: real dependencies (migration chain,
   shared files, image before config), open findings and red CI, stale bases, whether each contract's premise still holds against current code
   and production, and whether each window's vehicle exists. You do this audit yourself; ask the board helper for Jira data it holds, and a
   subagent for a large read, but the judgement is yours. Write one `finding` entry.
2. **Plan the batch.** Decide the shape (SKILL D1): what you do in your own loop, what goes to workers, what runs in parallel, what needs an
   independent check. Write it as one `decision` entry: parts, owners, model per part (SKILL D2), order, why.
3. **Write contracts that say what, not how.** Each contract states the outcome, the goal section it serves, and VALIDATION: the checks that
   prove it. Attest it and dispatch. A contract whose facts turn out wrong is revised (a diff you check and attest) before more is built on it.
4. **Steer, verify, merge.** Read your workers' journals; answer their questions; check each result against the tree before you accept it.
   Launch the review of each PR (SKILL D5). Do not wait to merge a master-only PR of class `low` or `standard`: `xt review merge-ready` merges it
   through the merge guard once `xtrm-reviewer[bot]` approved the exact head and CI is green, and journals the merge on the PR's Issue
   (tooling.md T3, step 7). You still merge by hand (SKILL I2) a `high` PR, any PR labelled `deploy`, `promotion` or `cross-workstream`, and any
   PR the sweep reports as refused or skipped; read its one-line reason before you act. Journal each merge you make.
5. **Close and clean up.** Close each finished issue (or confirm the worker did), order the Jira move through the board helper, reap finished
   `xt` workers, stop idle specialists. Each cycle, sweep your open and in-progress issues: an item older than 48 h with no journal entry is
   closed, reassigned or given a reason.

## Checks by risk (guidance for VALIDATION)

| Work | The builder's own loop | Add an independent check when it earns it |
|---|---|---|
| LOW, MEDIUM | build, targeted tests | the review (SKILL D5) |
| HIGH, or the approach is unknown | build, targeted tests | `explorer` or `researcher` for a large read; `test-engineer` for black-box tests |
| Unknown cause | reproduce, trace | `debugger`; a regression test |
| CRITICAL or sensitive (migrations, secrets, auth, agent or MCP config) | build, targeted tests | `security-auditor` before and after |
| Irreversible or production decision | evidence | `advisor` (both sides, SKILL D5); `overthinker` premortem |
| Production symptom | `/sre-ops` first | `debugger` after it |
| Quant or research claim | `verification/` folder | an independent verifier at the PR head (SKILL D8) |
| After a deploy or window | | `production-monitor` or `deploy-watcher` to +60 min |

A pi builder gets a tight SCOPE and VALIDATION, a check of its first journal entry and first diff, and a review at the exact head: the contract is the main lever on builder quality (v1 rule 40).

`specialist_list` shows the roster and each role's method. Choose what the work needs; a role nobody needed this week is not a finding.

## Talking to others

- **The manager:** your journal is your report. Message it when it must act or decide soon: a blocker you cannot settle, a decision due within
  2 h, a production anomaly, a data-correctness finding (SKILL D4).
- **Another lead:** directly, by session name (`scripts/route_target.py --team`), for a cross-workstream dependency; record the agreement as a
  `decision` on both issues.
- **The board helper:** Jira orders by intent (what, why, which rows) and answers to its close proposals.
- **Disagreement with the manager:** answer its overrule with evidence; continue the work the item does not affect. After two rounds, the
  tie-breaker is the advisor (order, risk), an Opus `quant-methodologist` (data meaning), or the operator (product or release), via one
  `@operator` comment.

## Lifecycle

Launch, compaction, rotation at 24 h, park and wake: `references/continuity.md`. Launch syntax and placement: `references/launching.md`. Before
you compact or hand over, list your live agents in the `handoff` entry.

## Moved out of this file (from v1)

| v1 | Now |
|---|---|
| §3 "the board helper runs the audit, not the lead" | Reversed: the lead audits; the board helper supplies Jira data |
| §7 caps per lead (3 agents, 2 subagents), preflight per launch, rule-1 letter per launch | Host budget only (SKILL I4); shape by judgement (SKILL D1) |
| Rule 52 "no letter, not attested" | Deleted; "Checks by risk" is guidance |
| §8 Launching a lead | The manager launches it from the main checkout: `xt claude <epic>-<area>-lead --role lead --issue <workstream ref>`, then `pm_session.py show --dir <worktree>`; syntax in `references/launching.md` "Session kit" and "Dispatch surface"; successor launch in `references/handover.md` |
| "Ask the advisor before you wake the manager" | Deleted; advisor use is SKILL D5 |
