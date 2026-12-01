# PR and diff review

Use the actual diff and the contract as the review boundary.

1. List the changed files and symbols from the diff, not from the PR description.
2. `codegraph affected <changed files>` — the tests that should have run.
3. `codegraph impact <changed symbol>` for each shared symbol the diff touches.
4. Compare the affected processes, callers and tests with what the PR actually validates.
5. Look for hidden consumers: `rg` for the symbol name, string references and config keys.
6. Verify any high-impact graph claim against source before blocking a PR.
7. Check that the index was fresh when the claim was made; a stale-index claim is not
   evidence.

The graph complements correctness, security and review discipline. It does not replace them.
