# Rule map: project-management v1 → v2 (CORE-2905, draft)

Every rule id in the v1 `SKILL.md` (39 ids after the CORE-2866 retirements; rule 2 has sub-rules 2.2, 2.3, 2.4, so the table has 42 rows) gets one class:

- **INVARIANT**: a line nobody crosses. In v2 it lives in SKILL.md "Invariants" and names the tool, hook or guard that enforces it. Where no
  enforcement exists yet, the row names the follow-up that adds it; until then the invariant is prose.
- **DEFAULT**: what to do when there is no better idea. A session may depart from it and writes one `decision` entry with the reason. In v2 it
  lives in SKILL.md "Defaults", with its reason.
- **REFERENCE**: procedure or mechanics a session looks up when it needs it. Moves to a `references/` file; it is not in the prompt.
- **DELETED**: the reason no longer holds, or a tool already does it. The incident text stays findable with `journal-search`.

| v1 id | v1 title (short) | Class | v2 destination | Why |
|---|---|---|---|---|
| 1 | Fewer, richer agents (letters a-e) | DEFAULT, rewritten | SKILL D1 "Decompose by judgement" | The article's split conditions are kept as guidance, not as a proof gate. The "name the letter" and "measure with ccusage before splitting" requirements are dropped: the coordinator decides and journals the plan. The article targets product agents and itself keeps subagents for parallel work and verification, which is the coordinator's job. |
| 2 | Budget preflight before ANY launch | INVARIANT, relocated | SKILL I4 "Host budget"; enforcement follow-up F1 | Real failure (2026-10-18 swap storm). The launch-time refusal belongs in the launcher (`xt`, `specialist_dispatch`): F1 (CORE-2920). Until F1 lands, `gate.py --mode check` runs in the launch command. |
| 2.2 | Gate by action class | INVARIANT, relocated | SKILL I4 holds all thresholds: launch load1 <= 20 (operator, 2026-12-03; was 15), fan-out and per-item loops load1 <= 10 and concurrency <= 2, production jobs memory gate, fail closed, refuse above 2 x nproc (merges: memory gate only, as in I4) | Real failure (2026-10-18 swap storm). v1 `launching.md` "Limits" never held the thresholds, so I4 carries them. CORE-2920 does not cover them (it covers launch-time refusal only), so they stay prose in I4 until CORE-2920 is extended. |
| 2.3 | Caps (3 per lead, 2 subagents, manager launches no builders, host 18; the host cap is now opt-in) | split | Memory gate + opt-in host agent cap (off unless `agentCap` is set; operator 2026-12-13): INVARIANT I4. Per-lead 3 and per-role 2: DELETED. Manager launches no builders: DEFAULT D1 (Q1, decided yes) | The host cap protects the machine. Per-role caps duplicate it and stop a coordinator from using free capacity. |
| 2.4 | Preflight line in launch entry; reap after 2 h | REFERENCE | `references/launching.md` "Reaping" | Mechanics. |
| 3 | Save context and tokens (fresh scope, same-scope continuation, compaction) | REFERENCE | `references/worker.md` "Lifecycle", `references/continuity.md` | Mechanics of scope and compaction. The "Opus at effort low for routine" line is DELETED: effort follows the model guide (D2). |
| 14 | Status board | REFERENCE | `references/production.md` 7.1 "Status board" | Manager mechanics. |
| 15 | Pending operator items are `questions` rows | REFERENCE | SKILL D8 (one `@operator` comment plus a `questions` row); `references/manager.md` "The operator" | Enforced by `operator-desk` / `pm_question.py`. |
| 16 | Audits and research become review pages | DEFAULT | SKILL D8 "Evidence the operator can open" | Keeps the intent; the visual-style detail moves to the style skill. |
| 17 | Keep the bases synced (timer) | DELETED | none in v2 (v1 `references/setup.md` has no timer text; a `systemd-run --user` timer every 10 min fast-forwards the manager and lead worktrees) | A timer does it; no agent action is needed. Add one line to `setup.md` at install if the operator wants it findable. |
| 18 | Rules go into this skill | DEFAULT, rewritten | SKILL "Changing this doctrine" (rule lifecycle) | v1 made rule growth the normal path (governance study: agents add rules far more often than they remove them). v2 requires owner, scope, reason, sunset and a matching deletion. |
| 19 | DRY is per target | REFERENCE | `references/production.md` 1.1 | Repo fact. Better in the repo's DEPLOY.md. |
| 20 | Times from `date -u`; name the band | INVARIANT (narrow) | SKILL I1 (GO entries); detail in `references/production.md` 1.2 | Real failure (stamps 7-15 min off). Scope narrowed to GO/window entries. |
| 21 | Prefer hotfix to promotion | REFERENCE | `references/production.md` 1.3 | Procedure. |
| 23 | Gate by cost; never skip silently | INVARIANT | SKILL I4 (a refused gate leaves a retry with id and deadline, or a journaled skip with the reading) | v1 text: no retry id means a skip. The `gate.py --mode check\|watch` command stays in the launch command. Arming the retry is not in CORE-2920's contract; the clause stays prose in I4 until CORE-2920 is extended. Light work gating on memory only is covered by I4's memory gate. |
| 24 | Stop loops before `/new` | REFERENCE | `references/continuity.md` | Mechanics. |
| 27 | Several changes per night | DEFAULT | SKILL D6 "Land as soon as ready" | Kept. |
| 29 | Models per role | DEFAULT, rewritten | SKILL D2 "Model by the work, not by the seat" | v1 put judgement roles (planner, board-helper audit, worker on HIGH) on flash models. v2 picks the model by scrutiny of the work. |
| 30 | Usage limit / 429: switch provider | REFERENCE | `references/launching.md` "Limits" | Mechanics. Already reflected in specialist fallback models. |
| 31 | Pane monitors check liveness | REFERENCE | `references/launching.md` "Liveness" | Mechanics. |
| 33 | Service knowledge first; code-graph | DEFAULT | SKILL D7 "Evidence before edits" | Tool routing. Shortened; detail in the skills themselves. |
| 34 | PASS/STOP criteria from a traced artefact | INVARIANT | SKILL I1 | Real failure (accepted a STOP case). Part of the GO evidence. |
| 35 | Lessons and rotation | split | SHA pasting: INVARIANT I1/I2 (merge-check and GO). Rotation: REFERENCE `references/continuity.md` | |
| 36 | Operator attention via Jira mention | INVARIANT I3 + REFERENCE | I3; text rules in `references/jira.md` | `post-guard.py` enforces it. |
| 37 | Every dispatch points to its rules | DELETED | none | The role prompt and `pm_session.py show` already load the role file. Repeating it in every prompt adds tokens. |
| 39 | Token economy (ASD-STE100, batching, code mode trial, ccusage ranking) | DEFAULT, rewritten | SKILL D9 "Spend tokens on the problem" | Batching kept. The strict one-instruction-per-sentence style for all output is DELETED for internal work (Fable 5.2 guide: hard style limits make prose choppy); it stays for operator-facing procedures. The code-mode trial moves to its own issue. |
| 40 | Report by journal, message by exception | DEFAULT, rewritten | SKILL D4 "Journal first, wake on events" | v1's "never acknowledge, silence is consent, hourly read only" holds back routine coordination (Fable 5.2 guide: a rule against messaging made the model hold back about half of routine messages) and makes the manager the bottleneck. v2 keeps journal-first and adds event wakes for blockers (follow-up F3, related CORE-2713). |
| 41 | Window lineage before a GO | INVARIANT | SKILL I1; procedure in `references/production.md` 1.4 | Real failure. `window-lineage.py` is the tool. |
| 43 | Prerequisite check is the GO owner's duty | INVARIANT | SKILL I1; procedure in `references/production.md` 1.5 | Real failure. |
| 44 | Reviews | INVARIANT (core) + DEFAULT (paths) | I2: a bot review at the exact head (merge guard). D5: which reviewer, same-reviewer delta | The guard enforces the invariant; the routing is a default. |
| 45 | Window look-ahead | REFERENCE | `references/production.md` 1.6 | Procedure. |
| 48 | Batch by code area | DEFAULT | SKILL D6 | Kept. |
| 49 | Merge on arrival | DEFAULT | SKILL D6 | Kept. |
| 50 | Batch the rulings | DEFAULT | SKILL D6 | Kept. |
| 51 | Land as soon as ready; never cut the operator's scope | split | Scope: INVARIANT I7 (no enforcement possible: the operator's word). Landing: DEFAULT D6 | |
| 52 | Contract names the probes that earn their call | DEFAULT, rewritten | SKILL D3 "Contracts say what and how to verify" | The work-shape table moves to `references/lead.md` as guidance. The "no letter → not attested" and "a call with no letter is a finding" lines are DELETED. |
| 53 | Planning shape at create | INVARIANT | SKILL I6 | `sb` fails closed on a missing scrutiny; the attest step checks the sections. |
| 54 | Who closes; close-on-finish sweep | DEFAULT | SKILL D3; sweep in `references/lead.md` | Kept. |
| 55 | Read the help before a new `sb` verb | DELETED | none | Generic tool hygiene; `sb` fails with its usage line. |
| 56 | One common goal | DEFAULT | SKILL "Goal" (top) | Promoted to the opening of the skill: the goal drives the defaults. |
| 57 | Park instead of idling | REFERENCE | `references/continuity.md` "Park and wake" | Mechanics. |
| 58 | Lean `verification/` folder | DEFAULT | SKILL D8 | Kept, shortened; CI wiring stays in the repo issue. |

## Unnumbered v1 lines

The v1 `SKILL.md` also carries lines with no rule number. Each has a class and a destination.

| v1 section | Class | v2 destination | Why |
|---|---|---|---|
| Header ("Rule numbers are stable ids", "Slim way", setup note, "Lost?") | DELETED / DEFAULT / REFERENCE | Rule-number note: DELETED (v2 has no stable rule numbers; this map is the bridge). "Slim way" (rules 48-50): SKILL D6. Setup note and "Lost?": `references/setup.md`, `references/instructions.md` (indexed in SKILL) | v2 ids are I1-I7 and D1-D10. |
| Intro: "Neither the manager nor a lead builds or reviews code"; the advisor line | DEFAULT | D1 (manager launches no builders, Q1) and D5 (advisor argues each option) | Kept as defaults. |
| 3. Workers (fleet) preamble: re-read the section and "Daily operations" after every compaction and every 4 h | DEFAULT, rewritten | SKILL "Goal" (`pm_session.py show` after every compaction); SKILL index (worker.md "at launch and after compaction") | The 4 h timer is DELETED: v2 re-reads on compaction and launch only. |
| Who does what (roles table, "address peers by role") | DEFAULT | SKILL "Roles"; routing by role stays in `scripts/route_target.py` | Roles shortened to accountability. |
| The rule: two systems, bound files | INVARIANT + REFERENCE | I6 (no shadow tracker, one record); scratch/durable-document binding (`path@sha` decision, `--context-refs`, `--artifact`, Jira attachment) stays in `references/substrate.md` | The binding commands are mechanics. |
| 1. Start / Shape of a project | REFERENCE | Dropped from the v2 index; v1 `references/project-start.md` stays in the pack (README, "What v2 keeps and drops") | Read once per project. |
| 2. Run: journal one fact per entry; finding becomes a child issue; scope change is a new revision | REFERENCE | `references/substrate.md` (unchanged); I6 for the revision rule | Mechanics. |
| 2. Run: a deploying PR needs a window Task | REFERENCE | `references/production.md` 3 and 6 | Production procedure. |
| 2. Run: every PR reviewed, delta by the same reviewer | DEFAULT | D5, D6 | Kept. |
| 2. Run: after the merge confirm main equals the head CI tested; else the next CI or a canary proves the combination | INVARIANT | SKILL I2 | Restored in this revision; the earlier draft dropped it. The merge-check enforces only the review at the head; this post-merge clause is held as prose (no follow-up exists). |
| 2. Run: review at the exact head; marker `run=` is the agent session id | INVARIANT + REFERENCE | I2; `references/substrate.md` "Merges: the review at the exact head" | The merge guard enforces the review at the head. |
| 2. Run: close with outcome and reason; the close gate reads link rows | REFERENCE | `references/substrate.md` "Links and the close gate" | Mechanics. |
| 2. Run: Jira reads, status moves by transition id, every comment through `post-guard.py` | INVARIANT I3 + REFERENCE | I3 (includes "Substrate drives Jira status; no Automation rule or smart commit"); `references/jira.md` | Comments enforced by `post-guard.py`; the rest is prose. |
| 2. Run: board-scale checks as AgentRun workflows | REFERENCE | v1 `references/agentrun.md` stays in the pack | Board audit only. |
| 4. /goal keeps everyone alive | DEFAULT | SKILL "Goal" and `pm_session.py show`; the `/goal` stored as a `handoff` entry stays in `references/continuity.md` | The goal prompt is mechanics. The v1 "mandatory" and 4,000-character limit are dropped as style. |
| 5. Continuity | REFERENCE | `references/continuity.md` | Pointer only. |
| Modes (Light vs Full; Jira is the only calendar) | REFERENCE | `references/jira.md` (window Task, four date fields) and `references/production.md` 4 | Mode choice happens once at project start. |
| Pitfalls: fan-out can lock the host | INVARIANT | SKILL I4 | Same incident as rule 2. |
| Pitfalls: scripted Jira create must not duplicate (search label `substrate:<ref>` and exact summary) | REFERENCE | `references/jira.md`; follow-up T4 (the projection tool does it) | Mechanics. |
| Pitfalls: plain-words operator Jira text; never relay a privileged approval; newest of two crossed messages | DEFAULT + INVARIANT | D8 (plain-words operator text); I5 (a privileged approval is never relayed between sessions); D4 (act on the newest of two crossed messages) | Kept in short form. |
| Evals | DELETED | none | Operator decision 2026-12-12: no eval runs; README "Operator decisions" and SKILL "Changing this doctrine" give the before and after measure. v1 `references/eval.md` stays in the pack. |
| Read-when index (instructions, evals, Jira scripts) | REFERENCE | SKILL index; dropped entries listed in README | See README. |
| v1 manager §2 Journal discipline | REFERENCE | `references/substrate.md` (syntax, `--semantic <file>`, wrapper entries). The service-knowledge drift note is DELETED: the per-edit hook was removed on 2026-10-24 | Mechanics. |
| v1 manager §12 Jira hygiene and background rules | REFERENCE | `references/production.md` 8.4 | Moved with the housekeeping sections. |

## Counts

| Class | Entries | v1 ids |
|---|---|---|
| INVARIANT (whole or core part) | 13 | 2, 2.2, 2.3 (host cap), 20, 23, 34, 35 (SHA), 36, 41, 43, 44 (head review), 51 (scope), 53 |
| DEFAULT | 17 | 1, 16, 18, 27, 29, 33, 39, 40, 44 (paths), 48, 49, 50, 51 (landing), 52, 54, 56, 58 |
| REFERENCE | 12 | 2.4, 3, 14, 15, 19, 21, 24, 30, 31, 35 (rotation), 45, 57 |
| DELETED | 8 | 2.3 (per-role caps), 17, 37, 55, parts of 1, 39, 40, 52 |

The 42 rows are 39 ids plus 2.2, 2.3, 2.4. Entries sum to 50 (13 + 17 + 12 + 8) because 2.3, 35, 44, 51 and the parts of 1, 39, 40, 52 are split across classes.

## Follow-ups this draft depends on (not in CORE-2905's scope)

- **F1** (CORE-2920) Launcher gate: `xt claude|pi` and `specialist_dispatch` run the memory and load gate and the host cap themselves, and refuse with the
  reading. Only the launch-gate part of I4 then leaves the prompts. The fan-out and per-item gate, the production-job gate and the retry arming stay in I4 until CORE-2920 is extended.
- **F2** (CORE-2921) Refread gate (`hooks/action_gate.py`): require only the session's own role file (v2 manager.md is about 2k tokens), not three files.
- **F3** (CORE-2924) Event wakes: a `blocker` or `decision-needed` journal entry wakes its addressee (manager or lead) at once; the hourly read stays as the
  sweep. Related: CORE-2713.
- **F4** (CORE-2923) Specialist JSON for `manager`, `lead`, `worker`: replace `prompt.system` with `role-prompts.md` and cut `mandatory_rules.inline_rules` to
  the invariants.
- **F5** (SPECIALISTS-4542) Model routing: `planner` and the worker on HIGH/CRITICAL contracts default to Sonnet; flash stays for LOW/MEDIUM and routine helpers.
  The launcher reads the model from scrutiny (tooling.md T1).
- **F6-F11** The tooling items in `tooling.md`: T2 review header and marker, T3 review by risk class, T4 Jira projection and writer gate, T5
  session reaper, T6 pr-reviewer PM references, T7 liveness hook false positive.
