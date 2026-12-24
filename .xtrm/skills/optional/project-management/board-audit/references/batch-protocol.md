# Batch protocol mechanics

**Ids: `project-management/references/jira.md`** (field table, transition table per project).
Do not keep a second copy here: the id tables drifted the moment another project appeared, and the
duplicate is what made the trap below invisible.

> Trap: **"Blocked 101" without a project is a trap.** One id can be Blocked in one project and Deferred
> in another. Read the transition table for the project you are writing to, then `GET .../transitions` and
> confirm `to.name` before you post. Never post a transition id from memory; `jira.py` refuses one it did
> not read live from the ticket.

## Search (jql)

`POST /rest/api/3/search/jql` with `{"jql": ..., "maxResults": N, "fields": [...]}`.
Never `GET /rest/api/3/search` (410, removed). The response carries `issues` and `isLast`, and **no
`total`**: count the rows you received and follow the cursor, never report a total you did not get.
`orderBy` is not a body parameter — it returns 400 `Invalid request payload`, so order in JQL
or sort client-side. Parent queries:
`parent = $PM_JIRA_EPIC`, `parent = <epic>`. Label queries:
`labels = window`, `labels = $PM_JIRA_LABEL AND summary ~ "..."` + exact
string compare client-side for idempotency.

**Substrate refs are fan-out too.** A sweep that resolves refs through `sb` is not a light read: per-issue
`sb issue show` in parallel can push the host past the load gate that every lane's tests and pushes share.
Read the subtree once (`sb issue tree --root <epic> --json` or one `sb issue list --json`) into a file and
resolve refs locally. Run any remaining per-issue `sb` call at concurrency 1 (max 2) while load1 is 10 or
less (project-management SKILL I4). Resolve hierarchical refs (`<PREFIX>-1.69.1`) to flat ids before matching
Jira labels, with a positive control.

## Writes

- PUT summary/description/dates/labels replaces the field: snapshot labels
  first, re-add kept ones.
- Parent moves: `PUT {"fields": {"parent": {"key": ...}}}`; pre-read must show
  the expected old parent, post-read the new one.
- Creates: search the label and compare the exact summary first; `jira.py` refuses a duplicate it can see.
- Epic create: project + issuetype + summary (+ sprint id, labels). Sprint ids
  are board-local — read them live, never assume.
- Comments: only through `post-guard.py <key> <text-file> --run <WORD> [--mention-first]`
  (`jira.py` refuses a direct comment POST); verify by re-reading the
  comment id you were given, never by reading "the newest comment" (ordering
  puts the newest first, so the last element is the oldest). Read newest-first
  with `orderBy=-created`: ascending pages mislead.
- Relayed text can arrive HTML-escaped — a peer's JSON round-trip turns a real quote into `&quot;`. Decode
  the entities before posting and tell the author you did: the read-back agrees with what you sent, so it
  cannot catch this one.
- PR-link timeline (operator rule): every PR mapped to a ticket gets its link
  posted as a Jira comment (number, branch, merge state); check the PR
  references the ticket back, report gaps to the owning lead (the manager when the ticket has no
  workstream parent). Mechanics below.
- `scripts/jira.py` prints `HTTP <st>` then JSON capped at 6000 chars: skip the
  first line when parsing, prefer single-issue GETs / `maxResults=1` for
  comment reads.
- JQL `status = "<name>"` can return 0 rows for a live display name; use the
  status id or `statusCategory` for counts.
- Same-name status trap: two done-status objects can share one display name — verify which id the rows
  carry before excluding one.
- Shared Jira account: the author field cannot attribute a change to a person;
  peer attribution is manager-stated, record it as such.
- Links: `jira.py link <BLOCKER> <BLOCKED> [type]`. For Blocks, inwardIssue = the blocker, outwardIssue = the
  blocked; `jira.py` checks the declared direction and re-reads the link at its own endpoint.
- Authorship evidence: the changelog shows a deleted comment as
  `Comment -> None` and bumps the issue's `updated`, so a mysterious `updated`
  change is often a deletion, not an edit.

## PR-link timeline (operator rule)

Every PR that maps to a ticket gets a formal link comment on that ticket. A link is never a one-off
backfill: merges and opens continue, so the ledger needs top-ups.

**Format (match it exactly — the duplicate check depends on it):**

```
PR-link https://github.com/<org>/<repo>/pull/<n> (head <12-hex sha>, <merged <ts>|open>). Ticket <KEY> governs <PM_SB_PREFIX-ref> (<how the mirror was found>).
```

In the text file for the guard, write the URL as `[[url:https://github.com/<org>/<repo>/pull/<n>]]`, so that it
becomes a real link; the reader below sees the URL again.

**Two shapes exist; accept both.** Older comments use `PR-link <PM_REPO_NAME>#<n>`, and many carry an
`[agent:<name> | run:<id>]` header before the link. A test for one shape at the start of the raw body reports
zero on a ticket whose link is present. Use `prlink_numbers()` in `scripts/lane/cycle/jiratext.py` on the
flattened body: it drops the header paragraph and reads both shapes at the start of any line. A header on the
same line as the link hides it from that function, so before you call a link missing also search the body for
`PR-link\s+\S*?(<org>/<repo>/pull/<n>|<repo>#<n>)`. Derive `<org>/<repo>` from the remote with `git@` and `:`
normalised first: an SSH remote parsed naively yields `com:org/repo`, and every ticket then looks link-less.

**Give the PR-link predicate its own control, and know it is a superset.**
`project = $PM_JIRA_PROJECT AND comment ~ "PR-link"` returns every issue whose comments *mention* the
string, so it proves that the instrument discriminates (compare it with a nonsense string) but it cannot prove
that a link exists. Presence is decided client-side with the match above; report the two numbers separately, or
an over-count gets read as coverage.

**A passing mention is not a link.** A status, audit, ruling or "DONE" comment that cites a PR number
does not satisfy the rule and does not suppress a later link. The duplicate check must therefore match
only an earlier comment in one of the two shapes, never a bare number or SHA search across the comment
list: a substring check trips on old planning comments and silently skips rows.

**Discovery must be date-bounded, not limit-bounded.** `gh pr list --limit N` sorts by creation and
silently omits merges. Use a date search per repo and union the results:

```sh
gh pr list --repo <owner/repo> --state merged --search "merged:>=<YYYY-MM-DD>" --limit 100 \
  --json number,title,headRefName,headRefOid,mergedAt,url
```

Run it for every in-scope repo (`$PM_REPO_SLUG` and every repo in config `other_repos`) and for `--state open` too.

**Mirror resolution order:** explicit `<PM_JIRA_PROJECT>-<n>` in title or branch > `substrate:<ref>` label lookup >
`NO-MIRROR` (no comment proposed). State the resolution path in the comment so the next audit can
re-derive it.

**Optional rows:** where a prose comment already records the same merge with its merge commit (for
example a DONE comment naming both the PR and the back-merge), a second formal link is optional —
propose it as optional and let the orderer choose.

**Backlog and top-up batches** need no fresh word, but they are never posted blind. List one row per `PR | mirror |
state | link-comment present/MISSING | evidence` and sample-check at least 3 rows live before the first post.
Post paced (about 4 s), duplicate-checked per row immediately before the POST, and re-read after to
confirm the returned comment id carries the SHA. Then report the list.

## Window rows: slot fields, closing, re-slotting

Window discipline (who closes, what a blocked window clears) is in `project-management/references/jira.md`. These
rules decide what the slot fields mean:

- **On a closed window the slot fields are a record, unless the window never ran.** Ask "did the work happen in
  the window?", not "is it closed?". Clear window-start, window-end, start and due only when the work never
  happened in the slot, for example because its PRs shipped another way. Keep them when the window ran in its
  slot, even if it closed early.
- **A window whose PRs are all merged and deployed is stale.** No filter shows it: it is not expired, not
  unlabelled, not dateless, and its status is legal. Check the PR against `origin/stable` and the running image,
  not against the ticket's status. If the change is live, propose to clear the slot and close the window with
  the shipped evidence.
- **A ticket whose step ran but which has a later step is re-slotted, not closed.** "The work happened in the
  slot" is about the row's step, not the ticket; closing it retires a step that nobody ran.
- **An empty field is a defect, not a default.** Entity, start, due and the two slot fields make a window
  readable. Report a missing one; do not fill it with a guess. The health-check JQLs in `jira.md` find them.
- **Titles carry no schedule dates.** Dates live in the start-date field, the due date and the two slot fields.
- One window row per change.

## Date discipline

Windows: the two slot fields (ids in config `custom_fields`, see `project-management/references/jira.md`) carry full
timestamps with an offset, start/due are plain dates, and all four are set together. The offset is per date, not
per project (it changes at the DST switch of `$PM_TIMEZONE`): compute it with zoneinfo, write the offset the slot
requires, and report both forms (UTC and the stored local time) in the comment. A slot inside the halt band (config `window_bands`) on a
day the venue is closed cannot run at all: check the venue calendar for the slot's date, not only the band.

**A stored window is a local-time pair with an offset, and the row is the operator's view: print both
forms.** The window-start field (`custom_fields.window_start`) comes back as `<date>T15:00:00.000+0100`,
which is 14:00Z. Never slice it to `15:00` and label it `15:00Z`: that publishes the window an hour late.
Every record, ledger row and comment that quotes a window prints both — `14:00-18:00Z / 15:00-19:00+0100` —
so a reader cannot repeat the substitution in either direction. Convert with zoneinfo in the same command
that prints the value, and convert `updated` the same way.

**When an order and a stored field disagree by exactly the session's offset, the field wins.** The order carries
the local clock with a `Z` appended. Write the converted value and report the deviation; do not follow the order
silently, because that would publish the window an hour late.

**The same trap bites queries.** A JQL range on the window-start field compares in the value's stored offset, so
`10:00-11:00` local finds a 09:07Z window while `09:00-10:00` silently finds a different one. Query wide, then
convert each row to UTC before trusting the match.

Do not copy this rule into a role prompt by hand. The injected role prompt is generated from the pack, so a
hand edit is undone by the next build. This pack text is where a holder reads it.

## New-ticket check

A ticket is a brief, and a brief has to stand alone. New Jira tickets come from `created >= -<window>` on
`$PM_JIRA_PROJECT`; new Substrate issues from `sb issue list --project $PM_SB_PROJECT_ID` filtered on createdAt.
The scheduler's check 7 lists new Substrate issues with a THIN verdict on their contract sections and runs the deep
probe; new Jira tickets and every duplicate verdict are yours.

### Duplicates, links and clusters

- **Search both systems before any verdict.** One system gives half a verdict: a ticket can look clean from the
  Substrate side while the Jira board already carries the same contract.
- **Search every field.** `dup-probe.py "<term>" --control <key>` reads the summary, the server-side `text`
  (description and comments), every ADF node with card and link URLs, and the rendered text. The control is a key
  known to contain the term. A summary-only search finds a fraction of the rows.
- **Search for the symptom and the code site, not for keywords**, first in the ticket's own words, then in the
  words the codebase would use, **open and recently closed**: a closed duplicate is still a duplicate, and a
  "fixed" ticket that left the defect behind is the most expensive miss.
- **Look for the shape, not the word.** A cluster looks like: N findings from one audit with no fix issues filed;
  one root cause restated as several tickets; a defect in a report table that nobody filed; an old ticket whose
  scope quietly covers a new one (compare the contracts: the stricter one stays).
- **Resolve every ref to its flat id before comparing.** Two refs are the same issue if and only if the `id` from
  `sb issue show <ref> --json` is equal. A hierarchical path and its flat form are one issue addressed two ways, so
  a title match across the two forms is not a duplicate.
- **Branch ids are not issue ids.** A ref with extra parts (`<PREFIX>-1091.18.6`) can be a revision-qualified
  reference inside a parent issue: resolve the parent, then check whether the subject has a ticket of its own.

### Thin check: is the description a brief or a pointer?

Flag **THIN yes** when the description is pointer-only (a bare ref, a title restated) or when it is under this shape.
The shape, even at three lines:

```
Context      — what is true now, with the measurement that shows it
Decision/plan— what will change, and the go-live or landing rule
Rejected     — the obvious alternatives and why they lose
Consequences — what breaks or improves, and what stays undone
Open         — what is unresolved and who rules on it
Evidence     — ticket keys, file paths, PR numbers, measurements
Pointers     — the refs, LAST, after the idea is stated in full
```

A reader who has to open a second ticket to learn what this one is about has been given a pointer, not a brief.
Enriching a thin Jira description is a description edit, not a disposition, so the helper does it itself.

## Substrate lane

`sb issue claim <ref> --holder <name> --ttl-ms 3600000` (`sb issue renew <ref>` at
checkpoints; a new claim only after the lease expired), `sb journal append <ref> --kind <k> --semantic '<json>'`,
`sb issue resume <ref>` after context pressure. Settlement is evidence, not
closure.

## Transport and watch mechanics

- On agent-registry failure, retry `SendMessage` once before reporting the
  flap; the journal entry is the durable channel. Address a peer by role or session **name**
  (`project-management/scripts/route_target.py manager|board_helper`, `--team` for the roster), never by a
  transport path: a path goes stale when its session ends, while the name resolves to the live session.
- Change-only monitors run in <=30 min legs (tool cap), re-armed each cycle;
  a curl failure prints no line (silent), so every cycle re-checks the
  watched comments directly.
