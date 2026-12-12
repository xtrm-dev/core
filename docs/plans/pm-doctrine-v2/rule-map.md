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
| 2 | Budget preflight before ANY launch | INVARIANT, relocated | SKILL I4 "Host budget"; enforcement follow-up F1 | Real failure (2026-10-18 swap storm). Belongs in the launcher (`xt`, `specialist_dispatch`), not in every coordinator's reasoning. Until F1 lands, `gate.py --mode check` runs in the launch command. |
| 2.2 | Gate by action class | INVARIANT, relocated | SKILL I4; thresholds in `references/launching.md` "Limits" | Same. The thresholds are data for the gate, not doctrine. |
| 2.3 | Caps (3 per lead, 2 subagents, manager launches no builders, host 18) | split | Host cap 18 + memory gate: INVARIANT I4. Per-lead 3 and per-role 2: DELETED. Manager launches no builders: DEFAULT D1 (open question Q1) | The host cap protects the machine. Per-role caps duplicate it and stop a coordinator from using free capacity. |
| 2.4 | Preflight line in launch entry; reap after 2 h | REFERENCE | `references/launching.md` "Reaping" | Mechanics. |
| 3 | Save context and tokens (fresh scope, same-scope continuation, compaction) | REFERENCE | `references/worker.md` "Lifecycle", `references/continuity.md` | Mechanics of scope and compaction. The "Opus at effort low for routine" line is DELETED: effort follows the model guide (D2). |
| 14 | Status board | REFERENCE | `references/production.md` 7.1 "Status board" | Manager mechanics. |
| 15 | Pending operator items are `questions` rows | REFERENCE | `references/manager.md` "The operator" | Enforced by `operator-desk` / `pm_question.py`. |
| 16 | Audits and research become review pages | DEFAULT | SKILL D8 "Evidence the operator can open" | Keeps the intent; the visual-style detail moves to the style skill. |
| 17 | Keep the bases synced (timer) | REFERENCE | `references/setup.md` | A timer does it. |
| 18 | Rules go into this skill | DEFAULT, rewritten | SKILL "Changing this doctrine" (rule lifecycle) | v1 made rule growth the normal path (governance study: agents add rules far more often than they remove them). v2 requires owner, scope, reason, sunset and a matching deletion. |
| 19 | DRY is per target | REFERENCE | `references/production.md` 1.1 | Repo fact. Better in the repo's DEPLOY.md. |
| 20 | Times from `date -u`; name the band | INVARIANT (narrow) | SKILL I1 (GO entries); detail in `references/production.md` 1.2 | Real failure (stamps 7-15 min off). Scope narrowed to GO/window entries. |
| 21 | Prefer hotfix to promotion | REFERENCE | `references/production.md` 1.3 | Procedure. |
| 23 | Gate by cost; never skip silently | INVARIANT I4 + REFERENCE | I4; retry mechanics in `references/launching.md` | A refused gate still arms a retry; that is the gate's job (F1). |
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

## Counts

| Class | Entries | v1 ids |
|---|---|---|
| INVARIANT (whole or core part) | 13 | 2, 2.2, 2.3 (host cap), 20, 23, 34, 35 (SHA), 36, 41, 43, 44 (head review), 51 (scope), 53 |
| DEFAULT | 17 | 1, 16, 18, 27, 29, 33, 39, 40, 44 (paths), 48, 49, 50, 51 (landing), 52, 54, 56, 58 |
| REFERENCE | 13 | 2.4, 3, 14, 15, 17, 19, 21, 24, 30, 31, 35 (rotation), 45, 57 |
| DELETED | 7 | 2.3 (per-role caps), 37, 55, parts of 1, 39, 40, 52 |

The 42 rows are 39 ids plus 2.2, 2.3, 2.4. Entries sum to 50 because 2.3, 35, 44, 51 and the parts of 1, 39, 40, 52 are split across classes.

## Follow-ups this draft depends on (not in CORE-2905's scope)

- **F1** Launcher gate: `xt claude|pi` and `specialist_dispatch` run the memory and load gate and the host cap themselves, and refuse with the
  reading. Then I4 leaves the prompts entirely.
- **F2** Refread gate (`hooks/action_gate.py`): require only the session's own role file (v2 manager.md is about 2k tokens), not three files.
- **F3** Event wakes: a `blocker` or `decision-needed` journal entry wakes its addressee (manager or lead) at once; the hourly read stays as the
  sweep. Related: CORE-2713.
- **F4** Specialist JSON for `manager`, `lead`, `worker`: replace `prompt.system` with `role-prompts.md` and cut `mandatory_rules.inline_rules` to
  the invariants.
- **F5** Model routing: `planner` and the worker on HIGH/CRITICAL contracts default to Sonnet; flash stays for LOW/MEDIUM and routine helpers.
  The launcher reads the model from scrutiny (tooling.md T1).
- **F6-F11** The tooling items in `tooling.md`: T2 review header and marker, T3 review by risk class, T4 Jira projection and writer gate, T5
  session reaper, T6 pr-reviewer PM references, T7 liveness hook false positive.
