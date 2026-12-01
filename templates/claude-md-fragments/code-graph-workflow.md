---
name: code-graph-workflow
version: 2.0.0
description: Tool order for code questions — ast-grep first, grep for prose, CodeGraph for four graph questions, every graph claim gated on index freshness
template_vars:
  - repo_name
---

# Code graph — when to call which tool

This project is indexed by **CodeGraph** (`codegraph` CLI, `.codegraph/`). GitNexus is not
used here: its MCP tools are gone and its CLI is retired.

## Order

1. **Read the file you are about to change.** Nothing replaces that read.
2. **Structural question** — a call shape, an edit site, "who matches this pattern" —
   `ast-grep -p '<pattern>' -l <lang>`, or the `ast_grep` tool where the runtime has it.
   It parses syntax, needs no index, and cannot be stale.
3. **Prose, config, docs, literal strings** — `rg '<text>'`.
4. **CodeGraph only for four questions**, and only with a fresh index:
   blast radius ranked by depth, cross-language mirrors, execution flows, change-vs-base
   impact.

| Need | Command |
|------|---------|
| What breaks if this symbol changes | `codegraph impact <sym> --depth 2` |
| Who calls / is called by it | `codegraph callers <sym>` / `codegraph callees <sym>` |
| One symbol: source plus callers and callees | `codegraph node <sym>` |
| Which tests these files affect | `codegraph affected <files...>` |
| Explore an area end to end | `codegraph explore '<question>'` |
| Symbol search by name | `codegraph query '<text>'` |
| Circular imports | `codegraph cycles [path]` |

## Gate every graph claim

```bash
codegraph status --strict   # exit 0 = finished and up to date; exit 1 = behind
codegraph status --json     # lastIndexed, pendingChanges, worktreeMismatch
```

A check on `market-data` (2026-12-01) refused with `Pending Changes: Added 4 files,
Modified 13 files; Run "codegraph sync"`. That refusal is the normal case, not an error:

```console
$ codegraph status --strict ; echo $?
Pending Changes:
  Modified:  1 files
Run "codegraph sync" to update the index
1
```

Answer the same question without the graph: `ast-grep -p '<pattern>' -l <lang>` for the
shape, `rg '<symbol>'` for prose and literals.

- Use the graph only on exit 0. Otherwise `codegraph sync`, or answer without the graph and
  say why.
- State the freshness in the claim: `lastIndexed` from `status --json` and that pending
  changes were zero.
- No index, a stale index, or a "Symbol not found" answer means **UNKNOWN**, never "no
  callers". Confirm with `rg` before treating absence as evidence.

## Rules

- **Establish blast radius before editing a shared symbol.** `codegraph impact` plus
  `codegraph callers`. Report depth-ranked dependants, not a flat list.
- **Never rename a symbol with find-and-replace.** Stage the rename, check `rg` for string
  and config uses, then run the affected tests.
- **Compare the affected set with reality before declaring a diff safe**: the files actually
  changed, the tests actually run.
- A LOW impact result is evidence, not permission to skip tests.
- ast-grep comes first for symbol questions because it needs no index and is never stale, not
  because the graph is expensive: measured 2026-12-01, ast-grep is 18 ms and `codegraph impact`
  is 68 ms. Use the graph freely for topology; gate it because a stale index answers
  confidently from the wrong commit. A cold build is 12–15 s and ~2.9 GB.

## Skills

| Question | Skill |
|---|---|
| How does this area work? | `/code-graph` |
| Blast radius, refactor, cycles | `/code-graph` |
| Index, status, sync mechanics | `/code-graph` |
