# Production

Mechanics for production GOs, windows, promotions and deploy merges; the manager reads this file before a production action (SKILL I1).
This file is a move of the v1 parts listed below without content change; the only edits are listed at the end.
Sources (v1): `references/manager.md` §3, §4, §5, §7, §9, §10, §13, §14, §15; `SKILL.md` rules 19, 20, 21, 41, 43, 45.

## 1. Production rules

### 1.1 DRY is per target (v1 rule 19)

`make promote` ignores `DRY=1` and opens the real PR; only `make promote-merge` honours it. Read the target first.

### 1.2 Every time comes from `date -u`, and every cron or GO prompt names the band (v1 rule 20)

(operator, 2026-11-07): a GO/DRY comment citing load1, PSI or free memory writes the UTC time beside it, read in the same command. Name the
restart band by its DST label as the repo's DEPLOY.md defines it (CDT or CST), never a bare UTC hour.

### 1.3 Prefer a hotfix to a promotion when stable must take one change (v1 rule 21)

Branch from stable, cherry-pick, PR into stable, deploy, back-merge the same day from a branch cut at stable
(`git push origin origin/stable:refs/heads/backmerge/<ref>`), never `stable` as head (`delete_branch_on_merge: true` deleted `stable` on
2026-10-30).

### 1.4 Reconstruct the window lineage before every deploy or window GO (v1 rule 41)

(operator, 2026-11-04: "no work that might be newer, already merged, or planned"). The manager and the owning lead, at the 60-minute check and
again just before the make target:

- Run `scripts/window-lineage.py --repo <repo> --service <service-registry key> --vehicle <SHA> --term <service word>` (read-only).
- Answer from its output: (a) the vehicle is on stable and carries the newest commit for those paths that should ship; (b) each newer master
  commit on the paths is named "rides the next promotion", or the window waits for it; (c) each open PR on the paths is `stack` (ships in this
  window under SKILL D6, v1 rule 27), `after` (a later window, named) or `conflict` (stop and rule); (d) planned Substrate issues and Jira
  windows on the same service do not supersede or reorder this window.
- Put the four answers in the GO entry. A GO without them is not a GO. gh or sb failure prints UNKNOWN, never zero. The script once printed a
  false 0 open PRs (MMD-3928): pass a literal `--paths`, or answer (c) with `gh`.

### 1.5 Prerequisite check is the GO owner's duty (v1 rule 43)

(operator, 2026-11-05: "not mechanically merging whatever a 3 weeks old session decided"). Before a window is scheduled, at its T-60 and before
every GO or merge, the manager (or the lead, for a self-GO inside its workstream) proves each precondition is DONE now, with one live read per
precondition (running image or env, table, flag, PR state, CI, gate result), never from the ticket, an old ruling or a peer report.

- Write the list in the GO entry: precondition, live evidence, UTC time. One unmet or UNKNOWN precondition = no slot, or NO-GO and re-slot with
  the missing item named and owned. Old decisions are inputs, not authority: re-check their premise against today's code and production.
- Upstream infrastructure (CI runners, images, tokens) is a precondition too: a stalled build is diagnosed and fixed at once, not waited on.

### 1.6 Window look-ahead: the prerequisite check (1.5) extended (v1 rule 45)

(operator, 2026-11-06). At each day boundary and at 12:00Z the manager runs the prerequisite check (1.5) for every window in the next 48 h (the
board helper lists them). Each missing or UNKNOWN precondition becomes, the same hour: (a) a Substrate issue with owner and due date before
T-60; (b) a lead assignment or a deeper check; (c) a re-check at T-180. A window whose precondition cannot land is re-slotted the day before.
Finding a gap is not done; landing it or moving the window is.

## 2. Cron prompts (session-only) (v1 manager §3)

- Crons survive compaction and die with a restart: recreate them from the latest handoff. `CronCreate` takes HOST LOCAL time: convert every
  time with the host's offset for that date (`date +%z`; it changes at DST).
- One cron per window; its prompt names window, Jira key, preconditions, abort rule, evidence and the band (1.2, v1 rule 20). A window cron may
  fire late: check `date -u`. A daily-report cron may fire up to 30 min late; unseen after 30 min, write it by hand.

## 3. Production windows (v1 manager §4)

- Production only through `make` targets, DRY first, from the primary checkout; read `DEPLOY.md` before every action.
- Primary checkout: HEAD detached on `origin/stable`, no modified tracked files (the repo's checkout guard); keep LOCAL `master` synced
  (`git fetch origin master:master`); re-detach after every promotion.
- Evidence per window as scratch in `$PM_STATE_DIR/<issue>/`, comparing state sets; the result goes into the GO/DRY comment and a `result`
  entry. A `make deploy` "success" is not proof of a recreate: check `StartedAt` and the `config_files` label.
- Before a risky window save the `.env` backup and pre-state counts; compare after a rollback. Run a service binary on a host from a clean cwd
  with `env -i ...`: a dotenv loader that walks up loads the production `.env`.
- No heavy or production change in the restart band (1.2, v1 rule 20); a service with a halt slot changes only inside it (the repo's
  DEPLOY.md).
- Operator-only rollbacks (sudo, backup-service manual rollback): prepare reviewed scripts with exact copy-paste lines; never run them yourself.
- Enforce operational rules mechanically (guard, config, check), not by runbook alone, because unread rules get bypassed.

## 4. Jira windows (v1 manager §5)

- Post the GO/DRY result as a comment on each window Task; the board audit flags a window Task with no comment. Several changes in one slot
  are SKILL D6 (v1 rule 27): each is a row with its own check and rollback.
- Window start/end (config `custom_fields.window_start`/`window_end`) are written in `$PM_TIMEZONE` local time with its offset (for example
  +0200 summer, +0100 winter) and reported in UTC.
  Start date and due date must agree with them: an audit found due dates older than start dates after a re-slot, so moving a window fixes both.

## 5. Monitoring that the manager arms (v1 manager §7)

- systemd user timers (host watch for load, swap and disk; bar-writer sampler; pre/post-measure per deployment) write `ALERT-*.md` into the
  helper folder on a threshold.
- A watch knows the service calendar: mute age alerts in the restart band, read each series from its own table, check session hours before
  calling a symbol stale.
- Before calling a process a duplicate daemon read `/proc/<pid>/cgroup`: processes in different containers look alike in `ps`.
- Review gate scripts for false positives: a count that includes unconfigured files (a symbol a feed writes but nobody serves) is a script bug.

## 6. Merge lists (v1 manager §15)

Judge each PR by draft status, review head against current head, alembic single head, and the FIRST window that carries it to production
(stable moves only by promotion). Merge each merge-ready record you own (SKILL D6, v1 rule 49) when you read it in the lead's journal, or on the
lead's message when a window is due within 2 h, once its `xtrm-reviewer[bot]` review at the head carries "Ledger check: exit 0" (SKILL I2 and
D5, v1 rule 44: Claude reviewer for substantive code, DeepSeek reviewer for the rest).

## 7. Views

### 7.1 Status board (v1 manager §9)

One page (skill `status-board-keeper`; v1 rules 14, 15). Its data changes only through its store, written by the `status_board_sync` timer
and by the keeper each hourly cycle. Never a republish and never a daily page; the page text follows the keeper skill.

## 8. Housekeeping (not production; kept here so manager.md stays short)

### 8.1 Cleanup (v1 manager §10)

- Never delete scratch without approval: a helper lists candidates in batches (safe / check / keep) and the operator approves each. Run a
  deletion script from a file (a shell command line containing the paths self-matches `/proc/*/cmdline`).
- Limit `find` sweeps to the approved paths: an age filter alone deleted 30 unlisted files from `/tmp` on 2026-10-22.
- Reaping panes: `references/launching.md`, "Reaping"; skip your own pane's window. No `xt update --apply` or `xt clean` while the core prune
  path is unsafe (it deleted ten skill directories on 2026-10-21 without a log).

### 8.2 Wind-down protocol (proven 2026-10-23) (v1 manager §13)

1. Brief each lead in one message (each lead briefs its workers the same way): stop new work, push WIP to its own branch, write one handoff
   entry (mark operator questions "truly needed" or not), release the claim, reply.
2. After the reply reap the pane by id (`references/launching.md`, "Reaping"), skipping your own.
3. Verify every worktree: head pushed to `origin`, no tracked changes except `.xtrm/session-meta.json`; for each branch `b`,
   `git rev-list --count origin/b..b` and `git rev-list --count b..origin/b` are both 0.
4. Push a diverged branch to a NEW name; never force-push.
5. A pane at a bare `zsh` prompt means the worker exited; write its handoff from git state (branch, head, pushed, changed files).
6. Report any failing worktree; do not clean it without the operator.

### 8.3 Shell and tool traps (v1 manager §14)

- Sunset rule (MMD-3751 seq 189): no capacity on a part with a dated retirement unless it is served-and-wrong-and-persists, a removal, the
  replacement imports its code (grep-proved) or a free rider; carry its requirement into the replacement's VALIDATION before closing.
- Hold stable merges while a window's GO checks "primary HEAD == origin/stable": a moving stable breaks that GO.

- zsh: `$R:path` applies the `:r` modifier; write `git show "${R}:path"`.
- zsh `set -- $H` does not split: run merge scripts under `bash -c` with `read -r head base <<<"$H"` (11-04).
- The refread gate blocks merges and dispatch until manager.md, launching.md and lead.md are Read in full in this
  session; a Read before a compaction does not count after it (11-04).
- `gh pr edit --base` fails (Projects classic deprecation): `gh api -X PATCH repos/<o>/<r>/pulls/N -f base=<branch>` (11-04).
- Never probe an env var by a remembered name: grep the constant in the code and pair the probe with a positive control (11-04).
- A named peer can be "not reachable": resolve it again (`scripts/route_target.py <role>` or `--team`); still absent means the session is
  gone: relaunch it or tell the operator (11-04; addresses are never stored, 2026-11-13).
- `sb plan apply` parentKey takes the flat issue id (`$PM_SB_PREFIX-n`), not the locator.
- A Claude session does not load an MCP server approved after its start, even after `/mcp`: restart or rotate the pane.
- PR-lane lessons (MMD-3012 seq 420-425): pin runbook commands to the merge commit (`M^1..M`); never cite `~/.cache` scripts in repo docs; a
  cron acting on a PR re-reads head and base from `gh`; tests assert exact sets against an independent literal.
- A faster or better way toward the project goal changes the schedule (SKILL D6, v1 rule 40): never hand over a stale board; apply every
  ruling to the Jira windows and Substrate issues before the handoff entry.

### 8.4 Jira hygiene and background rules (v1 manager §12)

Operator, 2026-10-23. Every cycle: each item touched today has start date, due date and, for windows, the two window fields; one GO/DRY
comment per window. The `xt pi` board helper runs the board's saved filters "Open without dates", "Overdue, not done" and "Next 48 hours" (ids
in config `filters`), checks status drift against Substrate, watches new Jira comments and reports every cycle (skill `board-audit`,
"Continuous helper cycle").

Background (as used 2026-10-23): Monitor for streams, re-armed at each 30-minute expiry; `Bash` `run_in_background` with an `until` loop for
one-shot waits, never `pgrep -f`; session crons in LOCAL time, recreated after a restart; the status board (§7.1) updated through its store,
never republished; a host-load Monitor reporting high/ok transitions only.

## Edits made during the move

Cross-references fixed:

1. §3 and §4: "SKILL.md rule 20" now reads "1.2, v1 rule 20" (rule 20 is in this file).
2. §5: "rule 27" now reads "SKILL D6 (v1 rule 27)". Rule 41 (c): "under rule 27" now reads "under SKILL D6, v1 rule 27".
3. §9: "SKILL.md rules 14, 15" now reads "v1 rules 14, 15". The text of rules 14 and 15 is not moved here (not in the move list).
4. §14: "SKILL.md rule 40" now reads "SKILL D6, v1 rule 40" (D6 holds "a faster way to the goal changes the schedule").
5. §15: "SKILL.md rule 49" now reads "SKILL D6, v1 rule 49"; "rule 44" now reads "SKILL I2 and D5, v1 rule 44".
6. Rule 45: "rule 43 extended" and "the rule-43 check" now read "the prerequisite check (1.5)".
7. The bold rule titles became headings; each rule's date and operator quote moved to the start of its paragraph, unchanged.

Text dropped as a duplicate of SKILL I1: none. I1 summarises rules 20, 41 and 43 and the first bullet of §4, but each moved text carries detail
that I1 does not, so no part is a pure duplicate.

Not production, or not moved:

- The two-line bullet "The contract is the main lever on builder quality ..." sits at the end of v1 rule 40 (v1 SKILL.md lines 212-229), not
  under rule 21. It is about builder contracts, not production; it moves to `references/lead.md` "Checks by risk" instead.
- §12 is added as 8.4 (the review found it unmapped). §10, §13 and most of §14 (zsh, `gh`, `sb plan apply`, MCP and peer-routing traps) are housekeeping and general tool traps, not production.
  They are here because the v2 `references/manager.md` "Moved out" table places them under "Housekeeping".
- Pointers: `rule-map.md` and `references/manager.md` now agree. Rules 19, 20 (detail), 21, 41, 43, 45 are in section 1 of this file; rule 14
  is in 7.1 of this file (the status-board mechanics, §9); rule 15 stays in `references/manager.md` "The operator" and SKILL D8.
