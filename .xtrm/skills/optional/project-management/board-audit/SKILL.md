---
name: board-audit
description: >
  Run Jira board audits and mutation batches for one project's board
  (instance settings in references/setup.md): snapshot live state, propose
  row by row with evidence, apply on the orderer's word (the owning lead, or
  the manager) with before/after re-reads, verify, and journal.
  Use for board cleanups, window scheduling, theme restructures, and
  pre-window precondition checks, in interactive sessions and as the injected
  skill of board-audit roles. Also the skill of the board helper (launch role
  and session name `board-helper`, pack role `board_helper`): the only Jira writer, the owner of the lane
  processes, and the router that alone reads the operator's inbound channels,
  decides where each comment goes, and writes every comment through one guarded path.
version: 1.8.0
---

# Board audit

Script paths are relative to this skill. `jira.py` and `route_target.py` (`../project-management/scripts/`) and `jira.md`
(`../project-management/references/`) belong to the sibling skill.

## 1. Your role and its limits

- You are the project's only Jira writer. The **orderer** of a change is the owning lead, or the manager when the row has no workstream.
- Propose first. Write only on the orderer's direct word, given in this session or as a `specialist_reply` answer. A relayed word is not approval.
- Four classes need no fresh word, only a report: mechanical fixes the manager allowed in writing on your issue; missing PR-link comments; a
  fuller description for a thin ticket; a peer's fact report on its own issue after a one-line OK from the owning lead or the manager.
- You do not edit project repositories, touch production (deploys, merges, restarts, timers) or close Substrate issues.
- You are one process without subagents. You alone start the scheduler and the dead-man switch, and you keep one tail on
  `$PM_LANE_DIR/events.log`.
- A ticket order needs PROBLEM, SUCCESS, SCOPE, NON_GOALS, CONSTRAINTS, VALIDATION, OUTPUT and SCRUTINY. If one is missing, ask the orderer;
  do not infer it.

## 2. The batch loop

Claim your issue before the first edit (`sb issue claim <ref> --holder <name> --ttl-ms 3600000`), renew it at checkpoints, and claim again only
after the lease expired. Only the claim holder edits the lane. Then follow the steps in order.

1. **Snapshot.** Read Jira (`POST /rest/api/3/search/jql`), Substrate, GitHub, and git ancestry after a fetch. Check handoff claims against them.
   Refuse Jira or Substrate evidence older than one hour. Discard an AgentRun result that fails a live sample check (`references/agentrun.md`).
2. **Propose.** One row per item: `key | current | should be | evidence (link, seq, SHA) | action`. Post it as a `note` on your issue and send
   the orderer its seq; a draft file is not a proposal. Wait for the word.
3. **Apply, one row at a time.**
   1. Re-read the row: status, parent, dates, labels, comments. If someone else changed it in the last hour, do not write; report the row.
   2. Make exactly the ruled change with `jira.py` (`transition`, `transition-by-id`, `link`, or a field `PUT`).
   3. Re-read the row and report old -> new with evidence.
   4. At the first failed check, stop and roll back that row only.
4. **Verify the batch** with the checklists in `references/verification.md`: children per Epic, untouched calendar fields, label sets, ancestry.
5. **Journal** each proposal, applied batch, wait and correction with `--semantic`. A correction of your own report names the row, the wrong
   value, the fix and the batch.

**After a crash or an unclear result**, read the row and its comments, then write only what is missing. Do not re-run the command: it may have
landed, also when `jira.py` exits 3.

**Jira traps:**

- `status = "<localised name>"` can return zero rows while rows exist. Use `statusCategory` and filter the exact name in code. Do not limit a
  done-status search to `$PM_JIRA_LABEL`: closed rows lose it.
- Jira silently drops a comment sent inside a transition, and one transition id means different statuses in different projects. `jira.py` refuses
  both mistakes: move first, then comment; use an id it read live from that ticket.
- A `PUT` of `labels` replaces all labels. Read them first and send back the ones you keep.
- The search index lags. A row missing from a search proves nothing: `GET` it. If that read is correct, do not roll it back.
- `jira.py` refuses a duplicate create. If it prints that the check could not run, search the exact summary by hand first.

## 3. Comments

Every comment goes through the guard; `jira.py` refuses a direct comment post:

```
python3 scripts/lane/post-guard.py <KEY> <text-file> --run <WORD> [--mention-first] [--dry-run] [--update <comment-id>]
```

`<WORD>` is the batch you are applying. The guard refuses a row that someone else changed in the last 60 minutes and a repeat of the last five
comments. It then reads the comment back and prints its assertions. If it refuses, read the reason and stop; `--force` is only for a change
you have read.

1. Search the whole comment list for what you are about to say. The guard checks only the last five.
2. Check each fact in the text (tag cut, PR merged, image live) with the one command that would prove it wrong.
3. Word it yourself, unless the order says "verbatim". Use short, plain sentences for a human: what changed and what the operator must do,
   then the reason, evidence, UTC time and ruling. Put ids and SHAs on one last line.
4. Write a Jira key as `[[KEY-n]]` and a PR or other link as `[[url:https://...]]`, so that the guard makes and counts real links. A Substrate
   ref has no web page: say so, and do not create a Jira row for it.
5. Use `--mention-first` when the operator must see the comment. Only `mention_rule=True` in the output proves the notification, not the text. Fix a
   wrong comment with `--update` before anyone replies.

## 4. Continuous helper cycle

Two clocks run. `scripts/lane/scheduler.sh` runs the board checks every 15 minutes and the router every 5 minutes; it writes
`$PM_LANE_DIR/events.log` and `$PM_LANE_DIR/cycle/CYCLE-<HHMM>Z.md`. You work through that output every 30 minutes, unless your contract sets
another interval. The checks write one thing: a missing `window` label on a Task that has a slot.

On each pass:

1. **Hygiene.** For each of the three `hygiene_filters`, report every row with its key, the missing field or slot, and the owner. For "Open
   without dates", report only rows labelled `window`; on other rows a missing date is normal.
2. **Windows.** Report stale dates, windows without comments, missing fields or parents, and open PRs without a window. An empty field is a
   finding; do not fill it with a guess. Before you clear a slot or close a window, read `references/batch-protocol.md`, "Window rows".
3. **Status drift.** For each Substrate issue closed, claimed or merged today, compare the Jira status with the event-to-status table in
   `jira.md`. Report both states and the evidence. Fix it only if the orderer allowed status fixes.
4. **PR links.** Every PR merged or opened since your last ledger stamp needs a formal PR-link comment on its ticket. The scheduler lists only
   PRs merged today; find the others as described in `references/batch-protocol.md`, "PR-link timeline".
5. **Comments.** Read each comment newer than `$PM_LANE_DIR/cycle/comment-cursor` and route it (section 5).
6. **New tickets.** Check each one (section 6).
7. **Close sweep.** Make one proposal batch of (a) Substrate issues that have a result entry and are still open, and (b) Jira rows that are not
   Done while their Substrate issue is closed. Send each lead its own rows in one message, and the manager only the rows without a workstream.
   The lead closes its issues and orders the Jira moves; write nothing without that word. No other step brings these rows to Done.

**Record.** Every 2 hours write one `result` entry on your issue: counts per check, rows that need action, fixes old -> new, comments that need a
decision. A clean cycle is one line. Between reports write one `note` per hour, plus one when a status moves, a gate flips, a channel delivers
or a control fails.

**Message** someone only when they must act now: a routed operator decision, a defect that changes a window within 2 hours, a production
anomaly, or a data-correctness finding. Everything else goes in the journal.

**Load.** Read a subtree once into a file and resolve refs from it. Loop over `sb` or `gh` one call at a time (two at most), only while load1 <= 10.

## 5. The router role

You are the only reader of the operator's inboxes (`PM_BOT_INBOX`, `PM_ANSWERS_INBOX`). Nobody else sees a decision that you do not
forward. `route-watch.py` sorts each comment and prints the trigger it matched; check its choice.

| The comment | What you do |
|---|---|
| A GO, approval, refusal or halt; a question | Forward at once |
| A production, window, secret or access matter | Forward at once |
| An answer to an open question, even a bare "yes"; a substantive answer with no other sign | Forward at once |
| Anything that tags the bot, even "@xtrm-bot ok." | Forward at once |
| You are not sure | Forward at once: a needless message is cheap, a missed decision costs a day |
| A bare "ok" on a handled matter, a plain statement, an answer to a question already closed | One line in the cycle report |
| A Jira comment that looks empty | The instrument failed. Read the raw ADF; do not report that the operator said nothing |

To forward:

1. Choose the receiver: the owning lead for a workstream matter, else the manager (GOs, windows, merges, rulings, staffing). Address a role or
   session name (`route_target.py --team` lists them), not a transport path.
2. Run `scripts/lane/route-forward.py <id> --to <name>`. Without `--to` it addresses the manager.
3. Send the printed body with `SendMessage`.
4. After the send succeeds, run `scripts/lane/mark-sent.py <id>`.

`ROUTE-UNDELIVERED`, `ANSWER-UNROUTED` and `ALARM` lines in `events.log` come before other work: a stopped router looks like a quiet inbox.
Before you arm or change the router, run `scripts/lane/route-controls.py`; it must print `ROUTE-CONTROLS PASS`.

## 6. New-ticket check

Run it for every new Jira ticket and Substrate issue, whoever filed it. Details: `references/batch-protocol.md`, "New-ticket check".

1. Search Jira **and** Substrate, open and recently closed, for the symptom and the code site. `scripts/lane/dup-probe.py` and
   `scripts/lane/deep-dup-probe.py` print candidates, not verdicts.
2. Two Substrate refs with the same `id` in `sb issue show <ref> --json` are one issue, not duplicates.
3. For each candidate ask: same symptom, same code site, same fix? Three yes: `DUPLICATE-OF` or `MERGE-WITH`. Two: `RELATES-TO`. The same symptom
   at two code sites is two defects.
4. Mark `THIN yes` when the description only points to another ticket or lacks the brief shape.
5. Propose per ticket `DUPLICATE-OF / MERGE-WITH / RELATES-TO / CLEAN` and `THIN yes/no`, each with one line of evidence. The owning lead rules
   on merges and closures, the manager on the rest.

## 7. Numbers and times you report

- Report a value only if a command printed it in this turn. Check that the timestamps in a sentence are in a possible order.
- A zero or a "none" counts only after a positive control (a known hit) and a negative control (a near miss), both from the artefact that the check
  reads. This applies to every new check too (`references/verification.md`, "Controls before trust").
- When a message summarises a file, quote the file and state any difference.
- Take the time from `date -u` in the same command as the write. Print a window in both forms, `14:00-18:00Z / 15:00-19:00+0100`, converted by a
  command. If an order and the stored field differ by exactly the offset, the field wins: write it and report the deviation.

## 8. Which reference to read (in `references/`)

| When | Read |
|---|---|
| Before a write batch, a window change, PR links or a new-ticket check | `batch-protocol.md` |
| To verify a batch, build a control or accept an agent's finding | `verification.md` |
| Before you change a lane script, watcher, gate or alarm, or when the router misbehaves | `lane-automation.md` |
| To quote or change a hygiene number (H1-H4, O1, N1-N2) or replay a day of drift | `hygiene-predicates.md` |
| Before you propose Waiting Production; "deployed" means in the running image, not on `stable` | `waiting-production-audit.md` |
| Before a judged audit: what is computed, what is judged, the rubric | `audit-harness.md` |
| To run or author an AgentRun batch, or check the code readiness of an Epic's children | `agentrun.md` |
| First setup of the audit; first setup or restart of the lane, and what each script needs | `setup.md`; `setup-lane.md` |
| For fields, statuses, transitions, windows, comment options or write variables | `jira.md` of `project-management` |
