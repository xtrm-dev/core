# Exploring with CodeGraph

Start from the question, not from the file tree.

1. `codegraph explore '<what this area does>'` — relevant symbols, source and call paths in
   one shot.
2. `codegraph node <symbol>` — one symbol's source plus its caller/callee trail.
3. `codegraph query '<text>'` — symbol search when you know approximately what to call it.
4. `ast-grep` for a shape you can describe but not name.
5. Read only the source ranges that confirm behaviour.

Report graph evidence, source-confirmed facts and remaining unknowns separately. Do not
paste a whole repository into context because a query returned many hits.
