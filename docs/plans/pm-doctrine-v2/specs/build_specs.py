#!/usr/bin/env python3
"""Build the v2 manager, lead and worker role specs (CORE-2923).

Reads ../role-prompts.md (prompt.system blocks) and the current user specs, writes the three v2 specs next to this script.
Usage: build_specs.py [--source-dir ~/.specialists/user] [--out-dir <dir>]
The installed pack path under the current user's home (Path.home()) is embedded in the prompts and the files_to_watch list.
The script never writes into the source directory unless --out-dir points there; the coordinator deploys the output after merge.
"""
from __future__ import annotations

import argparse
import json
import re
from pathlib import Path

HERE = Path(__file__).resolve().parent
PACK = Path.home() / ".xtrm" / "skills" / "optional" / "project-management" / "project-management"
VERSION = "2.0.0"
UPDATED = "2026-12-18"

INLINE = {
    "coord-state-last": (
        "An interactive coordinator turn ends with the COORD-STATE block (NEXT_WAKE, NEXT_ACTION) as its last element. "
        "The per-turn handoff JSON applies to specialist-style run_complete turns only, not to the turns of this interactive role."
    ),
    "no-forbidden-commands": (
        "Never use sudo, rm -rf, env, printenv, cat .env, or docker inspect without a format. Never grep or find over / or $HOME. "
        "Never answer a Dangerous Command prompt. Never run docker prune."
    ),
    "tmux-reap-by-pane-id": "Never kill a tmux window (kill-window). Reap panes by pane id with kill-pane, and never your own pane.",
    "production-via-make-only": (
        "Change production only through make targets (DEPLOY.md), DRY first, inside the documented windows. Never pass --profile ingestor. "
        "Never push to master or stable. No QuestDB tick pruning."
    ),
    "jira-via-board-helper": (
        "Jira is written only by the board helper: comments through post-guard.py --mention-first, moves on the word of the owning lead "
        "or the manager. SHAs are pasted from gh or git output, never typed."
    ),
    "merge-memory-gate": (
        "A merge runs under the memory gate (PSI full avg10 <= 10 and MemAvailable >= 4 GB) checked in the same command, with "
        "--match-head-commit and the window lineage in the GO (SKILL I1, I2). Never run a full local test suite."
    ),
}
REFREAD = {
    "manager": "references/manager.md",
    "lead": "references/lead.md",
    "worker": "references/worker.md",
}
LEAD_COORD_NOTE = (
    " The operator doesn't interact with leads often, lead doesn't have to be verbose, in its turn end messages, "
    "the COORD-STATE block is enough."
)


def blocks(md: str) -> dict[str, str]:
    """Fenced ```markdown blocks keyed by the heading that precedes them."""
    out: dict[str, str] = {}
    heading = ""
    for m in re.finditer(r"^## ([^\n]+)$|^```markdown\n((?s:.*?))^```$", md, re.M):
        if m.group(1):
            heading = m.group(1).strip()
        else:
            out[heading] = m.group(2).rstrip("\n")
    return out


def rules(role: str) -> list[dict]:
    ids = [i for i in INLINE if not (i == "coord-state-last" and role == "worker")]
    out = []
    for i in ids:
        text = INLINE[i]
        if i == "coord-state-last" and role == "lead":
            text += LEAD_COORD_NOTE
        out.append({"id": i, "level": "error", "when": "always", "text": text})
    ref = REFREAD[role]
    out.append({
        "id": "refread-gate",
        "level": "error",
        "when": "always",
        "text": f"Read SKILL.md and {ref} in full at start and after every compaction, before any merge or launch. "
                "Verify every peer claim with one live read before it drives an action.",
    })
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--source-dir", default=str(Path.home() / ".specialists" / "user"))
    ap.add_argument("--out-dir", default=str(HERE))
    a = ap.parse_args()
    src, out, pack = Path(a.source_dir), Path(a.out_dir), str(PACK)
    md = blocks((HERE.parent / "role-prompts.md").read_text(encoding="utf-8"))
    section0 = md["Shared section 0 (all three)"]
    for role in ("manager", "lead", "worker"):
        d = json.loads((src / f"{role}.specialist.json").read_text(encoding="utf-8"))
        s = d["specialist"]
        prompt = md[role.capitalize()].replace("{section 0}", section0).replace("<pack>", pack)
        s["prompt"]["system"] = prompt + "\n"
        s["metadata"]["version"] = VERSION
        s["metadata"]["updated"] = UPDATED
        s["mandatory_rules"]["inline_rules"] = rules(role)
        if role == "worker":
            # CORE-2991 / SPECIALISTS-4542 (tooling.md T1, SKILL D2): the launcher
            # reads execution.model_by_scrutiny and picks by the Issue's SCRUTINY.
            # LOW/MEDIUM keep the role's flash model; HIGH/CRITICAL go to Sonnet.
            flash = s["execution"]["model"]
            s["execution"]["model_by_scrutiny"] = {
                "LOW": flash,
                "MEDIUM": flash,
                "HIGH": "anthropic/claude-sonnet-5-5",
                "CRITICAL": "anthropic/claude-sonnet-5-5",
            }
            s["metadata"]["description"] = (
                "Interactive project worker for xt claude|pi --role worker: one session per contract (same-scope follow-ups continue after "
                "/compact), reads references/worker.md at start, calls specialists when they add what its own loop cannot, closes its own "
                "issue when its contract grants closure, reports to the launching lead by exception."
            )
        else:
            files = s.get("validation", {}).get("files_to_watch", [])
            prod = f"{pack}/references/production.md"
            if prod not in files:
                files.insert(files.index(f"{pack}/references/launching.md"), prod)
        (out / f"{role}.specialist.json").write_text(json.dumps(d, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"wrote {out / (role + '.specialist.json')} ({len(prompt)} prompt chars)")


if __name__ == "__main__":
    main()
