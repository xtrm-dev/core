# Lane automation: the state files, watchers and write paths behind a helper

The batch rules cover Jira and Substrate. This file covers the helper's own machinery, because the
failures that cost the most were in the tooling, not on the board. Each section names
a failure that actually happened, the rule that prevents it, and the check that proves the rule is
in force.

## State files are interfaces: read the consumer before reshaping one

Failure: the own-comment ledger was rewritten as `{"ids": ["15110"]}` with string ids while three
scripts read a plain JSON list of integers. `set(dict)` yields `{'ids'}`; `int('15110') in {'15110'}`
is False; the loader raised nothing and returned an empty set, so the watch reported the lane's own
comments as foreign.

- Before changing the shape of any file under `$PM_LANE_DIR/`, grep for its readers and read the
  loader, not just the writer.
- Normalise at the boundary (`{int(x) for x in raw}`) so either shape works.
- A file that cannot be parsed must print a warning and never return an empty collection: an empty
  result is indistinguishable from "nothing to report", which is the failure mode this whole file
  exists to prevent.

Check: copy the file, corrupt the shape deliberately, and confirm the consumer complains instead of
reporting success.

## Prove the filter before trusting its result

Three failures, all silent:

1. A path filter named `analytics/shared/hmm` and `scripts/data/feeds/session.py`. Neither exists
   (the real files are `analytics/volatility/hmm.py` and `*/session*.py`), so two of six paths
   matched nothing and the merged table looked complete while missing its middle.
2. `git log --merges` returned 11 rows where the merged-PR set held 24: most PRs here are
   squash-merged, so a merge commit never carries their change.
3. `JQL project = INFRA` returned 0 issues: `INFRA-xxxx` are Substrate refs, and a JQL that names a
   nonexistent project returns an empty set rather than an error.

- Every filter needs a known-positive control: run it against one item you can see by eye. An empty
  control means the filter is wrong, not that the world is empty.
- For "what did this change touch", read the PR file list, not the commit graph. For a project or
  label key, confirm it exists before reporting a zero from it.

## One watcher, and it must advance its own baseline

Failure: two cycle watchers ran at once, so the cadence doubled; and the merge baseline file was
never advanced, so the first new merge re-fired on every poll. That is worse than noise: while it
kept re-reporting the same merge, a different merge arriving in the same window would have been
invisible.

- Exactly one watcher per lane. Stop the old one before arming the new one, and say which id is live.
- After reporting an event, write the baseline forward in the same call, so the next poll starts from
  what was already reported.
- Hold the baseline as a **line set** and print only lines that are new or changed. A whole-output compare
  makes every row ageing out of a `updated >= -45m` window look like an event.
- The first poll after arming writes the baseline and prints **nothing**. A startup that dumps every
  current row reads as a burst of news and teaches the reader to discount the channel.
- Never edit a running watcher's script. Bash re-reads it from a byte offset, so a one-line change can
  execute whatever now sits at that offset. Stop the watcher, replace the script, arm again, and write the
  new id into the live-watch state in the same turn.

Check: after a re-arm, run the detector once by hand and confirm it returns empty.

Liveness is a line the loop prints, never the absence of noise, and never a CPU reading. A supervisor
waiting on a network child shows `00:00:00` CPU and `S` state, which is the normal shape of a healthy
worker mid-cycle. Read the process tree — supervisor, child, child's child — or the `ROUND` line.
And treat one sample as a sample: a child seen now can be gone in two minutes.

## Post through one path, and let it identify itself

Failure: the own-comment ledger was appended in a later command than the POST, and a poll landed in
the gap. A second, subtler failure came from verifying the fix:
`signed` was checked with `json.dumps(body)`, and ADF serialises the em-dash as `\u2014`, so a
comment that did carry the lane signature was reported as unsigned.

- One write helper (`post-guard.py`) that stamps a lane signature, POSTs, and records the returned
  comment id before returning. The signature also lets the watch's text filter catch a lane comment whose id has not
  reached the ledger yet.
- Verbatim relayed text is the one exception: post it unsigned, rely on the atomic ledger write, and
  say in the comment that the text is the orderer's verbatim.
- Assert on parsed content, never on serialised bytes: flatten the ADF to text first, then compare —
  and treat a `hardBreak` node as a newline while flattening. Without it every multi-line relay reports a
  false mismatch.
- Verbatim relay: write the orderer's text to a file, post from the file, read back by the returned id,
  compare byte-for-byte (both lengths and characters), and report the id with both lengths. A read-back by
  "newest comment" is not a read-back: ordering puts newest first.

## Router classification

`scripts/lane/route-watch.py` holds the ordered rule list and prints the trigger it matched, so that a misroute can be
argued with. Every 300 s it reads both inboxes with one cursor per channel; `route-jira.py` reads Jira directly as a
second road, and one comment id is one decision whichever road it came by.

- A comment that tags the bot is a DECISION before the ack test runs, so "@xtrm-bot ok." is forwarded and "ok." is INFO.
- A bare yes, no or later is a DECISION when it answers an open question, and INFO when that question is closed.
- A real approval, a question and an "it is revoked" are DECISION.
- The first run records a baseline, so nothing old reports as new; entries of the last hour are still classified and
  marked `pre-baseline`.
- `route-controls.py` proves the list against real operator comments (config `route_control_cases`) and these literals.
  Run it before you arm the router and after any change to the list.
- `deadman.py` watches the scheduler from outside, because a router that stopped looks exactly like an inbox with no news.
  It also raises an alarm for a forward that nobody confirmed within 10 minutes.

## The lane's own signals: context, CLI cost, process-scoped Fleet

The pane footer is the authoritative context reading — `19.6%/1.0M` on the last line of the agent's own
pane — so read it with `tmux capture-pane -p -t <session:window.pane> | tail -3` instead of estimating.
A transcript sum is a fallback with a trap: it reads as "past the limit" against an assumed window that is
smaller than the real one. The absolute number is
real; converting it to pressure needs the window from the same source.

- `sp list` took about six minutes: the specialists CLI is a last resort, not a poll.
- `specialist_status` is **process-scoped**. After the hosting process dies the Fleet is empty whether or
  not the work finished, so a resume verifies a specialist through its artefacts and its own journal
  entries, never through an empty Fleet.

## Deadline alarms

A deadline further away than the `Monitor` ceiling (30 min) needs `BashBackground`, not `Monitor`: a
`Monitor` armed with `sleep` past its own timeout expires with **0 events and no line**, which looks exactly
like a quiet board. `BashBackground` takes a 2-hour timeout, notifies on exit, and needs no polling, so arm
one `sleep`-until-deadline command and end the turn.

- Cap: no single wait longer than 110 min; chain longer waits in the same call that re-arms.
- A wait that fires early with no output is a dead alarm, not a quiet board.
- Check that the guard outlives the deadline it guards. A monitor that expires before the event leaves the gap
  exactly where the event is, and it looks armed the whole time. Compute expiry minus deadline
  for every guard and re-arm from the expiry, not from the next convenient moment.
- Every wake re-reads state live (master head, open PRs into stable, migration head from the repo AND the
  live database, `load1` + memory `full avg10`); never act on a remembered value.

## A gate keys on the run, not on the clock

A promotion or HEAVY gate is satisfied by a run of the real workflow on the real branch, created AFTER the merge that
was supposed to fix it. These do not satisfy it: the file's cron schedule (a scheduled run can start hours late, so a
clock-keyed gate watches an empty window and calls the nightly broken), a manual dispatch on a side branch, or a green
run that predates the fix. Report the gate as `PENDING` (open, not failed) until such a run exists, and dedupe its
output on the run id, not on the stamped line, or it wakes someone every cycle.

## A gate must be satisfiable, resolvable and self-evidencing

A condition that authorises an action has to be one a stranger can satisfy and verify later. A HOLD or state
file that names a session which has since stopped is unsatisfiable, and it fails in both directions at once:
a literal reader treats it as a permanent block, and a reader who notices the dead name concludes the gate is
void. Both readings are wrong and neither announces itself.

The durable form names a role and carries a check the reader can execute:

- Name the owning object, not the person: the claim holder of the manager's issue, and require that claim to
  be **live**. A holder whose claim has lapsed is not an authority, so the reader escalates instead of
  publishing — the case a name-only gate silently gets wrong, in the same shape as reading an empty caller
  set as an all-clear.
- Carry the role's validity window and the executed check **with its timestamp**. A value copied at handover
  time is already wrong: the manager's claim is renewed and re-taken through the night.
- Write the state the gate certifies into the file, not only the prohibition. "NOT PUBLISHED, verified
  <when> by <how>" lets a reader verify instead of trust.

Worked instance: a HOLD marker required the word of a named session after that
session handed the board over and stopped. The marker was amended to name the role (the manager) instead of
a session, to date and reason the authority change inside the file, and to carry the hold's own verified
state. Reader-executable check: `sb issue show <manager issue> --json` → `.data.claim.holder` plus a
future `expiresAt`, and `project-management/scripts/route_target.py manager` resolving to that live session.
