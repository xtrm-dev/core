# METHOD — deciding and evidencing the Waiting Production status

Proposal only: this method applies no status.

## 0. The running image decides, not the branch

"The merge commit is not an ancestor of `origin/stable`" does not mean *not deployed*. Being merged to `master` and promoted to `stable` says nothing about what
runs: each container has its own image, and the images lag the branch by days. The running image SHA
is the only authority on what production does.

The project's deploy-status command (`make deploy-status` on the reference board) reports, for each running
service, its own image SHA and start time; the start times can spread over two weeks behind the branch tip. Record per service: container, running
image, git SHA, start time.

- An image tagged with a registry digest carries no git SHA in its tag: read the SHA from the deploy
  record (on the reference board, the export directory name `.deploy/exports/<sha>`, the same value the
  compose file and Makefile use as `IMAGE_TAG`).
- An image deployed from another repository, or a third-party image, has no SHA in this repository: the
  service is unmeasurable here, not live and not stale.

## 1. The rule (with the status definition in §1b)

A row belongs in **Waiting Production** when all four facts hold and all four are shown:

1. **Built** — at least one PR binding the ticket is merged to `master`.
2. **Scoped** — the changed files of that PR map to at least one container with a known running SHA
   (§2). A PR that touches only docs, tests, `Makefile`, `docker-compose.yml` or `alembic/` maps to
   no running image, and the row is **not proposable** — it is not "pending deploy", it is
   unmeasurable.
3. **Not live** — for every container the PR is scoped to, `git merge-base --is-ancestor <merge>
   <running-sha>` returns 1.
4. **Nothing of its own open** — no open PR binds the ticket.

Two refinements matter:

- **Scope, not membership.** A shared base Dockerfile that copies most of the source tree into every
  image makes *membership* say an API change affects every service built from it. It does — as image
  content — but that is a host-wide staleness fact, not a per-row status. The audit
  scopes a change to the service whose code path it belongs to (§2) and reports staleness once, as a
  finding.
- **Window rows are ordinary rows under this rule.** A `<prefix> window: <what>` row is a production
  *step*; if its code is not in the running image, Waiting Production is exactly its status.

## 1b. The status definition

> A row is Waiting Production when EVERY build vehicle it needs (PR/commit) is merged, and only its
> own production step remains (deploy, window, switch-on). It is NOT Waiting Production if ANY
> prerequisite window or row has not run yet. Purge, drop and reader-switch rows after an unrun writer
> or parity step fail the test.

Window rows are not excluded: a window row can be Waiting Production.

**How to apply it.**

| term | operational reading |
|---|---|
| build vehicle | a PR named in the row text (`PR #n`, `<PM_REPO_NAME>#n`, `pull/n`) **or** one whose body binds the ticket. State from the merged/open sets; a per-PR `gh pr view --json state` only when neither set contains it |
| prerequisite | a `Blocks` **inward** link (this row is blocked by X), plus the tickets the row's `Preconditions` text names. Outward `Blocks` links are consumers, not prerequisites |
| ran | status in config `done_statuses` (the done category). Every other status, Waiting Production included, is NOT RUN |
| verdict | WP: every vehicle merged, and no unrun prerequisite **whose output its own step consumes**. NOT-WP: any vehicle unmerged, or such a prerequisite unrun |

**Adopted refinement of the "ANY prerequisite" clause.** Read literally, the clause would refuse a
deploy row that has unrun inward `Blocks` links although its vehicles are merged. What decides is whether the
row's own step **consumes the output** of the unrun prerequisite: a service deploy needs code and an
image and does not consume a writer swap's output at execution time, while a purge, a drop or a
reader switch consumes the writer's output.

**Worked examples:**

- A freeze whose vehicle is merged but which consumes the output of an allowlist rotation that has not run: NOT WP.
- A stale in-progress window with an open owner question on the row: NOT WP, unmeasured, because its own step is
  not established as the remaining one.
- A deploy whose vehicles are merged, so that the deploy is the remaining step: WP.
- A bridge, or a purge/drop, that consumes the output of an unrun writer or parity step: NOT WP.

**Binding.** A `#n` mention in row text is a *reference*, not a vehicle: a row can name five PRs and have one
governing vehicle. Where a row names no governing PR, the binding falls back to the PR whose body
carries `Jira binding:` for that ticket. Counting any mention as a vehicle changes most verdicts, so use the
governing vehicle only.

## 2. The mapping rule (path → service)

The mapping lives in config `container_paths` (ordered prefixes → containers, first match wins; shape in
`setup-lane.md`), read by `scripts/lane/wp-audit.py`. Derive it from the compose file's `command` modes
and each Dockerfile's `COPY` set, and encode four classes:

| changed path class | scoped to |
|---|---|
| a service's own code path | that service (more specific prefixes first) |
| shared library code copied into every image | every service built from that base |
| a service with no git SHA in this repository, migrations, dependency pins | unmeasurable |
| docs, tests, examples, CI, Makefile, compose file, `*.md` | no image (check `.dockerignore`) |

Files come from the repository, not the API: `git show --name-only --format= <merge-sha>`. One local
command per PR, identical to `gh pr view <n> --json files` for a merge commit, with no rate limit.

## 3. The evidence

| fact | command |
|---|---|
| open rows | `POST /rest/api/3/search/jql`, `jql = project = $PM_JIRA_PROJECT AND statusCategory != Done` (all pages) |
| built | `gh pr list --state merged --limit 400 --json number,body,title,mergeCommit,mergedAt` (merge SHA pasted, never typed) |
| still open | `gh pr list --state open` |
| scope | `git show --name-only --format= <merge-sha>` |
| live | the deploy-status command, then `git merge-base --is-ancestor <merge-sha> <running-sha>` per scoped container |

**Stamp discipline.** A stamp is only usable if it names the clock it came from. Every stamp is produced by `date -u` **cross-checked against `timedatectl`'s Universal time in the
same command batch**, and both are printed in the artefact. A stamp that disagrees with the host
clock invalidates deadline claims built on it, so the check costs one line and is not optional.

Fetch the refs explicitly, and check that each running SHA is present in the clone
(`git cat-file -e <sha>^{commit}`):

```
git fetch origin +refs/heads/master:refs/remotes/origin/master +refs/heads/stable:refs/remotes/origin/stable
git rev-parse --short origin/master origin/stable
```

## 4. Controls (mandatory, from the same artefact)

- **Positive** — a non-window row known to be built and not live must appear:
  `merge-base --is-ancestor <merge-sha> <running-sha>` → rc=1 against every service it is scoped to.
- **Negative** — a row already live must NOT appear: rc=0 on the service that contains it, and the row is absent
  from the proposal.
- **Window control** — a window row that is NOT-LIVE by ancestry and WP by §1b must **appear**: a run that drops
  it excludes window rows by mistake.
- **Instrument control** — a row whose merge is on `stable` but not in the running image must be NOT-LIVE. A run
  that calls it deployed is testing the branch instead of the image.

## 5. Traps, each observed

- **A status is a claim, not a measurement.** Rows can carry Waiting Production with no PR
  binding at all, or be NOT-LIVE only by luck of an old image.
- **Services run stale code**, sometimes weeks behind the `master` tip. Report this as one host-level number per service; do not let
  it turn every row into Waiting Production.
- **Some rows are unmeasurable** because their PRs touch docs, tests, make targets or compose
  files only. Their absence from the proposal is not absence of work; it is absence of evidence, and
  it needs its own fix (a deploy manifest per PR, or a `no-image` marker).
- **The 400-PR window is a window**; state it with the read time. Every row is invalidated by the next
  deploy of the container it is scoped to, not only by a promotion to stable.

## 6. What happens to the proposal

The proposal is posted to its system of record (a journal entry on the audit's Substrate issue, sent to
the orderers with its seq), not left as a file.

1. The orderer re-reads the two control rows and one proposed row; a wrong `origin/master`/running SHA
   flips the whole table in one direction.
2. On the owning lead's word (the manager's for rows with no workstream parent), the board helper
   transitions by id read live from `GET /rest/api/3/issue/<K>/transitions`.
3. One comment per row through `post-guard.py`, naming the PR, the merge SHA, the container and the
   running SHA compared.
4. Re-run after each deploy: the population is a function of running image SHAs, which change without
   any board event at all.
