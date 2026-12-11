# Impact and refactoring

Before a rename, extract, move or behaviour change to a shared symbol:

- `codegraph impact <sym> --depth <n>` — what breaks, ranked by depth;
- `codegraph callers <sym>` and `codegraph callees <sym>` — who depends on whom;
- `codegraph implementations <sym>` — implementers of an interface or trait;
- `codegraph cycles [path]` — circular imports the change may deepen (exit 1 when any);
- `rg '<name>'` — dynamic, config and string-based uses the parser cannot see;
- a dry-run or staged edit — never a find-and-replace rename of a symbol.

After edits:

- `codegraph affected <changed files...>` — the tests the change touches;
- `codegraph impact` on the changed symbols — missed callers;
- the validation the affected callers require.

A LOW impact result is useful evidence, not permission to skip tests.
