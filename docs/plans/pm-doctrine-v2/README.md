# project-management doctrine v2 (draft, CORE-2905)

Status: installed by CORE-2923 (pack version 2.0.0). This directory keeps the draft, the review page, the baseline and the role specs; the live
pack is `.xtrm/skills/optional/project-management/project-management/` and the live role prompts are
`~/.specialists/user/{manager,lead,worker}.specialist.json`, deployed from `specs/` (see `specs/DEPLOY.md`).

The installed pack differs from this draft in three ways, and in nothing else (checked with `diff` at install, CORE-2923): (1) pointer text:
`SKILL.md`, `references/manager.md` and `references/lead.md` cite issue refs (SPECIALISTS-4542, CORE-2908, CORE-2909, CORE-2910, CORE-2916) and this
README by repository path instead of `tooling.md` and `README`, which are not part of the pack; (2) `references/production.md` 8.3 and the role prompts
carry the two-file refread gate that CORE-2921 (#1048) merged, where this draft still says three files; (3) `references/production.md` drops the
draft's "Edits made during the move" review note. The draft files here are history and are not kept in step with the pack.

## Why

An audit on 2026-12-12 found that the v1 doctrine tells coordinators *how* to work (how many agents, which letter justifies a split, which
preflight to type, how often to write) rather than *what* to achieve and *how to verify it*. The effect looks like sandbagging: managers and
leads hold back from decomposing and parallelising work they are able to judge.

| Finding in v1 | Source that bears on it |
|---|---|
| Rule 1 makes a split require a proven condition (letter a-e, overload measured with ccusage) and applies it to manager and lead, whose job is decomposition | "When to fold subagents into your main agent loop" (claude.com, 2026-10-22): aimed at product agents; keeps subagents for parallel work and verification; limits belong in the harness; "rigid multi-agent structures were often what stopped the new model from doing more" |
| Doctrine dictates execution choices | "Agentic coding and persistent returns to expertise" (Anthropic, 2026-06-16): experts set the goal and what to verify (about 70% of planning decisions) and leave execution to Claude (about 80%); their sessions run 12 actions per prompt vs 5 for novices |
| About 60 absolute "never" in the core files, nine error-level MANDATORY rules | Prompting best practices and the Fable 5.2 guide: recent models over-apply emphatic wording and treat "never" as absolute; explain the reason; delete cautions whose reason expired |
| Rule 40 "message by exception, never acknowledge, silence is consent"; hourly manager read | Fable 5.2 guide: a rule against messaging made the model hold back about half of routine messages. "How employment is changing at Anthropic" (2026-10-16): the bottleneck is the coordinator's attention |
| 58 rule ids, each added after an incident, few removed | "The political economy of multi-agent governance" (Anthropic, 2026-12-09): agents add rules in more than 1 in 5 sessions and delete one in about 100; sunsets and costly rule-making contain growth |
| Advisor as tie-breaker and gate before waking the manager | "How AI agents shape experts' judgment calls" (Anthropic, 2026-10-27): experts followed the agent's lean 86% of the time; only 15% credited it |
| Judgement roles (planner HIGH, board-helper audit, worker on HIGH contracts) on flash models | "Plan big, execute small" cookbook: delegation to small models does not pay on subtle judgement |
| Worker role prompt contradicts the 2026-12-02 doctrine (gitnexus, Claude-only reviews, `~/.cache`, "SHOULD delegate") | Internal inconsistency |

What v1 does well and v2 keeps: Substrate as the only record, contracts as briefs, review at the exact head enforced by the merge guard,
production only through make targets, the memory gate, one Jira writer.

## Shape of v2

- **Invariants** (I1-I7): the lines not crossed, each with its reason and its enforcer or its follow-up issue (where none exists, the line is held as prose and reviewed in the doctrine sweep).
- **Defaults** (D1-D10): what to do without a better reason; departing from one costs one `decision` entry.
- **References**: mechanics and procedures, read when needed, not loaded at start.
- **A rule lifecycle**: owner, scope, reason, sunset; adding a line removes one; SKILL.md stays under 3k tokens.

## Files

| File | Replaces |
|---|---|
| `SKILL.md` | v1 `SKILL.md` (about 11.4k tokens) |
| `references/manager.md` | v1 `references/manager.md`; production procedures move to a new `references/production.md` (drafted: a move of v1 §3-5, §7, §9-10, §13-15 and rules 19-21, 41, 43, 45 without content change) |
| `references/lead.md` | v1 `references/lead.md` |
| `references/worker.md` | v1 `references/worker.md` |
| `role-prompts.md` | `prompt.system` and `mandatory_rules` of the three role specialists |
| `rule-map.md` | where each of the 39 v1 rule ids goes (42 rows: rule 2 has sub-rules 2.2, 2.3, 2.4), and the follow-ups F1-F11 |
| `tooling.md` | new: the mechanical work that moves into code (T1-T7), with current state and checks |
| `visual/index.html` | the review page, published as the Claude artifact "Project management: oggi vs v2" (https://claude.ai/artifact/RdHFnUfjZuRNUu5dhbGfpv) |

## What v2 keeps and drops from the v1 index

SKILL.md v2 indexes ten v1 references plus `references/production.md`. The v1 entries below are not in the v2 index. The files stay in the pack
and the install leaves them in place; a session opens them by path when a project or audit needs them.

| Dropped from the index | Reason |
|---|---|
| `references/agentrun.md` | Board-scale audit only; the skill `board-audit` and the board helper name it. |
| `references/project-start.md`, `references/worked-example.md` | Read once per project; opened by path when a project starts. |
| `references/eval.md` | No eval runs (operator decision 2026-12-12). |
| `scripts/*` entries (`jira.py`, `post-guard.py`, `route_target.py`, `pm_park.py`, `pm_session.py`) | The scripts carry `--help`; `pm_session.py show` prints the kit. SKILL names `post-guard.py` and `pm_session.py` in I3 and Goal. |
| `../journal-search/SKILL.md` | A separate skill with its own trigger. |

## Operator decisions (2026-12-12)

- **Q1 yes.** The manager may give short cross-cutting work to a worker directly; multi-day work still gets a lead.
- **Q2 yes.** A `blocker` addressed to the manager wakes it at once; the hourly read stays as the sweep. Reason given by the operator: every
  wake re-reads the receiver's whole context and instructions, so frequent lead-to-manager and worker-to-lead messages exhaust the usage quota.
  v2 D4 now states this cost and gives each role the autonomy to decide inside its contract instead of asking.
- **Q3 yes, as tooling.** The launcher picks the worker model from the contract's scrutiny (tooling.md T1); the doctrine keeps one sentence.
- **Q4 yes.** The advisor argues each option; the decider writes its position first.
- **Q5 yes.** Doctrine lines without a tool behind them expire after 60 days.
- **Added by the operator.** The manager may run a lead on Opus when the workstream needs it (D2). The operator also asked about specialists and
  the skill, the Jira writer, the review marker and header, the review pipeline, xt session closing, and xt versus specialists; the answers are
  in `tooling.md` (T2-T7) and SKILL D10.

## How to adopt it (proposal)

1. The operator answers Q1-Q5 (done 2026-12-12); this draft is revised. File T1-T7 as Substrate issues.
2. Record the baseline from existing data over the week before install: messages and wakes per role (journal and specialist feeds),
   review rounds per PR, time to merge, reverts or fix-forwards within 7 days. No eval runs (operator decision 2026-12-12: too costly).
3. Install v2 in one PR (pack + role prompts), reviewed by the Claude `pr-reviewer` (agent doctrine is substantive, rule 44).
4. Read the same measures over the week after install. Keep v2 only if they hold. Rollback is reverting the install PR.
5. Land F1 (launcher gate) and F2 (refread gate) so I4 and the start-read leave the prompts.

## Sources

- https://www.anthropic.com/research/claude-code-expertise
- https://www.anthropic.com/research/employment-at-anthropic
- https://claude.com/resources/articles/building-agents-when-to-fold-subagents-into-your-main-agent-loop
- https://claude.com/blog/building-multi-agent-systems-when-and-how-to-use-them
- https://www.anthropic.com/research/agents-judgment-calls
- https://www.anthropic.com/research/multi-agent-governance
- https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices
- https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-fable-5-2
- https://platform.claude.com/cookbook/managed-agents-cma-plan-big-execute-small
