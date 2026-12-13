# `xt review prepare`

`xt review prepare` runs the mechanical part of a pull-request review and writes the result to one directory. A reviewer reads the bundle instead of repeating the steps. A worker can run the same command before opening a PR (CORE-2915; source: `docs/plans/pm-doctrine-v2/tooling.md`, T3).

```
xt review prepare <pr> [--repo <owner/repo>] [--out <dir>] [--json]
xt review prepare --from <base> --to <head> [--out <dir>] [--json]
```

Output directory (default `~/.xtrm/cache/review-prepare/<name>`):

| File | Content |
|---|---|
| `bundle.json` | Versioned evidence bundle, schema id `xt.review.bundle/1` (`cli/src/core/review-prepare/schema.ts`) |
| `summary.md` | The same evidence, written for a reader |
| `ocr/preview.json`, `ocr/rules.json` | OCR preflight artifacts for the ledger check |

## Steps

Each step is independent and fail-open. A missing tool, a stale index or an error becomes `{ "status": "not_run", "reason": "..." }`. It never aborts the run. The exit code is `0` unless the inputs are invalid (exit `2`).

1. **ci** (pull-request mode only). Every check from `statusCheckRollup` with its conclusion, whether it is required (`gh pr checks --required`), and the failing-step log excerpt for each red check.
2. **ocr**. `engineering-quality/scripts/ocr-preflight.mjs preflight`: reviewable files, excluded files with reasons, rule groups hit.
3. **impact**. For every symbol the diff defines, changes or removes: the callers, and with codegraph the transitive impact. The method is `codegraph` only when `codegraph status --strict` exits 0 and the checkout is the commit under review; the bundle then carries the index commit. Otherwise the method is `ast-grep-sweep`, marked as such with the reason. The sweep matches identifiers by name. It counts a reference only in the defining file or in a file that imports the defining module, and it does not count an import as a use.
4. **dead_code**. Findings the diff introduces. Each tool runs on the head tree and, if it finds anything, on the base tree. Only findings absent from base are reported (knip for TypeScript and JavaScript, vulture for Python, `cargo check` dead-code and unused diagnostics for Rust). The step also reports **orphans**: symbols the diff defines or changes that have zero callers, and symbols whose last caller the diff removed. Pre-existing unused code is not reported.
5. **markers**. To-do style markers on lines the diff adds.

## Guarantees

- Read-only on the repository and on GitHub. Trees are extracted with `git archive` into a scratch directory that is deleted at the end. A missing commit is fetched as objects only (no ref, no `FETCH_HEAD`).
- One heavy process at a time, within a total budget of about 110 seconds.
- `bundle.json` and `summary.md` contain no absolute host paths (`<repo>`, `<tmp>`, `~`) and no secret-shaped tokens.

## Tools

`xt init` registers codegraph, ast-grep, ocr, vulture and knip as **recommended** dependencies (`cli/src/core/machine-bootstrap.ts`). A failed install never fails init. `xt doctor` reports their presence under "Review tools". `cargo` stays the repository's own toolchain.
