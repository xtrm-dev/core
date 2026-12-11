# Debugging with a call graph

Start from the observed symptom, error, failing test or wrong output.

1. Locate the symbol or file nearest the symptom: `codegraph query`, then `codegraph node`.
2. Walk callers and callees to form a bounded hypothesis: `codegraph callers <sym>`,
   `codegraph callees <sym>`.
3. Check the index gate before trusting the walk. A stale index answers confidently from
   the wrong code, and "not found" is UNKNOWN, not absence.
4. Confirm the hypothesis against source and runtime or test evidence.
5. Before changing the suspected symbol, measure blast radius: `codegraph impact <sym>`.
6. After the fix, run the tests the change affects (`codegraph affected <changed files>`)
   and re-check callers the graph said would break.

Do not edit the first suspicious function because it appears in the graph. The root cause
must explain the observed failure.
