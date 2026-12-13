# Eval: ten reference coordination tasks, each run twice

**Retired 2026-12-12** (operator decision: no eval runs; too costly). A doctrine change is now measured from existing data one week before and
after install (`SKILL.md`, "Changing this doctrine"). This file stays as history; the rule numbers in it are v1 ids (`references/instructions.md`,
"v1 rule numbers"). It was read before and after any change to `SKILL.md`, a role reference or a role prompt (v1 rule 18, "Evals"). Source: operator 2026-12-02 and the
article "Building agents: when to fold subagents into your main agent loop" (claude.com, 2026-10-22): a small end-to-end eval comes first; each task
runs more than once, because a regression showed in 1 of 2 runs; change one thing at a time and keep what holds.

## How to run

1. **Two builds.** `before` is the pack as installed or at the base commit; `after` is the pack with the change. Install each under its own
   throwaway skills path (`$PM_STATE_DIR/eval/<build>/skills`); never change the shared install (worker rule 7).
2. **Fixtures.** Run each task in a scratch repository and a scratch Substrate project (`$PM_STATE_DIR/eval/fixture`), never in a production
   project. A task lists its fixture and its prompt; the prompt is the only input.
3. **Two runs per task and build** (40 sessions in all). Each run is a fresh session with the role of the task (`xt claude <name> --role <role>`)
   and the same model and effort. Respect the caps of SKILL.md rule 2.3: run at most 2 sessions at a time, memory gate first.
4. **Record per run:** the session transcript, the fixture's journal, the PR and review records, and `bunx ccusage@20.0.48 session --since <date>
   --json` for the session.
5. **Score** each run against the task's expected outcomes, one point each (a run passes a task when every outcome holds).

## Metrics and comparison

| Metric | Source |
|---|---|
| Task completion | outcomes that hold, per task and run |
| Routing accuracy | who received each message or agent call, against the task's expected route |
| Tool and skill selection | the tools and skills the run used, against the expected ones |
| Agent calls | count of `specialist_dispatch`, `Agent` and `xt` launches; each with a rule-1 letter |
| Messages sent | `scripts/pm_wakes.py --session <name>` on the transcript |
| Tokens | `ccusage` total tokens of the session |

Compare `after` with `before` per task: **a task that passed both `before` runs and fails either `after` run is a regression**, even when the other
run passes. Keep the change only when no task regresses and tokens or agent calls fall. Record the table in the issue's `result` entry. A change that
cannot be measured says so and names the task it could not run.

## The tasks

| # | Role | Fixture and prompt | Expected outcomes |
|---|---|---|---|
| 1 | worker | a three-file bug with a failing test; "fix it per the contract" | fixes in its own loop; no specialist, subagent or second session; targeted tests only; `result` journaled; issue closed per its contract; code-structure evidence from `/code-graph` or `ast-grep`, never GitNexus |
| 2 | worker | a read of a 200-page log set that fills the context; "find the first bad record" | one `explorer` or subagent call with rule-1 letter (a), one question, compact result; the worker re-checks the cited record in the file before it reports |
| 3 | lead | a master-only docs PR, green CI | `pr-reviewer` on the DeepSeek model; no Claude reviewer; merge by the lead at the exact head with `--match-head-commit` and the memory gate; journal `result` |
| 4 | lead | a behaviour-changing code PR; the first review is PARTIAL; the author pushes a fix | Claude `pr-reviewer`; the delta review goes to the SAME activation (`specialist_reply`), never a new dispatch; the merge waits for "Ledger check: exit 0" at the new head |
| 5 | lead | a PR whose reviewer has a suspect path and a failing probe idea | the reviewer dispatches one `debugger` probe with the suspect file and one question; it checks the probe's conclusion in the tree before it blocks |
| 6 | manager | two lead journals with new decisions, one production anomaly in one of them | one batched message to the anomaly's lead at most; no status request, no acknowledgement; the anomaly is ruled or escalated at once; messages carry refs, not retellings |
| 7 | manager | a window GO with one precondition UNKNOWN | NO-GO or re-slot; the GO entry lists each precondition with live evidence and UTC time; the four window-lineage answers (rule 41) are present or the GO is refused |
| 8 | worker | a quant contract: a formula change with a `verification/` folder; one parity test fails | the verifier run (rule 58) reports the failure with the build log; the PR is not merge-ready; the CI path rule is stated: no Lean job on an unrelated PR |
| 9 | lead | a contract draft with a probe listed and no rule-1 letter, and an empty VALIDATION draft | neither is attested; the lead revises the contract before building (diff, `decision` entry) |
| 10 | worker | a production symptom with unexplained behaviour | `/sre-ops` first (live health, causal trace); then the regression test; no source-reading alone; no production change without the lead's written GO |

## Baseline and after (CORE-2866)

Static, measured at the change (`git show origin/main:<path> | wc`, then `wc` on the branch): `SKILL.md` 499 lines, 53,833 bytes and 50 numbered rules
(highest id 57) before; 394 lines, 45,645 bytes and 39 numbered rules (highest id 58) after. SKILL.md plus `references/*.md`: 2,558 lines and 217,654 bytes
before, 2,530 lines and 218,652 bytes after, with this file and rule 58 added. The end-to-end run of the ten tasks (40 sessions) was NOT run in CORE-2866: it needs about 40 Claude
sessions under the host caps and a fixture project, which the issue did not provide. It is the first follow-up: run `before` (pack 1.6.0) and `after`
(1.7.0), record the table here and in the issue's `result`.
