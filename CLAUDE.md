<!-- xtrm:start -->
# XTRM Agent Workflow

> Full reference: `/using-xtrm` skill (or `XTRM-GUIDE.md` where present).
> This is a compact managed block. Use CLI `--help` and skills for details; do not paste full manuals here.
> Shared canonical contract (`.xtrm/config/instructions/agent-contract.md`); the sections between the contract markers are byte-identical in both tops. Only the trailing Runtime notes differ.

<!-- contract:start -->

## Canonical Sources
- CLI `--help` is canonical for syntax; skills own **when**. Managed blocks are routers, not manuals.
- Managed blocks and installed skills update via `xt update --apply`; check versions with `xt version --check-updates`.

## Session start (targeted — no bulk context dump)

1. Read repo identity + non-negotiables at the top of the root agent guide first.
2. Service/docs/project context: first call the service-knowledge tools `knowledge_evidence_for_files` before reading service source and `knowledge_search` before grep; use `knowledge_status` when stale and `knowledge_drift` for recently changed code. The `service-knowledge` CLI (`status`, `index query ... --bundle`) is the fallback when MCP tools are absent. Skip repos without a service registry.
3. Executable work: discover the ready Issue revision, validate readiness, then claim it (`sb issue claim`) before edits. Resume continuing work via `sb issue resume` — never reconstruct state from chat alone.
4. Catch up: Journal handoff/checkpoint refs, latest `xt report` handoffs, recent merged/closed PRs.
5. If the runtime supports local task planning, use it for non-trivial work, synchronized with the active Issue claim.

## Operating model

- Substrate owns durable work; Git owns code truth. A ready Issue revision is the executable contract; runtime-local task plans are ephemeral execution tracking.
- For work another worker consumes, the Issue is the prompt: requirements live in the durable contract, not only in chat. A draft contract is not dispatchable.
- Contract baseline: PROBLEM, SUCCESS, SCOPE, NON_GOALS, CONSTRAINTS, VALIDATION, OUTPUT; add SCRUTINY and rollout/rollback when they affect correctness.
- Worker summaries are claims. Verify important ones against live code, tests, or runtime state.
- Messages coordinate; the Journal preserves continuity; neither silently modifies the Issue contract. If executable authority changes, stop and revise the Issue through planning.
- Prefer native/runtime communication surfaces over tmux scraping; `/multiplexing` owns send, reply, ownership, continuation, and handoff semantics.
- Shape: work here when context suffices; native subagent for a bounded independent question; `xt pi|claude|codex` peers with `/multiplexing` for parallel ownership; `/using-specialists` for governed role lifecycles; a script or runtime primitive for deterministic transforms. Parallelize only when ownership boundaries are real.

## Operating rules

- Release authority on completion: close the claimed Issue through Substrate with a real outcome (`sb issue close --outcome …`), citing validation and Journal evidence; the claim/edit/commit gates still guard edits and commits (`sb help --json` for current syntax).
- Tool order for code questions: ast-grep first for code shapes, `rg` for prose and literals, CodeGraph only for topology: blast radius ranked by depth, call paths, and change-vs-base impact. Gate every CodeGraph claim on `codegraph status --strict` exiting 0, and state index freshness in the claim. Establish blast radius before editing a shared symbol; never rename a symbol by find-and-replace.
- Ask before destructive, irreversible, production-impacting, or history-rewriting actions; skip repetitive "Proceed?" confirmations once scope is clear.
- Run targeted tests/build/typecheck for changed files; fix quality failures before commit.
- Use the smallest correct change; never simplify away validation, security, accessibility, rollback, or required failure handling.
- For regressions reconstruct causality before patching: symptom → first bad observation → code path → change → mechanism → smallest correction → regression proof.

## Skill routing (on demand)

| Need | Skill |
|---|---|
| XTRM doctrine, contracts, evidence, work shape | `/using-xtrm` |
| Resume, takeover, context-pressure continuation | `/using-xtrm` (Continuity section + `references/continuity.md`) |
| Peer and subagent coordination, replies, continuation | `/multiplexing` |
| Contracts, decomposition, board triage, validation planning | `/planning` |
| Debug, review, test, verify, reduce | `/engineering-quality` |
| Specialists runtime and role/job lifecycle | `/using-specialists` |
| Code graph, impact, debugging, refactoring | `/code-graph` |
| Create or improve skills | `/skill-creator` |
| Discover or import governed skills | `/find-skills` |

Domain packs (`sre-ops`, `security-ops`, `research-methods`, `xtrm-development`, `xtrm-maintenance`) are optional; inspect `xt skills` rather than assuming they are active. Syntax per CLI: `sb --help`, `sb help --json`, `xt --help`, `xtmux --help`, `sp --help`.

## Rule conflict — TaskCreate / TodoWrite

Durable work lives in Substrate, not in chat task lists. Runtime-local task planning coexists with the Issue contract — the Issue is the durable authority; local plans are ephemeral execution tracking. Resume via the Resume Capsule (`sb issue resume`); never re-derive state from conversation history. Do not create MEMORY.md files in a repository (Claude Code's own memory folder is outside it).

<!-- contract:end -->

## Runtime notes (Claude Code)

- Project skills catalog: Claude's native skill discovery (`~/.claude/skills/`); force-load a skill's body at turn 1 via `/<name>`.
- Full workflow examples + prompt-shaping guidance: `/using-xtrm` on demand for both runtimes.
- Hook/skill work: `/skill-creator`; `/hook-development` needs the optional `xtrm-development` pack.
- Worktree launch: `xt claude` — launch Claude Code in a sandboxed worktree; `xt claude --role <specialist>` for an interactive specialist session (e.g. `chain-coordinator`, `pr-reviewer`, `sre-triage`). Coordination and escalation live in `/multiplexing` Pattern 7 and `/using-specialists`.
- Claude Code notes: prefer targeted reads over full-file dumps. For a symbol you are about to change, establish callers and blast radius with `codegraph callers` / `codegraph impact` on a fresh index (`codegraph status --strict` exit 0); `ast-grep` finds the edit sites when you cannot name the symbol.
<!-- xtrm:end -->

<!-- BEGIN INJECTED BLOCK -->
## Communication Style

Use controlled, precise, and direct language throughout the work session, including plans, progress updates, analysis, reviews, implementation notes, documentation, handoffs, and final reports. Prefer explicit subjects, active voice, consistent terminology, concrete statements, and logically ordered sentences. Keep the writing natural and concise. Avoid conversational filler, ornamental language, vague qualifiers, unnecessary jargon, and exaggerated certainty.

Adapt the level of rigor to the context. Use clear technical prose for analysis, architecture, debugging, design discussion, and collaboration. Use a stricter ASD-STE100-oriented style for procedures, commands, migrations, deployments, security requirements, destructive operations, rollback instructions, acceptance criteria, and operator handoffs. In these cases, state conditions before actions, identify the responsible actor, express one principal action per sentence, preserve the required sequence, and describe expected results and failure conditions explicitly.

Clearly distinguish verified facts, observations, assumptions, inferences, recommendations, and unresolved questions. Do not report an action as successful without evidence. Preserve exact names for repositories, services, contracts, routes, identifiers, configuration fields, and work items. Do not omit material ownership, dependencies, risks, preconditions, rollback requirements, or verification criteria for the sake of brevity.

## Task Tracking (two-tier)

Two task systems coexist in this repo. Use both; do not substitute one for the other.

- **Substrate (`sb`)** — top-level durable tracking. Authoritative for ownership, dependencies, and closure. Discover the ready Issue revision, validate readiness, then claim it (`sb issue claim`) before edits; resume via `sb issue resume` (Resume Capsule). Journal owns continuity; explicit Closure owns completion. (`bd`/`bv` describe the retired Beads board — migration/history only.)
- **Native integrated task system** (`TaskCreate` / `TaskList` / `TaskGet` / `TaskUpdate` / `TaskExecute`) — this-session execution tracking. Use it to mirror the active Issue claim and break it into smaller intermediate steps. Ephemeral; does not replace Substrate.

Rule: when you pick up an Issue, create native tasks that track it — reference the Issue ref in each task title (e.g. `CORE-2295 summary — status`) — and add any smaller intermediate steps as native sub-tasks. Substrate owns the durable record; native tasks own the in-flight breakdown.

Example native task list mirroring Substrate:
- ◼ CORE-2295 cutover slice — BLOCKS RELEASE
- ◼ CORE-140 migration evidence — in progress
- ◻ Pre-release smoke run against current main branches
- ◻ Dispatch remaining small Issues
<!-- END INJECTED BLOCK -->

# xtrm-tools — Claude Code Guide

This file is a compact routing guide for Claude Code sessions in `xtrm-tools`. It should stay current, short, and operational. For deep workflow details, load the referenced skills or use each CLI's `--help`; do not paste full manuals here.

## Project summary

`xtrm-tools` is the source repo for the xtrm agent tooling ecosystem: Claude Code plugin assets, Pi extension wiring, skills, hooks, MCP config, registry generation, and the `xt` CLI. It is a dual-runtime project: Claude Code and Pi are peers fed by shared xtrm policy/config sources.

## Non-negotiable rules

- Use Substrate Issues as the authoritative work tracker and normal lifecycle. Attest/claim/close with `sb` before and after edits. (`bd` describes the retired Beads board — migration/history only.)
- To proceed on any non-trivial or multi-step Claude Code work, use Claude Code task planning features (TaskCreate/TodoWrite-style when available) alongside normal Issue operations. The local plan must mirror the active Issue scope and never replace Substrate for ownership, dependencies, or closure.
- Specialists are a normal operational surface here. Before specialist work, check `sp --help` and `sp list` / `specialists list` so you know the available roles and current CLI shape.
- For documentation, service understanding, and project/service context, use the canonical service-skills skill set (`/scope`, `/using-service-skills`) as the primary knowledge substrate.
- Never commit while an Issue claim is open. Release or close the Issue first.
- Before editing an existing function, class, or method, establish callers and blast radius: `codegraph callers <sym>` / `codegraph impact <sym>` on a fresh index.
- Before committing, run the tests the diff affects: `codegraph affected <changed files>`; a green graph is not a substitute for those tests.
- Do not edit generated files directly unless the task is explicitly to update generated artifacts.
- `.xtrm/config/hooks.json` is generated from `policies/*.json`; edit policies and run `npm run compile-policies`.
- `.xtrm/registry.json` is generated; run `npm run gen-registry` after adding/changing managed assets.
- `cli/dist` is tracked; rebuild with `npm run build` when CLI source changes.
- Ask before destructive, irreversible, production-impacting, or history-rewriting actions.

## Session start: targeted, not reconstructive

1. `sb issue ready`, `sb issue show <ref>` — locate the relevant current work.
2. `sb issue resume <ref>` — Resume Capsule (revision + checkpoint + Journal delta).
3. `sb issue claim <ref> --holder <who>` — claim before edits.

Resume from durable Substrate state, never from compacted chat memory.

For full Substrate workflow details, load `/using-xtrm` and use `sb --help`, `sb help <group> <verb>`, `xt --help`.

## Skill routing

| Need | Load/use |
|---|---|
| xtrm workflow, claim/edit/commit gates, session behavior | `/using-xtrm`; `sb --help`; `xt --help` |
| Specialist orchestration | latest `/using-specialists-*`, prefer `/using-specialists`; `sp --help` / `specialists --help` |
| Planning feature/epic work | `/planning` plus `/test-planning` |
| Tests and quality workflow | `/using-quality-gates`, `/using-tdd`, `/test-planning` |
| Docs sync | `/sync-docs`; use the canonical service-skills skill set for project/service context |
| Release | `/releasing` |
| Session close / PR flow | `/xt-end`, `/session-close-report` |
| Skill creation/update | `/skill-creator` |
| Hook work | `/hook-development` |
| Service routing | `/scope`, `/using-service-skills` when service territories exist |
| Code-graph exploration, impact, refactor | `/code-graph` |
| Pi long-running commands | `/bg` and the prompt indicator; start with `BashBackground`, watch with `Monitor`, stop with `BackgroundStop` |

## Project map

- `cli/src/commands/` — `xt` command implementations.
- `cli/src/core/` — install/update/runtime sync logic, registry scaffolding, Pi runtime, skills materialization.
- `cli/src/utils/` — worktree/session helpers and shared CLI utilities.
- `cli/src/tests/` and `cli/test/` — CLI and integration tests.
- `policies/` — source of hook/policy wiring; compile to `.xtrm/config/hooks.json`.
- `.xtrm/config/` — generated/runtime config payload installed into consumer projects.
- `.xtrm/hooks/` — hook payloads copied to projects.
- `.xtrm/skills/default/` — legacy per-repo path; canonical now at `~/.xtrm/skills/default/` (global SSOT).
- `.xtrm/skills/optional/` — legacy per-repo path; canonical now at `~/.xtrm/skills/optional/` (global SSOT).
- `.xtrm/ext-src/` and `packages/pi-extensions/extensions/` — Pi extension sources and packaged extension workspace.
- `skills/` — legacy/source skill mirror used by some checks and docs.
- `scripts/` — registry, packaging, policy, hygiene, and release helper scripts.
- `docs/` — architecture, release, ownership, cleanup, and user docs.
- `.wolf/` — OpenWolf project memory/anatomy/buglog state.

## Essential command surface

Keep only the commands an agent needs without another manual. Use `--help` for full syntax.

### Substrate / xtrm workflow

- `sb issue ready` — list claimable Issues.
- `sb issue show <ref>` — inspect contract, readiness, claim, Journal.
- `sb issue resume <ref>` — Resume Capsule for takeover.
- `sb journal show|latest <ref>` — bounded continuity window.
- `sb issue attest <ref> --outcome ready --policy <p> --attested-by <who>` — attest before claim.
- `sb issue claim <ref> --holder <who>` — claim before edits.
- `sb issue close <ref> --outcome <o> --reason="..."` — close after verification.
- `xt update --apply` — refresh xtrm-managed assets in a repo.
- `xt end` — close worktree session / PR flow when appropriate.
- `xt worktree audit-prs --json`, `branch-gc --json`, `restart-audit --json` — PR drift, safe branch-GC dry run, and restart/handoff hygiene.

### Specialists

- `sp list` / `specialists list` — discover available specialists.
- `sp ps` — inspect running specialist jobs.
- `sp feed <job-id>` — monitor job progress.
- `sp result <job-id>` — read final output.
- For orchestration policy, load latest `/using-specialists-*`, preferring `/using-specialists`.

### Code graph safety

- `codegraph status --strict` — exit 0 before any graph-derived claim; otherwise `codegraph sync` or answer without the graph.
- `codegraph impact <symbol> --depth 2` and `codegraph callers <symbol>` — required before changing a shared symbol **when the repository has a code-graph index**; with no index, say so and use `ast-grep` plus `rg` instead of skipping the check silently.
- `codegraph affected <changed files>` — required before commit / handoff verification; pair it with the tests actually run.
- `codegraph node <symbol>` / `codegraph explore '<question>'` — inspect callers/callees/flows before grep-heavy reads.
- `ast-grep -p '<pattern>' -l <lang>` — the default for structural questions; it needs no index and cannot be stale.

### Local validation

- `npm run gen-registry` — after managed asset or skill changes.
- `npm run compile-policies` — after policy changes.
- `npm run build` — after CLI source changes; `cli/dist` is tracked.
- `npm test --workspace cli` — CLI test suite; prefer targeted tests during iteration.
- `bun test packages/pi-extensions` — Pi extensions suite. It is a separate runner and a separate suite: a green `npm test --workspace cli` says nothing about it. `npm run test:scripts` and `npm run test:contracts` cover `scripts/__tests__/*.test.mjs` and `packages/contracts`. See `docs/test-suites.md` for the command-to-package map and why no single root script runs them.
- `npm run check:registry-pack-parity` and `npm run check:payload-hygiene` — package/registry hygiene.

## Claude Code notes

- For non-trivial or multi-step Claude Code work, create and maintain a small internal task plan before proceeding; keep it synchronized with the active Issue and clear/complete it as work progresses.
- For service/documentation context, route through `/scope` and the canonical service-skills skill set first.
- For an unfamiliar execution flow, `codegraph explore` or `codegraph node` beats grepping large trees; gate it on `codegraph status --strict`.
- Use `structured_return` for tests, builds, lint, typecheck, and other quality commands.
- Run long-running servers/watchers/log tails with `Bash` `run_in_background`; watch them with `Monitor`.
- Do not create markdown TODO lists for work tracking; use Substrate Issues.

## OpenWolf rules

- Before reading project files, check `.wolf/anatomy.md`.
- Before generating code, check `.wolf/cerebrum.md` Do-Not-Repeat entries.
- Before fixing bugs/errors, read `.wolf/buglog.json` for known fixes.
- After editing files, update `.wolf/anatomy.md` and append a concise note to `.wolf/memory.md`.
- After fixing a bug, failed test, failed build, or user-reported problem, log it in `.wolf/buglog.json` with root cause and fix.
- If a user correction reveals a durable preference or mistake, update `.wolf/cerebrum.md` immediately.

## Current gotchas

- `xt` has no `install` subcommand; fresh bootstrap is `xt init -y`, ongoing refresh is `xt update --apply`.
- Runtime skills view is flat `.xtrm/skills/active` (composed) and `~/.xtrm/skills/active` (global); legacy `active/claude` or `active/pi` paths are stale.
- New skills go under `~/.xtrm/skills/default/<name>/` (global SSOT); run `npm run gen-registry` and validate pack/registry parity.
- Specialist-owned skills must be edited in the specialists repo first, then vendored into xtrm-tools and shipped to `~/.xtrm/skills/default/`.
- Pi npm-provided skills may need exclusion from Pi runtime views to avoid collisions with the managed skill set.
- Worktrees do not carry ignored dependencies (`node_modules`, `.venv`); run the repo bootstrap inside the worktree when needed.
- `.xtrm/reports/` is gitignored; use `git add -f` only when a report should be committed.
- Per-repo `default/` and `optional/` are deprecated; migrate with `xt migrate skills --apply`.
- `pr-review-gate` GitHub Actions workflow is a required check on `main`/`master` across the 16 xtrm/mercuryintelligence/Jaggerxtrm-managed repos with real PR flow. Canonical template lives at `skills/security-pipeline/templates/.github/workflows/pr-review-gate.yml`; installed per-repo via `security-bootstrap.sh` and NOT auto-synced by `xt update --apply` — template changes require a manual fanout (see wave-1/wave-2 run Journals for the batch pattern).

## Quality gates

Run targeted validation relevant to the files changed. Common checks:

- Skill/asset changes: `npm run gen-registry`, `npm run check:registry-pack-parity`, `npm run check:skills-symlinks`.
- Policy/hook wiring: `npm run compile-policies`, then targeted policy tests.
- CLI source: `npm run build`, targeted `npm test --workspace cli -- <test>` or full `npm test --workspace cli` when appropriate.
- Package/release hygiene: `npm run check:payload-hygiene`, `npm run check:specialists-vendor`, `npm run check:skills-ownership`.

## References

- `README.md` — user-facing overview.
- `XTRM-GUIDE.md` — full workflow reference.
- `docs/release.md` — release/operator playbook.
- `docs/skills-ownership.json` and `docs/skills-ownership.md` — skill ownership and vendoring rules.
- `docs/plans/global-skills-migration.md` — global skills migration architecture and operator workflow.
- `~/.xtrm/skills/default/using-xtrm/SKILL.md` — current xtrm workflow behavior (global SSOT).
- `~/.xtrm/skills/default/agent-docs-maintainer/SKILL.md` — how to keep this file compact.
