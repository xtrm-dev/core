# XTRM

> [!WARNING]
> **Documentation freshness**
>
> XTRM is evolving quickly. Long-form documentation can lag behind the current runtime.
> For the exact revision or installed version you are using, treat these as the operational authorities:
>
> 1. the source and generated contracts at that revision;
> 2. `xt --help` and `xt <command> --help`;
> 3. the canonical workflow skills, especially `/using-xtrm`, `/multiplexing`, and `/using-specialists`;
> 4. `CHANGELOG.md`, release notes, and merged pull requests.
>
> The README is an orientation surface, not a substitute for the live command contract.


**XTRM (`xt`) is a durable multi-agent coding runtime for Pi, Claude Code, Codex, and Specialists.**

> [!NOTE]
> **Naming**
>
> **XTRM** is the whole stack. **Core** is its control-plane component and this repository’s name.
> Core is currently distributed on npm as `xtrm-tools`; that package name is transitional
> and is planned for retirement as the repositories converge.


It gives coding workers an isolated place to work, a durable contract to work from, the tools and skills they need, and a way to coordinate with other workers without rebuilding the whole system from chat history every time.

```text
xt pi / xt claude / xt codex
            │
            ├── isolated worktree + durable session
            ├── project/system context
            ├── skills + tools + deterministic hooks
            ├── Bead work contract + tracked state
            ├── native/extension peer coordination
            └── Specialists when the work is role-shaped
```

Pi is the harness I use most and the richest XTRM integration, but the runtime is deliberately harness-aware rather than Pi-only.

> **Give every worker a great contract.**

That is the principle most of XTRM grows out of.

## Planning is part of the runtime

One thing we keep removing from agents is the need to rediscover the system before they can do the job.

In XTRM, that system is the codebase.

Before substantial work is dispatched, planning is a real stage. We want to know what changed recently, which code paths are involved, what already exists and should be reused, the blast radius, dependencies, constraints, likely failure modes, and what will actually prove the work is complete.

Then we write the Bead.

Not a better side prompt. A durable work contract.

A dispatchable contract has these baseline fields:

```text
PROBLEM
SUCCESS
SCOPE
NON_GOALS
CONSTRAINTS
VALIDATION
OUTPUT
```

For substantial, ambiguous, high-risk, or review-sensitive work, add explicit `SCRUTINY` so the worker also knows what deserves adversarial attention.

Two rules matter a lot:

1. **A draft task can exist, but it cannot run.** A draft may still contain unknowns; dispatch requires a grounded contract.
2. **For tracked work, the Bead is the prompt.** If an important requirement exists only in the orchestrator's head, chat history, or an extra side prompt, the contract is wrong. Fix the contract.

The worker should spend its turn solving the job, not reconstructing what the job was supposed to be.

[Beads](https://github.com/Jaggerxtrm/beads) is the durable issue/work-state dependency underneath this model: roughly an agent-native Jira-like board backed by Dolt. It gives contracts identity, dependencies, claims, state, history, evidence, and a place for the next worker to resume. Beads is an important substrate; it is not the definition of XTRM.

## The model call is downstream

The same failure mode shows up outside software.

A coding agent can be given a repository and waste half a turn rediscovering what changed, what matters, and which abstractions are real. A market agent can be handed raw feeds and produce a convincing answer while silently reconstructing the wrong market state.

The architecture is the same:

```text
CODE

repository
  → system understanding
  → planning
  → work contract
  → worker


MARKETS

feeds
  → domain model
  → structured market state
  → agent
```

More raw context does not decide what matters. Somebody has to understand the domain well enough to structure it first.

Better models help downstream of that work. They do not remove the need to understand your own system or domain. If anything, agents make expertise more valuable because encoded expertise can be reused across workers instead of re-explained in every session.

**Not agents replacing expertise. Making expertise executable.**

## One system, multiple workers

XTRM workers are told that they are participating in a multi-agent system rather than acting as isolated chats.

The launcher gives each worker an isolated worktree/session and can inject role-specific system context, tools, skills, and the Bead contract:

```bash
xt pi feature-name
xt claude feature-name
xt codex feature-name

xt pi --role executor --issue <id>
xt claude --role reviewer --issue <id>
```

The normal choice is the smallest execution shape that fits the job:

- keep coherent work in the current session when it already has the right context;
- use native subagents for bounded independent questions;
- use `xt pi`, `xt claude`, or `xt codex` peers for long-lived or isolated parallel work;
- use Specialists for governed role-shaped execution;
- use deterministic scripts/tools for mechanics that do not need model judgment.

### Coordination is native-first

XTRM does not require tmux message scraping to make agents talk to each other. The `multiplexing` skill defines coordination semantics—ownership, send/ask/reply behavior, continuation, wakeup, and durable handoff—while using the best native or extension transport available.

In the Pi environment I use the first-party `intercom` extension inside `@jaggerxtrm/pi-extensions`:

- `SendMessage` (send/ask/reply), `ListAgents` (roster), `/intercom` and `/rename` for targeted Pi ↔ Pi communication;
- the first-party Claude transport for Pi ↔ Claude Code communication through Claude's cross-session messaging protocol (enabled with `intercom.claudeTransport`);
- Claude Code's own peer/team messaging for Claude ↔ Claude coordination when available.

The retired `pi-intercom` and `pi-claude-link` packages stay credited as design/behavior sources in the adoption-credits ledger; they are no longer installed.

Peer messages are coordination input, not a substitute for user authority or durable work state. The durable source remains the contract, repository, Bead, and recorded execution evidence.

## Pi is the deepest XTRM integration

Pi is my preferred harness because its extension model lets XTRM expose the runtime without hiding what the agent is doing.

### `xtrm-ui`

XTRM ships its own Pi UI layer as part of `@jaggerxtrm/pi-extensions`.

I tailored it around how I supervise agents: I usually want to see the commands they run, which tools they call, how those tools are being used, and enough output to intervene when critical work starts going in the wrong direction.

`xtrm-ui` therefore keeps execution visible while making it denser rather than opaque. It owns XTRM's Pi header, themes, editor density, and native/external tool presentation. Tool execution remains Pi-native; the UI changes presentation rather than mutating model-facing results. XTRM's `custom-footer` extension owns the compact status/footer surface.

See [docs/xtrm-ui.md](docs/xtrm-ui.md).

### Persistent Python kernel

The Pi extension package also ships `python-kernel`, a persistent sequential `python` tool. Variables, imports, and functions survive across calls until reset. The current implementation also supports Python-backed skills as importable kernel modules (`skillbridge`), a small standard-library prelude, bounded output/truncation behavior, and a mutation-audit seam.

The goal is the same as elsewhere in XTRM: do not make the worker reconstruct useful machinery repeatedly when a stable runtime primitive can provide it.

### `substrate-suggest`

See [docs/pi-extensions.md](docs/pi-extensions.md) for the extension model and [docs/xtrm-ui.md](docs/xtrm-ui.md) for card rendering.

`@jaggerxtrm/pi-extensions` includes `substrate-suggest`, an advisory extension that suggests Substrate work duties (journal kinds, checkpoints, claim renewals, closures, contract revisions) at `agent_end`.

It uses deterministic rules first and queries Jev (Typesafe System One Choice and Noul classifiers) when semantic judgment is required. It automatically binds to the current Substrate issue from in-session tool calls and recent activity without requiring environment variables. Beyond issue duties, `substrate-suggest` includes:
- **Wait-guard:** detects when an agent declares it will wait for an external event (like CI or builds) without setting a monitor, treating the wait as a potential blocker.
- **Service knowledge:** points agents toward relevant service skills defined in `.xtrm/skills/<pack>/service-knowledge/service-registry.json`.
- **Tool nudges:** gently steers recursive `grep` and ad-hoc `python3` invocations toward faster alternatives (`ast-grep`, `CodeGraph`, and `python-kernel`).

Suggestions appear as house cards: a dim purple box (`#8d7fe8`) with a `(● suggestion)` title, italic interior, and magenta-bold highlights on the tokens you act on (issue refs, `sb`/`SendMessage`/`BashBackground` calls, file paths). Every injected block carries `<xtrm_context>` provenance so injected doctrine never blurs with the operator's own words. Suggestions are purely advisory, fail open, enforce per-scope cooldowns, log decisions to `~/.xtrm/substrate-suggest/log.jsonl`, and can be disabled with `--no-substrate-suggest` or `SUBSTRATE_SUGGEST=off`.

### `skill-suggest`

See [docs/pi-extensions.md](docs/pi-extensions.md) for the extension model.

`skill-suggest` brings Jev skill suggestions natively into Pi over curated XTRM skill packs.

It maintains a two-tier roster covering both top-level skills (`SKILL.md`) and their nested reference doctrine (`references/*.md`):
- **Input seam:** names the relevant skill or reference in a labelled `<xtrm_context kind="skill-doctrine">` block (id, one-line description, file path) and posts it as its own message — the operator's prompt is never rewritten, so their words stay their words. The model reads the file itself.
- **Intention seam (`agent_end`):** inspects the agent's own final message to determine if its stated next step requires specific doctrine, delivering the same labelled block as a `followUp` for the next turn.

Decisions are gated by a two-stage Jev classification (evaluating whether documented procedure is needed and whether prose alone suffices, followed by Choice selection). Typed `/skill:<name>` commands continue to work directly. Evaluations log to `~/.xtrm/skill-suggest/log.jsonl`, and the extension can be disabled with `--no-skill-suggest` or `SKILL_SUGGEST=off`.

### Managed Pi environment

`xt init` / `xt update` manage the Pi environment XTRM expects rather than leaving every machine to accumulate a different ad-hoc package set.

The managed set includes code intelligence, guardrails, goals and tasks, XTRM extensions and service knowledge, structural code search, agent runs, context tooling, and the Substrate integration. Subagents, MCP access, worktrees, inter-agent communication and background work are built into Pi or the first-party extensions.

Representative packages include:

```text
@aliou/pi-guardrails
@narumitw/pi-goal
@tintinweb/pi-tasks
pi-ast-grep
@jaggerxtrm/pi-extensions
@jaggerxtrm/pi-service-knowledge
@parcha/agentrun-pi@beta
billion-context
@jaggerxtrm/substrate
pi-claude-bridge@0.12.0
```

The Claude Code bridge (`pi-claude-bridge`) is managed optional, pinned to `0.12.0`, and installs into the user Pi npm store (`<agentDir>/npm/node_modules/pi-claude-bridge`), where the specialists Claude Code route resolves its `src/index.ts` entry. Installing it does not enable that route: the route stays opt-in through `claude_bridge.enabled` in the specialists config, and Core writes that setting only through `xt claude-route enable`, which requires explicit operator consent after naming the billing implication (CORE-2632, [docs/xt-claude-route.md](docs/xt-claude-route.md)). The `claude` CLI is optional at install; `xt doctor` warns when it is missing because the route then refuses at dispatch, and reports the running Node against the package's `>= 20` floor.

The live managed registry in Core is authority for exact install selectors. Local Core development may load `packages/pi-extensions` from the checkout, but the portable managed identity is `npm:@jaggerxtrm/pi-extensions`—never a developer-specific absolute path.

## Understand the codebase before changing it

XTRM treats codebase understanding as part of execution rather than optional browsing.

`pi-ast-grep` adds structural code search to the Pi environment, and the `codegraph` CLI answers call-graph questions (blast radius, callers, affected tests) from a local index. Normal text and repository search remains available where it is the better primitive. GitNexus is retired for this repository's doctrine: the MCP server was removed machine-wide and no instruction here calls its tools or CLI. The CLI may still be installed, a Pi session may still expose `gitnexus_*` through the `pi-gitnexus` extension, but `xt init` does not install or run GitNexus.

For regressions, `engineering-quality` requires causal reconstruction rather than speculative patching:

```text
symptom
  → first bad observation
  → failing code / data / control path
  → recent relevant change
  → commit body + diff
  → PR / Bead / worker intent
  → causal mechanism
  → smallest correction that preserves valid intent
  → regression proof
```

The point is not to blame the newest commit. It is to understand what changed, why it changed, how that change reached the failing path, and whether it introduced the defect, exposed an older defect, or is merely correlated with it.

## Deterministic enforcement where judgment is unnecessary

Skills teach procedures and judgment. Hooks/extensions enforce lifecycle rules. Scripts handle deterministic mechanics.

XTRM currently uses deterministic runtime machinery for things such as:

- Bead claim/edit/commit lifecycle gates (claim/edit/commit enforced; close succeeds directly — no close-time memory gate);
- global-first hooks posture: canonical hooks live globally and project writes already covered globally are skipped (no per-project hook duplication, no `bd-prime` permission grant);
- worktree boundaries and stale-worktree checks;
- quality checks;
- claim/compact/session restoration;
- Specialist execution boundaries;
- code-graph context (explicit `codegraph` / `ast-grep`, no automatic enrichment);
- pending coordination/reply reminders;
- debug/runtime event logging.

This keeps critical workflow rules out of prose that a model might simply forget.

See [docs/hooks.md](docs/hooks.md) and [docs/policies.md](docs/policies.md).

## Skills v4

The always-active skill surface is intentionally small:

| Skill | Purpose |
|---|---|
| `using-xtrm` | system doctrine, contracts, evidence, multi-agent behavior |
| `multiplexing` | native-first peer coordination and continuation |
| `planning` | contracts, decomposition, board triage, tests, premortem |
| `engineering-quality` | causal debugging, review, testing, verification, reduction |
| `using-specialists` | Specialists execution plus advanced Specialist references/assets |
| `code-graph` | structural and call-graph evidence: exploration, impact, debugging, refactoring, review |
| `skill-creator` | skill authoring, scripts, evals and promotion discipline |
| `find-skills` | governed discovery/import of additional skills |

Domain-specific capabilities stay opt-in so every worker does not pay their context/routing cost:

`architecture-design`, `data-engineering`, `personal-tools`, `research-methods`, `security-ops`, `sre-ops`, `xt-optional`, `xtrm-development`, and `xtrm-maintenance`.

See [docs/skills.md](docs/skills.md) and [docs/skills-v4-preservation-matrix.md](docs/skills-v4-preservation-matrix.md).

## Specialists

[`@jaggerxtrm/specialists`](https://www.npmjs.com/package/@jaggerxtrm/specialists) is XTRM's governed role/job execution backend.

`using-specialists` is the single runtime skill entry point. KPI analysis, NodeSupervisor, script-class execution, and Specialist-definition authoring live underneath it as references/assets rather than four more always-visible skills.

Use the live CLI/registry when exact roles matter:

```bash
specialists list --full
sp help
```

## SRE and service knowledge

The optional `sre-ops` pack applies the same causal-reconstruction idea to production incidents. It correlates metrics, Grafana dashboards/panel queries, traces, logs, service topology, deploy identity, commits, PRs, Beads, and worker intent.

For observability MCP servers, XTRM prefers the low-context `mcpq` CLI rather than injecting every Grafana/Prometheus/Tempo/OpenTelemetry schema into the agent by default:

```bash
mcpq servers
mcpq <server> list-tools
mcpq <server> describe <tool>
mcpq <server> call <tool> ... --json
```

Service-specific topology/runbook freshness belongs to the `service-knowledge` subsystem. Generic SRE reasoning should consume that knowledge, not duplicate it.

## Research and Exa MCP

Web research runs through the managed Exa MCP baseline, available in both the Claude-family config and the Pi config. The `research-methods` pack owns the research workflow; Exa auth prefers OAuth and secrets never belong in repository config.

See [docs/mcp-servers.md](docs/mcp-servers.md).

## Durable board state

Beads/Dolt remains board authority. For durable external/export inspection, the current board-audit gen-2 mechanism publishes only board transport artifacts to the permanent orphan branch:

```text
board-audit-export-do-not-cancel
```

That replaces the old one-shot `issue-triage` exporter.

## Quick start

```bash
npm install -g xtrm-tools @jaggerxtrm/specialists

xt bootstrap
xtrm init

xt --version
sp --version
xt doctor
```

Start work:

```bash
xt pi feature-name
xt claude feature-name
xt codex feature-name

# tracked role-shaped work
xt pi --role executor --issue <id>
xt claude --role reviewer --issue <id>

# resume / finish
xt attach
xt end
```

Inspect skills and optional packs:

```bash
xt skills list --global --json
xt skills list --local --json
xt skills enable sre-ops --global
```

Update managed runtime state:

```bash
xt update --repo .          # preview
xt update --apply --repo .  # reconcile
xt doctor
```

Use live `xt <command> --help`, `sp help`, and `specialists list --full` for exact flags and runtime-specific capabilities.

## Local checkouts

On a machine that runs XTRM from local git checkouts (the operator's laptop and the server) instead of npm, the checkout phase of the machine bootstrap sets up or updates the four checkouts, their links and the tmux guard:

```bash
xt update --from-checkouts   # clone/fast-forward, install, link, install the tmux guard, report
xt init --from-checkouts     # the same on a first install
```

A machine opts in with `~/.xtrm/config/checkouts.json` (`{ "root": "~/dev" }`); after that, `xt update` reports drift read-only, `xt update --apply` keeps the checkouts current, and `xt doctor` reports their drift. It never discards uncommitted work: a dirty, diverged or wrong-branch checkout stops that repository and is reported. The report names every binary, the checkout, commit and version it resolves to.

On a machine with no `xt` yet, `scripts/bootstrap.sh` clones `core` and then runs the same command. See [docs/local-checkouts.md](docs/local-checkouts.md).

| [XTRM-GUIDE.md](XTRM-GUIDE.md) | full architecture and workflow reference |
| [docs/worktrees.md](docs/worktrees.md) | `xt` worktrees, attach/end/reap and isolation |
| [docs/xt-pi-role.md](docs/xt-pi-role.md) | role launcher and Specialist behavior |
| [docs/xt-claude-channels.md](docs/xt-claude-channels.md) | `xt claude` channel wake and the managed settings it needs |
| [docs/xt-claude-route.md](docs/xt-claude-route.md) | `xt claude-route` consent-gated Claude Code route switch |
| [docs/xtrm-ui.md](docs/xtrm-ui.md) | XTRM Pi UI/themes/tool rendering |
| [docs/pi-extensions.md](docs/pi-extensions.md) | Pi extension/runtime integration (incl. `substrate-suggest` and `skill-suggest` Jev suggestion extensions) |
| [docs/skills.md](docs/skills.md) | current skills-v4 catalog and tier model |
| [docs/skills-v4-preservation-matrix.md](docs/skills-v4-preservation-matrix.md) | v3 → v4 capability disposition |
| [docs/skills-ownership.md](docs/skills-ownership.md) | Core/Specialists skill ownership and vendoring |
| [docs/hooks.md](docs/hooks.md) | deterministic hooks and event wiring |
| [docs/mcp-servers.md](docs/mcp-servers.md) | managed MCP servers including Exa research |
| [docs/policies.md](docs/policies.md) | policy compiler and runtime parity |
| [docs/cli-architecture.md](docs/cli-architecture.md) | install/update/composition internals |
| [docs/local-checkouts.md](docs/local-checkouts.md) | `xt update`/`xt init`/`xt doctor` handling of the local `core`/`xtrm`/`xtmux`/`specialists` checkouts, links and tmux guard |
| [docs/xt-review-prepare.md](docs/xt-review-prepare.md) | `xt review prepare`: deterministic review evidence bundle (CI, OCR, impact, dead code, markers) |
| [docs/testing.md](docs/testing.md) | validation checklist |
| [docs/release.md](docs/release.md) | release/publish contract |
| [CHANGELOG.md](CHANGELOG.md) | version history |

---

**Version 0.12.0** · MIT License
