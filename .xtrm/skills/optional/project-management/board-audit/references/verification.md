# Verification checklists

## Per row (every write)

1. Pre-read: status, parent, dates, labels all match the proposal's "current".
2. Write: exactly the ruled change, response 200/201/204.
3. Post-read: new state == proposal's "should be"; everything else identical
   (status unchanged on moves; calendar byte-identical on reparenting).

## Before posting, and after a crash

- **Duplicate check before posting.** List the issue's comments and search them for the thing you
  are about to say. A retry after a failure can double-post what already landed: the POST may have
  succeeded before the script died, so the artefact can exist while the tool reports an exception.
- **A claim about what the board says is checked by scanning the board, never by trusting the sender.**
  Paginate the whole comment history and parse the first line: shape plus id. Two hops of an unchecked
  claim is how a stale note becomes a permanent comment.
- **A claim about the world is falsified by one command** — a tag cut, a merge landed, an image live. Run it
  before you transcribe the claim into a comment (`git ls-remote` for a tag, for example).
- **Quote the artefact, not the relay.** When a register or report file exists and a message summarises it, the
  file wins: quote it verbatim and state any divergence from the relay, counts included. Do not average the two,
  and do not pick the friendlier number.
- **Match the formal shape, never a bare identifier.** A bare identifier in a comment proves the
  string exists, not that the verdict was posted: it matches the uploader's own list of batch names,
  a Substrate ref inside prose, a Jira key inside a sentence. Search for the shape that only the
  intended comment can carry — `VERIFIED <batch>`, `PR-link <repo>#<n>` — and treat a hit on the bare
  name as no evidence either way.
- **Inspect actual state after a crashed write**, before retrying: read the fields and the comment
  list and write only what is missing. A half-applied batch is recovered by reading, not by
  re-running.

## Per batch

- Children counts per Epic sum to stories + moved items; `parent = <old>`
  returns only the planned keeps.
- Ancestry for ship claims: `git merge-base --is-ancestor <sha>
  origin/stable` after `git fetch origin stable`.
- Label sets: diff pre/post, explain every delta.

## Blocks links (direction and verification)

- **Create with `{"inwardIssue": BLOCKER, "outwardIssue": BLOCKED}`.** The inward side is
  the blocker: `inwardIssue=A, outwardIssue=B` reads "A blocks B". Writing it the
  other way round produces a link that looks right in every issue view and asserts the opposite order.
- **Verify at `GET /rest/api/3/issueLink/<id>`**, not through the issue view. The issue view renders the
  relationship from that row's perspective and swaps which field holds which issue, so a backwards link
  reads as correct in both rows it touches. Read the endpoint, then compare the two keys; `jira.py link` does both.

## Controls before trust (every new check)

- State the property in one sentence before writing the predicate that tests it.
- Prove the predicate with one positive control (an item that must match) and one negative control (a near miss that must not) before trusting a "none".
- **The control comes from the artefact the probe reads.** A positive control built from anything else — the
text you are about to post, a row summary when you are probing comments — declines the item it should
flag, and the probe's "not yet posted" then rests on nothing.
- **An empty control means that the filter is wrong, not that the board is empty.** A path that does not exist, a
  project key that is not a Jira project, and `git log --merges` on a squash-merge repo all return plausible zeros.
- **Report a zero from a Jira text probe only after** (a) a positive control on the same artefact, (b) all text
  fields including the description, (c) card URLs and link-mark `href`s harvested from the ADF, and (d) the rendered
  text as a second reader. Flatten ADF shape-agnostically: walk every node, keep `text`, `mention.attrs.text`,
  `inlineCard.attrs.url`, media URLs and link-mark `href`s, and turn block boundaries into newlines. A narrow walker
  drops mentions, paths inside links and ordered lists, and an answer then reads as an empty body.
- **A check that mirrors a saved filter uses that filter's exact predicate**, exclusions included. If the two
  disagree, presume that the check is wrong until shown otherwise.
- **A reported field value exists only if a command printed it in that turn.** A value with no source is
  fabrication, not a stale read, and no instrument control catches it. Quote the command beside the value and
  re-read the order of the timestamps in a sentence: an `updated` time before the comment that caused it is
  impossible.
- Record both controls beside the check; a silent result with no recorded controls is not evidence.
- **A control query must request the fields it reads.** `/search/jql` returns only the fields you name, and
  naming none of them drops the `fields` object entirely, so a control that reads `f['status']` raises
  `KeyError` instead of reporting the gap it was built to expose. Request the field, or read
  defensively and say which branch you took.
- Re-prove after any re-arm or baseline reset: a watcher that recaptures its baseline absorbs the event it watches for.
- A thresholded check needs three samples, not two: below the threshold (silent), at the threshold (fires),
  and well above it (silent again under a higher setting). Two points cannot tell a working detector from
  one whose threshold is off by a factor — `600` written as `6000` passes "fires at 5 s" and "silent at
  600 s" and stays silent through the failure it exists to catch.
- Derive the threshold from the observed cadence, and test it against the healthy state, not only the
  failing one. With a loop that lands a round every 1800 s, a 600 s threshold fires on
  every healthy cycle, and a test that samples just after a round, when the age is small, does not show it. A guard that cries wolf is invisible for the same
  reason one that expires early is: it looks armed and it looks like it works. Sample the worst point of
  the duty cycle, just before the next event is due.
- **A deterministic-zero instrument is not a measurement.** `sb issue query` rows carry no `closedAt` and
  the page paginates, so "Substrate issues closed today" cannot be derived from it; a zero from a shape that
  cannot express the answer is a gap to report, not a clean result. Test the instrument against an item you
  know is closed before reporting its zero.
- A detector's inputs come from the record itself, never from filesystem metadata. A watchdog that reads
  file mtime treats a rotation, a `touch` or any other writer as liveness.

Failures of this kind: a freeze identified by PR title instead of the
allowlist paths it touches, a `gh --jq` flag that failed where the shell pipeline succeeded, an overdue
list that counted a `folded-into:*` ticket as late, halt collisions read from summary keywords instead of
season-aware windows, a reversed precondition direction, a CPU pressure series read for a memory gate,
and a watcher baseline recaptured on every re-arm.

- **No verdict is not a failure.** CI conclusions are not two-valued. A `cancelled` or `skipped` run
  says the check did not decide, so a board cell that reads "fails CI" off it is wrong in the same way a
  zero from a broken filter is wrong. Report the categories with their counts, never a pass/fail collapse.
- **Related is not a precondition.** When two artefacts touch, say which one the fix actually needs. A defect
  whose cause is a name mapping is fixed by the mapping even when the data was already present. Check what the
  contract says the fix needs before you turn an adjacency into a dependency.

## Citations for agent-produced findings

A subagent's finding is a claim, and a claim about a row survives only if its citation contains it. Before
accepting a batch, open one citation per finding and check three things: the artefact exists, the cited span
says what the finding says, and the count reconciles with the rows listed.

Two passes on one sprint audit show why:

- **pass 1** returned a verdict the row's own text contradicts — the citation named a comment that argued the
  opposite. The citation check caught it; the gate was fine, the verdict was invented.
- **pass 2** passed the citation gate and still produced only false verdicts: every escalated row was in a
  legal state. A gate that proves a citation exists does not prove the inference from it.

The rule that follows: an agent reports facts per row (status, dates, links, last comment id) and no
disposition. Bulk status adjudication stays with the lane that owns the board, because a verdict the lead or
manager must disprove costs more than the sweep saved.

## Index-lag rule

Jira search lags moves by seconds-to-minutes. A missing child on
first query proves nothing: GET the row directly (authoritative), then
re-query with sleeps until it converges or a bound is hit. Never roll back a
row whose direct re-read is correct.

## Close and block

Window closing and slot-clearing discipline is **not** repeated here: it lives in
`project-management/references/jira.md` under window discipline (close on the manager's
Verified OK, never on a deploy having started; a blocked window clears its slot in the same edit;
a passed slot with no record is unrecorded, not failed).

## Correction discipline

Own transcription slips in the open: name the row, the wrong value, the fix,
and the session it was fixed in. The journal carries corrections as first-class
entries, not footnotes. A silent fix teaches nobody and leaves two versions of the board.
