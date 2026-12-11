---
name: gitnexus-workflow
version: 2.0.0
description: Retired — this block used to describe the GitNexus MCP tools; the code-graph-workflow fragment replaces it
---

# GitNexus — retired

This block described the GitNexus MCP tools (`gitnexus_impact`, `gitnexus_query`,
`gitnexus_context`, `gitnexus_detect_changes`). That server was removed and no instruction
calls its tools or CLI.

Use the **code-graph-workflow** block instead: ast-grep for code shapes, `rg` for prose and
literals, and the `codegraph` CLI for topology, always gated on `codegraph status --strict`.
Add it with `xt claude-sync --add code-graph-workflow`, then remove this block once the
claude-sync cleanup for retired fragments exists.
