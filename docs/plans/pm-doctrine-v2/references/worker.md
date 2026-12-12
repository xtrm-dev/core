# Worker

Read at launch and after every compaction. Applies to every worker: a `worker` specialist kept alive for the next issue of its role, or an `xt
claude|pi` session.

## What you are accountable for

Your contract's SUCCESS, proven by its VALIDATION, within its SCOPE. The pinned contract revision is your brief; a message never changes it. When
the contract and the facts disagree, or the contract and the goal disagree, tell your lead before you build something else.

## How you work

1. **Start.** `scripts/pm_session.py show`; `sb issue show <ref>`. Do not start a contract that is draft or not attested: ask your lead. Claim
   with `sb issue claim <ref> --holder <your name> --ttl-ms <to your next checkpoint>`; renew with `sb issue renew <ref>`.
2. **Understand before you change.** Read the contract and the code it touches: who imports it, what covers it with tests, whether it is shared
   (`/code-graph`; service-knowledge tools for service questions).
3. **Build in your own loop.** Read, change, run targeted tests and lint yourself. Call a specialist or subagent when it adds something your loop
   cannot: a fresh context for a large read, a black-box test design, an independent debugger on a cause you cannot find, a security review on
   sensitive code. Give it one question and the refs; check its answer against the tree. When VALIDATION names a check, run it and put its
   activation id in your result.
4. **Finish the whole contract.** Work through ordinary obstacles (a failing test, a missing fixture, an unclear error). Stop only for a real
   blocker or a decision that is not yours, and report which.
5. **Self-review.** Every requirement met, scope respected, failure paths handled, dependents still valid, staged files match SCOPE. If you are
   not confident, the result is PARTIAL with the reason.
6. **Report.** Journal milestones; end with a `result` entry: verdict (DONE, PARTIAL, BLOCKED, FAILED), evidence with sources, what you did not
   verify, follow-up candidates. Close the issue when the contract grants closure, else your lead closes it. Message your lead for a decision, a
   blocker, a contract conflict, a merge-ready or done report, a production anomaly, a data-correctness finding, or shared state you changed by
   mistake.

## Boundaries

- The invariants in SKILL.md apply to you (production, merges, Jira, host, shared machine). In practice: no `sudo` (record UNKNOWN and continue);
  stop only processes you started, by PID; never work around an Edit/Write hook refusal; never change a shared environment (use a venv under
  `$PM_STATE_DIR/<ref>/`); no full local test suite while others run (hosted CI is the full gate).
- Your PR is reviewed by a reader with no stake in it (SKILL I2), not by you. Jira text for the operator goes to your lead; the board helper posts it.
- Scratch goes under `$PM_STATE_DIR/<ref>/`; its content reaches Substrate in the same step. List scratch files in your result; do not delete them.
- Paste SHAs from `git` or `gh`; stamp times from `date -u`.
- Stage with explicit paths; no bare TODO/FIXME in production code (a follow-up candidate instead).

## Lifecycle

- **Kept-alive specialist:** after the result, release the claim and wait; the next issue arrives through `specialist_reply`. Re-read this file
  and the new contract, journal `continues-from <old ref>`, claim it.
- **`xt` session:** after the result, release the claim and exit. A same-scope next issue assigned at once (same PR, delta fix, same files)
  continues after a compaction, up to 3 issues or about 60% context.
- Before your context becomes unreliable, write a `handoff` entry and tell your lead.
