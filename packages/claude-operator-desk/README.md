# operator-desk

Questions waiting on the operator and promises made to them, shown above the prompt and in a pane, with reminders to the agent that ride on the next prompt instead of costing a turn. A Claude Code port of the project-management pack's `operator-questions.py` and `promise-check.py` (CORE-2877).

## What you see

- **Above the prompt** (only when something is open): `1 question waiting on you · oldest 3h 10m · 18:00Z in 2h 05m`. Click it to open the pane.
- **The pane** (`/desk`): the session's role, its bound issue and the turns since your last reply. Under it:
  - **Waiting on you:** each question with its issue, age, recommendation and board status, an answer field, and Dismiss.
  - **Promises:** each with its due time or event, and whether a timer and a journal entry keep it, plus Remind agent and Dismiss.

Answering a question from the pane does two things: it closes a filed question with `pm_question.py close`, and it sends your answer to the agent as your message.

## What counts

- **Questions:** Substrate `blocker` entries marked `for: operator` with no later `decision` that names them, on the session's bound issue and the *Question issues* setting. Also questions the agent asks you in chat, found by the same patterns as `operator-questions.py`; those clear when you reply.
- **Promises:** "I will … at 18:00Z / after X / tomorrow" sentences, found by the same patterns as `promise-check.py`. One is kept by a later `CronCreate` call or by a later journal entry that names its time or event.

Both detectors are tested against the Python hooks' own fixtures, and their ids are the ones `pm_question.py` files.

## Reminders

They go only to the roles in *Roles reminded* (default `manager,lead`, from `pm_role.py`). The reminder text names the exact `pm_question.py` command and the board-helper Jira hand-off, as the Python hook does.

| Setting | Default |
| --- | --- |
| Question reminder after | 5 turns without your reply |
| Promise reminder after | 5 turns; the Python hook needed 15 because each reminder cost a turn |

The mod tells your prompts from injected ones by the engine's prompt origin, plus the Python hook's prefix list for text typed into a pane. A question's board row counts as current when the session saw `pm_question.py add` or `refresh` for it, or when its blocker was filed within the window. The mod doesn't read the here.now board itself.

## When the agent clears an item

The reminders give each item's id. The agent calls `mcp__operator-desk__resolve` with that id, an outcome and a one-line reason when it can vouch for the item:
- a promise: `kept`, `dropped`, or `not_a_promise` when the sentence was never a commitment;
- a question taken from chat: `not_a_question`.

An operator blocker filed in the journal is refused: only your answer closes it. Each cleared item is listed under *Cleared by the agent* in the pane, with the reason and an **Undo** button that puts it back.

## Needs

`sb` on the PATH. Substrate is read live through `sb … --json`, which forwards to the Substrate server (`sb remote`), never from a local `state.db`. sb runs in the session's folder when the server maps that checkout, else in your core checkout (setting *Substrate checkout*).

`python3` and the project-management pack at `~/.xtrm/skills/optional/project-management/project-management` (setting *project-management pack*), for `pm_role.py` and `pm_question.py`.
