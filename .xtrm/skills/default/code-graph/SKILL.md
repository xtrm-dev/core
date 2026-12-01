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
| Cross-language boundary (HTTP / queue / event tier) | `codegraph affected --cross-tier`, then `rg` on both sides |
| Call path from an entry point | `codegraph explore '<question>'`, `codegraph context '<task>'`, `codegraph node <sym>` |
| Which tests are affected by these files | `codegraph affected <files...>` |
| What does this diff touch | `codegraph affected` on the changed files plus `codegraph impact` on the changed symbols |

## Cost (measured 2026-12-01, market-data)

| Command | Time |
|---|---|
| `rg` | 3 ms |
| ast-grep, one structural query | 18 ms |
| `codegraph query` | 63 ms |
| `codegraph impact` | 68 ms |
| `codegraph callers` | 69 ms |
| `codegraph affected` | 69 ms |
| `codegraph cycles` | 80 ms |
| `codegraph node` | 81 ms |
| `codegraph status` — the gate | 218 ms |
| cold build (`codegraph init` / `index`) | 12–15 s, ~2.9 GB |

CodeGraph is cheap enough to run whenever the question is topological: roughly 3–4× one
ast-grep call, not 30×. It is not an expensive last resort. If the repository has no index at
all, say so once and continue with ast-grep, `rg` and source reads; never block work on an
index you cannot build. Gate it for **correctness**: a stale index answers confidently from the wrong commit, and
its index on market-data is 201 MB of sqlite that can be days behind.

ast-grep stays first for symbol-shaped questions for two reasons that are not cost: it needs no
index, and it is never stale.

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
it: `ast-grep -p 'loadCanonicalMcpConfig($$$)' -l ts cli/src` lists the call sites in 18 ms with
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
