// hook-routing.mjs — which tool each xt check applies to (CORE-2339).
//
// Extracted from dispatch.mjs so the routing is assertable: the sets below are
// the ONLY thing that decides whether a check runs for a given tool call, and
// the pre-CORE-2339 matchers lived in policies/*.json. cli/test/hooks/
// hook-routing.test.ts pins them against those matchers and against the tool
// names gitnexus-hook.cjs actually understands, so a routing edit cannot
// silently drop an enforcement path.

/** $WRITE_TOOLS in scripts/compile-policies.mjs (Edit|Write|MultiEdit|NotebookEdit). */
export const EDIT_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];

/**
 * Tools the PreToolUse guards apply to: worktree-boundary on EDIT_TOOLS,
 * specialists-agent-guard on Agent, worktree-guard on Bash (CORE-2814).
 * `dispatch.mjs pre` runs for every tool (agent host presence, XTRM-592); this
 * set gates the guard work.
 */
export const PRE_TOOLS = [...EDIT_TOOLS, 'Agent', 'Bash'];

export const JS_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.cjs', '.mjs'];
