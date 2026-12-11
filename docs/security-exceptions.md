---
updated_at: 2026-05-09
---

# Security Exception: basic-ftp@5.2.0

- ID: DEP-HIGH-002
- Status: signed exception
- Date: 2026-05-09
- Reviewer: Dawid (agent)
- Scope: prod dependency chain via `proxy-agent -> pac-proxy-agent -> get-uri -> basic-ftp`
- Reachability: PAC/FTP-only path. Not used in normal direct app flow; requires proxy-agent resolution plus hostile PAC/FTP endpoint or equivalent attacker-controlled proxy input.
- Mitigation: keep PAC/FTP proxy sources untrusted-disabled in prod runtime; monitor upstream chain for fixed release.
- Exception expires: 2026-06-09
- Reason: no clean patch-level fix available in current upstream chain without behavior risk.

# How to fix an OSV failure in this repo (recorded 2026-12-01)

Not an exception — the procedure, because the same trap recurs and was re-derived twice in one
session.

## The gate
`OSV scan` on push fails on **any** finding: the workflow has no threshold and no ignore file.
A PR-only run prints warnings and exits 0; a push run fails. So a green PR check says nothing
about whether `main` will go red.

## The trap
`cross-spawn`, `minimatch`, `ws` arrive transitively through `@earendil-works/pi-*`, which pin
them to **exact** versions (`7.0.6`, not `^7.0.6`). Adding an `overrides` entry moves only the
**nested** copy (`node_modules/execa/node_modules/cross-spawn`) and leaves the **hoisted**
`node_modules/cross-spawn` on the vulnerable version. OSV reports the hoisted one.

## The fix
Write the resolved entry directly in `package-lock.json` for the hoisted path: `version`,
`resolved`, and the **real** integrity hash fetched from `https://registry.npmjs.org/<pkg>/<ver>`.
A fabricated or copied integrity hash makes `npm ci` fail later in a way that looks like tarball
corruption.

## Verify with the pinned scanner, against a clean checkout
```
/tmp/osv-scanner-<version from .github/workflows/osv-scanner.yml> scan source --recursive .
-> "No issues found"
```
Run it on an `origin/main` checkout with only your lock applied — not on a working tree carrying
other edits.

## bun.lock is not what CI scans
`bun.lock` also pins these packages, but it is **untracked on main and absent from a clean CI
checkout**. Do not include it in the fix commit unless CI is changed to build from it.
