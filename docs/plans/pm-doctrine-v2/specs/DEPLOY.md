# Deploy the v2 role specs (CORE-2923)

The three role specs exist only in the user layer (`~/.specialists/user/`); no repository holds them. The install PR carries the v2
versions here and does not write HOME. `build_specs.py` rebuilds them from `../role-prompts.md` and the current user specs.

Changes against v1: `prompt.system` is the v2 block of `role-prompts.md` (section 0 shared); `mandatory_rules.inline_rules` keeps the
invariants only (`coord-state-last` for manager and lead, `no-forbidden-commands`, `tmux-reap-by-pane-id`, `production-via-make-only`,
`jira-via-board-helper`, `merge-memory-gate`, and `refread-gate` reduced to `SKILL.md` plus the session's own role file, as the merged gate of CORE-2921 requires); `rule-40-wakes` and
`batch-tool-calls` are removed; the worker loses the stale lines (gitnexus, Claude-only reviews, `~/.cache` scratch, SHOULD-delegate).
`metadata.version` is 2.0.0 for all three. `execution.model` is unchanged for manager and lead; the worker additionally carries `execution.model_by_scrutiny` (CORE-2991: LOW/MEDIUM on the flash role model, HIGH/CRITICAL on `anthropic/claude-sonnet-5-5`, read by the launcher per SPECIALISTS-4542).

## Operator steps, after the install PR merged and `~/.xtrm` has the v2 pack (`xt update --apply`)

1. Back up each spec: `cp ~/.specialists/user/<role>.specialist.json ~/.specialists/user/<role>.specialist.json.bak-v1-20261213`.
2. Copy the three files from `docs/plans/pm-doctrine-v2/specs/` into `~/.specialists/user/`.
3. Run `sp validate <role>` for manager, lead and worker; run `sp list` and check the versions read 2.0.0.
4. Restart the loader's host or rename the definition (the loader caches).

## Rollback

Copy the `.bak-v1-20261213` files back and revert the install PR. A running session keeps the prompt it started with.

## Retired: `product-manager` and `project-manager` (CORE-2992)

Both v1.5.0 aliases are retired, not rebuilt: `product-manager` was already a deprecated alias of `project-manager` (renamed 2026-11-13, "launch new sessions with `--role project-manager`"), and no live session used either role in the 30 days to 2026-12-18 (worker scan of pi session headers: zero `--role`/`XTRM_ROLE` launches; mentions were docs/roster text only). The v2 `manager` role supersedes them. At deploy, remove `product-manager.specialist.json` and `project-manager.specialist.json` from `~/.specialists/user/` (PC and server) alongside steps 1-3 above; do not copy them back. Disposition is recorded on CORE-2992 and confirmed by the lead before that deploy.
