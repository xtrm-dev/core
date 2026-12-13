#!/usr/bin/env python3
"""Tool cards: the one source of "which tools you use, when, and how" for each pack role.

Read by pm_session.py (show, tools) and the post-compact hook, so the cards never
diverge. A card is one line: the tool, when to use it, the command. A project adds its own lines with the setting
tool_cards_extra ({role or "all": [line]}); the pack holds no instance data.

  pm_tools.py [role]      print the cards for a role (default: this session's role)
"""
from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import pm_config  # noqa: E402

_root = str(pm_config.PACK_ROOT)
_home = os.path.expanduser("~")
PACK = "~" + _root[len(_home):] if _root.startswith(_home + os.sep) else _root  # the real pack path, ready to copy

COMMON = [
    "journal-search: before you ask a peer what was decided, reported or handed off -> read its flags with --help, never "
    f"assume them ({PACK}/journal-search/scripts/jsearch.py --help; the official journal-search command replaces this script "
    "and keeps the rule), then search; a hit is a pointer: open it with sb journal show, re-check it live",
    "service-knowledge (tools first): before source reading call knowledge_evidence_for_files, before grep call knowledge_search; "
    "when stale call knowledge_status, after recent changes call knowledge_drift; CLI fallback: service-knowledge index query \"<text>\"; after a service change use service-knowledge drift",
    "sb help <group>: before a sb verb you have not used this session",
]
SPECIALISTS = (
    "specialists: roles you call when they add what your own loop cannot (a fresh context, parallel work, an independent check, different permissions; SKILL D1) -> specialist_list, specialist_dispatch "
    "{specialist, issue_ref}; give a kept-alive one its next issue with specialist_reply; stop it with specialist_stop_activation "
    "when its role has no queued work"
)
CARDS = {
    "manager": [
        "lead journals: each cycle (about hourly; a blocker addressed to you is answered when it arrives) -> sb journal since <ref> <seq>; "
        "one batched message per lead carries your rulings (SKILL D4)",
        f"route_target.py: address peers by role -> python3 {PACK}/project-management/scripts/route_target.py --team",
        "pm_question.py: a question for the operator -> pm_question.py add --ref <ref> --q <text> --rec <text>",
        "pm_park.py: memory relief -> stop idle specialists first, then park waiting leads; pm_park.py list shows what is parked "
        "and its wake (references/continuity.md, \"Park and wake\")",
        SPECIALISTS,
    ],
    "lead": [
        "decide and journal: a decision, merge or status goes to your journal (decision, result); message the manager only "
        "when it must act or decide soon (SKILL D4)",
        SPECIALISTS + "; keep one pr-reviewer per PR family: every new head and every PARTIAL fix goes to the same reviewer as a delta review (SKILL D5)",
        "merge: your master-only PRs after the review at the exact head, gh pr merge --match-head-commit <sha> with the memory gate (SKILL I2, D6)",
        "route_target.py --team: another lead's session name for a cross-workstream question",
        "pm_park.py park: next step over ~2 h away -> tell the manager, hand off, then pm_park.py park <name> --ref <ref> "
        "--role lead (--at <UTC> | --check '<cmd>' --deadline <UTC>) --self --manager-told (references/continuity.md, \"Park and wake\")",
    ],
    "worker": [
        "your contract: sb issue show <ref>; journal each milestone; close with a result (SKILL D3)",
        "checks named in your VALIDATION: run them and put any activation ids in your result; work in your own loop otherwise (SKILL D1, D3)",
    ],
    "board_helper": [
        "post-guard.py: every Jira comment -> post-guard.py <KEY> <file> --run <WORD> [--mention-first]",
        "route-forward.py --to <name>: deliver a routed operator decision; route-backlog.py shows what is undelivered",
    ],
}


def cards(role: str) -> list[str]:
    """The cards for a role: its own, the common ones, then the project's tool_cards_extra for the role and for all."""
    out = list(CARDS.get(role, [])) + list(COMMON)
    try:
        extra = pm_config.get_data("PM_TOOL_CARDS_EXTRA", {}) or {}
    except (SystemExit, ValueError, TypeError):  # a broken setting never hides the pack's cards
        extra = {}
    if isinstance(extra, dict):
        for key in (role, "all"):
            val = extra.get(key) or []
            if isinstance(val, str):
                out.append(val)
            elif isinstance(val, list):
                out += [str(v) for v in val if isinstance(v, (str, int, float))]
    return out


def block(role: str) -> list[str]:
    return [f"TOOLS ({role}): use them; each line says when"] + [f"  - {c}" for c in cards(role)]


def main(argv: list[str]) -> int:
    if argv:
        role = argv[0]
    else:
        import pm_role
        role = pm_role.current()
    print("\n".join(block(role)))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
