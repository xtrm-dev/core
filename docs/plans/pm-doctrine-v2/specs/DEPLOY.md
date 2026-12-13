# Deploy the v2 role specs (CORE-2923)

The three role specs exist only in the user layer (`~/.specialists/user/`); no repository holds them. The install PR carries the v2
versions here and does not write HOME. `build_specs.py` rebuilds them from `../role-prompts.md` and the current user specs.

Changes against v1: `prompt.system` is the v2 block of `role-prompts.md` (section 0 shared); `mandatory_rules.inline_rules` keeps the
invariants only (`coord-state-last` for manager and lead, `no-forbidden-commands`, `tmux-reap-by-pane-id`, `production-via-make-only`,
`jira-via-board-helper`, `merge-memory-gate`, and `refread-gate` reduced to the session's own role file); `rule-40-wakes` and
`batch-tool-calls` are removed; the worker loses the stale lines (gitnexus, Claude-only reviews, `~/.cache` scratch, SHOULD-delegate).
`metadata.version` is 2.0.0 for all three. `execution.model` is unchanged (worker model by scrutiny follows SPECIALISTS-4542).

## Operator steps, after the install PR merged and `~/.xtrm` has the v2 pack (`xt update --apply`)

1. Back up each spec: `cp ~/.specialists/user/<role>.specialist.json ~/.specialists/user/<role>.specialist.json.bak-v1-20261213`.
2. Copy the three files from `docs/plans/pm-doctrine-v2/specs/` into `~/.specialists/user/`.
3. Run `sp validate <role>` for manager, lead and worker; run `sp list` and check the versions read 2.0.0.
4. Restart the loader's host or rename the definition (the loader caches).

## Rollback

Copy the `.bak-v1-20261213` files back and revert the install PR. A running session keeps the prompt it started with.

## Not covered

`product-manager` and `project-manager` (v1.5.0 aliases) still carry rule-44 and rule-40 text; retire or update them in a follow-up.
`hooks/action_gate.py` still requires `manager.md`, `lead.md` and `launching.md` for a coordinator until CORE-2921 lands.
