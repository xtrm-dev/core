# CodeGraph CLI mechanics

`codegraph --help` and `codegraph <verb> --help` are canonical; check them instead of
recalling flags.

| Need | Command |
|---|---|
| Is the index usable for a claim? | `codegraph status --strict` (exit 0 = yes) |
| Machine-readable freshness | `codegraph status --json` |
| Build the index for a project | `codegraph init [path]` |
| Rebuild from scratch | `codegraph index [path]` |
| Catch up after edits | `codegraph sync [path]` |
| Remove CodeGraph from a project | `codegraph uninit [path]` |
| Remove a stale lock blocking indexing | `codegraph unlock [path]` |
| Register the MCP server with an agent | `codegraph install` |
| Remove it again | `codegraph uninstall` |

## Freshness fields worth reading

`codegraph status --json` returns `initialized`, `lastIndexed`, `index.state`,
`index.reindexRecommended`, `pendingChanges{added,modified,removed}`, `worktreeMismatch`,
`fileCount`, `nodeCount`, `edgeCount`, `dbSizeBytes`, `languages`, and per-language parse
counts.

There is no indexed-commit field. Freshness is "no pending changes and no worktree
mismatch", plus the `lastIndexed` timestamp; record both in a claim, and never describe the
gate as a commit comparison.

## Index size is real

Measured 2026-12-01 on `market-data`: 1,735 files, 61,733 nodes, 182,858 edges, a 201.42 MB
sqlite database. Do not rebuild an index to answer a question: `sync` is the cheap path,
and ast-grep or grep is cheaper still for anything that is not one of the four graph
questions.

## Degrade, never fail

If CodeGraph is missing, uninstalled, or uninitialised, say so and continue with ast-grep,
grep and source reads. A script that needs the graph reports a degraded tier instead of
failing the run.
