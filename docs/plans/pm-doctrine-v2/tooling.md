# Tooling changes that v2 relies on

The doctrine says what to decide. The lines below are mechanical, so they move into code: a tool does them the same way every time and costs
no prompt tokens. Each item names the current state (verified 2026-12-12), the change, and the check that proves it. None is in CORE-2905's
scope; each is its own Substrate issue, filed 2026-12-12 and discovered from CORE-2905.

## T1 Worker model from scrutiny (answers Q3) (SPECIALISTS-4542)

- **Now.** The worker spec pins one model (`opencode-go/deepseek-v4.1-flash`). A lead that wants Sonnet must remember `model_override`.
- **Change.** `specialist_dispatch` and `xt pi|claude --issue <ref>` read the Issue's SCRUTINY and pick the model from one table in the
  specialists config (`model_by_scrutiny`: LOW and MEDIUM to the flash model, HIGH and CRITICAL to Sonnet). `model_override` still wins and the
  dispatch journals it as a `decision`. The doctrine keeps one sentence (SKILL D2).
- **Why tooling.** A written rule is read at dispatch time by a busy lead and skipped under load; the table is read every time.
- **Check.** Dispatch one HIGH and one LOW issue; the activation records show the two models.

## T2 Review header and PR marker made by the tool (CORE-2907)

- **Now.** Two text formats block a review.
  - The PR body marker `<!-- xtrm issue=… holder=… run=… -->`: `review-post` and the merge guard refuse a PR without it. Since CORE-2890
    (#1037) the `gh` shim derives it at `gh pr create`, but it skips a `--body-file` body, a process without `SUBSTRATE_HOLDER` or a runtime
    session id, and a title and branch that name zero or two refs. Each skip still ends in a refused review after the reviewer has read the diff.
  - Review line 1, `Review by pr-reviewer (<model>) at head <sha12>`: the reviewer types it, and the prompt carries a six-clause shell lint
    to check it before posting.
- **Change.**
  - The shim also derives the marker for `--body-file`.
  - When a PR still has no marker, `review-post` and the merge guard resolve the Issue from the Substrate PR link that `gh-pr-link` already
    writes (T1 provenance) and the holder from the claim, instead of refusing.
  - `xt identity review-post` writes line 1 itself (model from `XTRM_REVIEW_MODEL`, head from the PR) and runs the lint itself. The prompt
    keeps only "write the verdict body".
- **Check.** A PR created with `--body-file` and no marker receives a review and merges; the pr-reviewer prompt no longer contains the lint.

## T3 Review by risk class, with fan-out on risky PRs (CORE-2908)

- **Now.** Every PR head gets the same pipeline: a pr-reviewer prompt of about 5k tokens plus eight rule sets in the spec (runtime may inject more), a mandatory OCR
  ledger, CI log reproduction, codegraph impact, then one formal review. The scrutiny floor table sits in the prompt as prose. One bug-hunter
  probe on a suspect path is allowed at any tier and at least one is required at CRITICAL; it "counts toward the owning lead's cap". Each new head is a new full or delta review.
- **What the source says** (claude.dev, "Our PRs doubled every 45 days"): approval is decided by deterministic policy and a simple risk
  classifier, not by the reviewer; low-risk changes land on green signals; high-risk ones get more review; follow-up pushes that stay within the
  review's comments land without a new round; outcome data (reverts, fix-forwards, incidents) tunes the classifier.
- **Change.**
  1. *Risk class in code.* `xt review classify <pr>` returns `low | standard | high` from the floor table (moved out of the prompt), the
     diff size, the paths and the Issue's SCRUTINY. Production, credentials, hooks, permissions, migrations and specialist config are always
     `high`.
  2. *Evidence bundle in code.* `xt review prepare <pr>` runs what is mechanical before any model starts: CI rollup and failing logs, the
     OCR preflight and ledger skeleton, `codegraph impact` on changed symbols (with index freshness), a TODO/FIXME scan. The reviewer reads one
     bundle instead of running eight steps.
  3. *Depth by class.*
     - `low` (docs, tests-only, one-line config): a flash reviewer checks the bundle and approves on green CI.
     - `standard`: one Sonnet pr-reviewer, as today, minus the mechanical steps.
     - `high`: an Opus pr-reviewer that decides its own fan-out: bug-hunting probes on the riskiest paths, the security auditor on sensitive
       surfaces, dead code and unused exports from `codegraph`, a test-theatre check. It runs the probes in parallel through
       `specialist_dispatch`, checks every probe finding against the tree, and posts one review. The probes count against the host budget
       (I4) only.
  4. *Fix rounds.* After a PARTIAL, a fix head whose delta touches only the files named in the findings, adds no files and stays under a size
     bound gets a delta check by the same reviewer against the finding list only. Anything larger is a new round.
  5. *Prompt.* Keep the three gates that find real defects (test theatre, failure-mode inversion, root-cause placement). Drop the persona
     line, the lint (T2) and the pack rule numbers (T6).
  6. *Measure.* Per PR: class, rounds, time to merge, and a revert or fix-forward within 7 days. The manager reviews the numbers monthly and
     tunes the classifier on them.
  7. *Merge on green (CORE-2916).* `xt review merge-ready [pr...]` merges a default-branch PR of class `low` or `standard` through the same merge
     guard as a manual merge, with `--match-head-commit`, once `xtrm-reviewer[bot]` has an APPROVED review at the exact head, the PR names a
     verified Issue, no reviewer has an active CHANGES_REQUESTED, every check is green and the host memory gate holds (I4: PSI full avg10 <= 10,
     MemAvailable >= 4 GB, read per PR, fail closed). Green means no check failed, is pending or was skipped, every required check succeeded and
     the required set could be read. It never merges: a `high` PR; a PR labelled `deploy`, `promotion`, `cross-workstream` or `no-auto-merge`; a
     PR that does not target the default branch; a PARTIAL review accepted by a coordinator decision; or any run with `XTRM_MERGE_GUARD` off (the
     guard allows every merge unchecked when off, so the sweep refuses instead). It has no override path. Each merge is journaled on the Issue as
     a `github-merge` result. `--dry-run` reports what would merge. Run it from a scheduler or after each review. The classifier is
     `cli/src/core/review-classify.ts`: documentation is an allowlist of extensions (anything else is executable), a rename is classified by its
     old and new path, the merge-permission modules (the sweep, the classifier, review posting, Issue linking) are `high`, and every doubt
     resolves toward `high`. Known limit: SCRUTINY is read from the Issue the PR marker names, and the guard checks only that the Issue exists, so
     an author can point a high-risk change at a low-scrutiny Issue; the bot approval and the path rules are the mitigation.
- **Claude Approvals: excluded** (operator 2026-12-12: plan-gated beta, and the fleet is not Claude-only). The evidence bundle with dead code
  introduced by the diff is CORE-2915, `xt review prepare`, built as a CLI command with its tools in `machine-bootstrap`.
- **Check.** On ten closed PRs replayed through `classify`, every PR that touched a `high` path comes out `high`; the median review prompt
  shrinks; the before/after measures (README, "How to adopt it") hold.

## T4 Jira: one judging writer, one mechanical projection (CORE-2909)

- **Is one writer right?** For operator-visible text (comments, `@operator` questions, routing the operator's comments), yes: one writer keeps
  the view consistent, and `jira.py` OW-01 exists because two writers raced. For state that follows Substrate, no: a lead messaging the board
  helper to move a ticket is a wake (D4) for a move that a rule can compute.
- **Now.** `jira.py` guards every write (TX-02, LK-01/02, OW-01, SC-03, DP-02, TX-07) but refuses only attachments from other writers (AT-01).
  "Only the board helper writes" is prose for everything else.
- **Change.**
  - *Projection.* A `jira-sync` step in the lane scheduler (`board-audit/scripts/lane/scheduler.sh`) derives transitions, links and fields
    from Substrate state (issue closed, PR merged, deploy SHA read) and applies them through `jira.py`, so the guards still run. It is
    idempotent and journals each write. No model and no message.
  - *Writer gate.* `jira.py` refuses POST/PUT unless the role is `board-helper` or `jira-sync`, or `POST_GUARD_ACTIVE=1`. The invariant I3 then
    has a tool behind it.
  - *The board helper keeps* comments, routing, new-ticket duplicate checks and hygiene proposals: the work that needs judgement.
- **Check.** Close a Substrate issue with a merged PR; the Jira row moves within one scheduler cycle with no agent message.

## T5 Closing xt sessions (CORE-2910)

- **Now.** `xt worktree reap` and its timer reclaim worktrees, but refuse a worktree a live process uses, so a finished `xt` pane stays alive
  until someone runs `tmux kill-pane`. Specialist activations end on their own and show in `sp ps`.
- **Change.** `xt reap --sessions` (dry run by default; a systemd timer like `xt worktree install-timer`) reads `xt topology --json` and closes
  an agent-launched `xt` pane when its issue is TERMINAL, a `result` entry exists, the pane has been idle for 15 minutes, and the operator does
  not own it. It kills by pane id, then releases the worktree. A worker's last step after `sb issue close` is `xt end`.
- **Doctrine.** SKILL D10 says when to use which runtime; the reaper makes forgetting harmless.
- **Check.** A worker that closes its issue and goes idle is gone within one timer period; an operator pane is never touched.

## T6 What specialists know about project management (SPECIALISTS-4543)

- **Answer.** No specialist in `specialists/config/specialists` should load the project-management skill. A specialist knows its Issue
  contract, its coordinator (`ask_coordinator`, `escalate_to_coordinator`) and the host budget, which the launcher enforces (F1).
- **Now.** One leak: `pr-reviewer` cites "pack rule 44", "pack rule 52", "the coordinator's rule-2 preflight" and "the owning lead's cap". v2
  removes those numbers, so the prompt would point at rules that no longer exist.
- **Change.** Replace the four references with plain text: "the coordinator keeps the same reviewer for the PR family", "no upstream agent chain
  is a precondition", "probes count against the host budget".

## T7 Liveness hook false positive (CORE-2911)

- **Seen 2026-12-12 in this session.** The CORE-2814 worktree liveness guard refused a read-only `python3 -` heredoc that read JSON files
  ("git-worktree-remove has no statically known target") and printed about 150 lines of process listing. Cost: one round trip and about 5k
  tokens. A second command (an `sb issue relate` loop plus a python heredoc) hit the same refusal the same day. The cause in the
  matcher is not yet known.
- **Change.** Reproduce it, fix the matcher to fire only on a real `git worktree remove` or recursive delete, and cap the listing at ten lines.
