---
name: code-graph
description: >
  Structural and call-graph evidence for a repository: ast-grep first for code shapes,
  grep for prose and literals, and the CodeGraph CLI only for four questions (blast radius
  ranked by depth, cross-language mirrors, execution flows, change-vs-base impact). Every
  graph claim is gated on a fresh index. This is the single XTRM code-graph router.
---

# Code graph

Two tools, one order. ast-grep answers "what code has this shape"; CodeGraph answers
"what depends on this". Neither replaces reading the file you are about to change.

## Tool order

1. **Read the file you are about to change.** No tool substitutes for that read.
2. **Structural question** (a call shape, an edit site, "who matches this pattern") →
   ast-grep. It parses syntax, needs no index, and cannot be stale.
3. **Prose, config, docs, literal strings** → grep.
4. **CodeGraph, only for the four questions below, and only with a fresh index.**

| Need | Tool |
|---|---|
| Which code matches this shape; where is this call | `ast_grep` tool, or `ast-grep -p '<pattern>' -l <lang>` |
| This word or literal appears where | `rg '<word>'` |
| What breaks if this symbol changes (ranked by depth) | `codegraph impact <sym> --depth <n>` |
| Who calls / is called by this symbol | `codegraph callers <sym>`, `codegraph callees <sym>` |
| Cross-language mirror (Python ↔ Rust) | `codegraph node <sym>`, `codegraph query <text>` |
| Execution flow: in what order does this run | `codegraph explore '<question>'`, `codegraph context '<task>'` |
| Which tests are affected by these files | `codegraph affected <files...>` |
| What does this diff touch | `codegraph affected` on the changed files plus `codegraph impact` on the changed symbols |

Cost is the reason for the order: ast-grep runs one structural query in 18 ms at 23 MB and
grep in 3 ms at 3 MB (measured 2026-12-01), while a graph backend loads a persisted index
through a fresh process per call — on `market-data` that is a 201 MB sqlite database
(measured 2026-12-01). Reserve that for the questions ast-grep and grep cannot answer.

## Index gate — required before any graph claim

```bash
codegraph status --strict   # exit 0 = finished, up to date, every language yielded symbols
codegraph status --json     # lastIndexed, pendingChanges{added,modified,removed}, worktreeMismatch, index.state
```

What a refusal looks like (reproduced on a scratch repo, 2026-12-01 — edit one file after
`codegraph init`):

```console
$ codegraph status --strict ; echo $?
Pending Changes:
  Modified:  1 files
ℹ Run "codegraph sync" to update the index
1
```

That exit 1 is the gate doing its job. The graph cannot answer from here, so answer without
it: `ast-grep -p 'run_gitnexus_json($$$)' -l python <dir>` lists the call sites in 18 ms with
no index, and `rg '<symbol>'` finds prose and literal uses. Never quote the stale graph.

- The gate refuses when the index is behind the working tree. Measured on `market-data`
  2026-12-01: exit 1 with `Pending Changes: Added 4 files, Modified 13 files; Run "codegraph
  sync" to update the index`.
- Use the graph only on exit 0. Otherwise run `codegraph sync`, or do not use the graph and
  say so in the answer.
- Record freshness in the claim: `lastIndexed` from `status --json`, plus the fact that
  pending changes were zero at the time of the claim.
- A not-initialized repository (`codegraph status` → "Not initialized") has no graph. That
  means *unknown*, never "no callers". Confirm with `rg` before treating absence as evidence.
- A zero, empty or "Symbol not found" answer from a stale or uninitialised index is UNKNOWN.
  It is not proof that the symbol is unused.

## Tool names

`codegraph` is a CLI on this host. It also ships an MCP server (`codegraph install`) that
exposes `codegraph_*` tools; do not depend on it. Never write an instruction, a contract or
a checklist that requires an MCP tool to be present: name the CLI, which works the same in
every runtime.

## Route by question

| Question | Reference |
|---|---|
| How does this area or flow work? | `references/exploring.md` |
| Why is this failing? | `references/debugging.md` |
| What breaks if this changes? Refactor? | `references/impact-and-refactoring.md` |
| What does this PR or diff affect? | `references/pr-review.md` |
| Index, status, sync, install mechanics | `references/cli.md` |

## General rules

- Use structural or graph evidence to narrow targeted source reads; it is evidence, not a
  replacement for the source.
- Name the tool that produced a fact, the index freshness, and what remains unknown.
- Before changing a shared symbol, establish callers and blast radius. After the change,
  check that the affected tests and callers were updated.
- A LOW impact result is evidence, not permission to skip tests.
- Before declaring a diff safe, compare the affected set with the files actually changed and
  the tests actually run.
