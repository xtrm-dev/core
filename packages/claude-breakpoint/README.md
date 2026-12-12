# breakpoint

Shows the Substrate issue a Claude Code session works on, and compacts the session at natural break points instead of at an arbitrary token count.

## What you see

- **A line above the prompt:** the issue ref, its title, the time left on the claim, and the last event that counts as a break (`result recorded 4m ago`, `PR #377 merged 2m ago`). It adds `break ready` when compacting would pay off, and `compacting after this turn` with a Cancel button when one is queued. Click the ref to open the pane.
- **The Issue pane** (`/issue`): state and priority, the claim holder and expiry, the contract's SUCCESS line, the journal timeline, linked PRs, and the compaction status: why it is or isn't time, the breaks counted, and the last compaction's token counts. In the desktop app's widget form it shrinks to the ref, the claim and the last break.

## When it compacts

A break is a `result` or `handoff` journal entry, a merged PR, the issue closing or the claim being released (each enough alone), or two `milestone` entries. When a break lands, the mod checks:

| Setting | Default | Meaning |
| --- | --- | --- |
| Floor | 40% | Below this share of the compaction window a break is noted, nothing more. |
| Cold-cache floor | 25% | The floor after an idle gap longer than the cache lifetime (60 min), when the next request misses the cache anyway. |
| Cooldown | 60 min and 15 turns | Minimum gap between compactions. |
| Ceiling | 75% | Past this, a checkpoint is requested at once, break or not. After two unanswered requests it compacts without a handoff (turn off with *Compact at the ceiling without a handoff*). |
| Compact window | 360000 | The window used when Claude Code states no auto-compact size and none has been learned yet. |

Shares are measured against the window Claude Code compacts at, not the model's. Claude Code summarizes at its own auto-compact limit — 400k tokens in a 1M model, by default — so a floor or ceiling taken against the model window would fire at 400k and 750k, long after a compaction at 400k. The limit is taken from what Claude Code states, never invented, in this order:

1. A size Claude Code states: `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (for example `400k`), then `modelSettings.<model-id>.autoCompactWindow`, for the model id resolved as described next, with the top-level `autoCompactWindow` as the fallback.
2. The threshold a compaction reported (`thresholdTokens`), when the host reports one.
3. The `preTokens` of an automatic compaction this session saw. A person's `/compact` and the mod's own queued compaction teach nothing.
4. The `compactWindowTokens` setting (default `360000`): the observed auto compactions were at 367k–377k tokens, so 360k keeps the ceiling ahead of one.

The model id the per-model row is read under is the full id of the model the session runs. Claude Code states it on every turn (`turn.complete` carries `usage.model`), so a size `/autocompact` wrote under `claude-opus-5-5` is found even when the settings file says `"model": "opus"`, and a `/model` switch is followed on the next turn. The host reports a `[1m]` model without the suffix, so a row keyed under the full `[1m]` spelling the person set — in the model setting or in `ANTHROPIC_DEFAULT_<ALIAS>_MODEL` — is read as the same model's row, before and after the first turn. Until a turn states the id, in this order:

1. the `model` setting (else `ANTHROPIC_MODEL`) when it is already a full id (`claude-…`, a Vertex `us.anthropic.claude-…` id, or a Bedrock profile ARN, each with an optional `[1m]` suffix);
2. an alias (`opus`, `sonnet`, `haiku`) resolved by Claude Code's own rule, `ANTHROPIC_DEFAULT_<ALIAS>_MODEL`, when that variable is set — a `[1m]` suffix on its value is not part of the id.

Nothing else resolves the id. A bare alias with no `ANTHROPIC_DEFAULT_<ALIAS>_MODEL`, an alias that names no single family (`best`, `default`, `opusplan`), or no model at all leaves the id unresolved until a turn states it: no `modelSettings` row is read, the window falls through to the reported, learned and default sources, and the status says the model is not known yet: `the 360k auto-compact window, the breakpoint default (model not known yet)`. An explicit `CLAUDE_CODE_AUTO_COMPACT_WINDOW` is exempt: its size stands whatever the model is, so the status names it without the note. A row is never matched by family, because that could apply another model's size.

With a 400k window inside a 1M model, a 300k-token context is 75%, and that is where the ceiling fires. The model window is used only with auto-compact off, and the status line says which window it measured against and where the number came from: `context 75% of the 400k auto-compact window, from the environment`, `…, from the settings`, `…, learned from the last compaction`, `…, the breakpoint default`, or `context 30% of the 1M model window, auto-compact off`.

Two sources are **not** read: the `--auto-compact-window` command-line flag, and per-agent (subagent) settings — a subagent inherits the session's window. Managed policy settings are not read either. Session start carries only `cwd`, `surface` and `isInteractive` (probed on 2.1.346) and states no model id, so before the first turn the id comes from the sources above; from then on the running turn's own statement wins. The status line's `reported by Claude Code` and `learned from the automatic compaction` name the two cases where Claude Code itself answered.

When all of that passes, the next prompt carries a reminder to the agent. The agent calls the `checkpoint_and_compact` tool with its handoff: summary, goal, next action and open promises. The tool writes a `handoff` entry with `sb journal append` and queues the compaction for the end of the turn. Substrate's own SessionStart hook loads the resume summary afterwards.

`/breakpoint` asks for a checkpoint now.

## Holding around a production window

`/breakpoint hold 18:20Z` (the next 18:20 UTC) or `/breakpoint hold 45` (minutes) holds the mod: until then it sends no reminder, the ceiling fallback queues no compaction, and any queued compaction is dropped. The line above the prompt shows `held until 18:20Z`, dimmed, and the Issue pane shows the hold with a Clear button. `/breakpoint resume` clears it early; it also lapses on its own. A `checkpoint_and_compact` call the agent makes on purpose still compacts.

The agent can hold the mod itself with its `breakpoint_hold` tool (`until` as `HH:MMZ` or minutes, and a `reason`), for example before a production window it must not compact near. An agent's hold lasts at most 6 hours, shows as `held until 18:20Z by agent` with the reason in the pane, and the agent can clear its own hold with `{ clear: true }`. A hold you set stands: the agent can neither clear nor shorten it.

## Which issue

`SUBSTRATE_ISSUE_REF`, then the nearest `.substrate-issue` file, then the live claim of `SUBSTRATE_HOLDER`. A successful `sb issue claim <ref>` that the session actually runs switches to that issue, and only once `sb` confirms the session's holder holds the claim: its `SUBSTRATE_HOLDER`, or the `--holder` on the command when that is unset. Claim text quoted inside another command's argument, or in a heredoc, is not a claim and does not switch; nor does a claim `sb` does not confirm. A `VAR=value` in front of `sb` is read; a wrapper the mod does not unwrap (`env`, `sudo`, `bash -c`), a `{ … }` group, an `if` block and a `$( … )` substitution are not, and fail closed — the holder's own claim still binds a session that has none. With none bound the pane lists the project's open issues to pick from.

## Needs

`sb` on the PATH. Substrate is read live through `sb … --json`, which forwards to the Substrate server (`sb remote`), never from a local `state.db`. sb runs in the session's folder when the server maps that checkout, else in your core checkout (setting *Substrate checkout*).
