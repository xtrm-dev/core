#!/usr/bin/env python3
"""Pointer check over the project-management pack (CORE-2923).

Usage: check_pointers.py [PACK_DIR]

Checks, over every .md, .py and .sh file of the pack (test files excluded):
  1. File pointers `references/x.md`, `scripts/x.py`, `hooks/x.py`, `../journal-search/SKILL.md` resolve to a file.
  2. Section pointers of the form `references/x.md` "Heading" or `references/x.md` §N resolve to a heading of that file.
  3. Doctrine ids `SKILL I<n>` / `SKILL D<n>` (and bare `I1`..`I7`, `D1`..`D10` after "SKILL") exist in SKILL.md.
  4. Bare file names, `README` without a path, and `docs/...` repository paths (must exist under the repository root): every `*.md` name that is not a full pack path must exist somewhere in the optional pack (any skill), or be written as a
     `docs/...` path of the core repository, or be on the EXTERNAL_MD list (files of other repositories).
  5. v1 rule ids ("rule 40", "SKILL.md rule 1", "rules 1, 52") appear only on a line or under a heading that says "v1", or in
     references/eval.md (retired, with a banner).
The v1 rule id check (5) also scans the sibling skills of the pack (board-audit, status-board-keeper, journal-search).
Exit 0 when nothing dangles, 1 otherwise.
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

DEFAULT_PACK = Path(".xtrm/skills/optional/project-management/project-management")
EXTERNAL = {"scripts/self-inject.sh"}  # belongs to the goal-prompt skill
EXTERNAL_MD = {"PLAN.md", "COORDINATOR-JOURNAL.md", "audit-pack-1019.md", "DEPLOY.md", "CLAUDE.md", "AGENTS.md", "SKILL.md", "README.md"}  # DEPLOY.md: the repo's own; SKILL.md: any skill; README.md: see BARE_DENY
EXAMPLE_PATHS = {"docs/product/PRD.md"}  # an example goal document of another project (setup.md)
BARE_DENY = {"README.md", "tooling.md", "rule-map.md", "role-prompts.md"}  # draft-only names: must never appear bare in the pack
REPO_PATH_RE = re.compile(r"(?<![\w/.-])(docs/[\w./-]*\w)")  # a core-repository path cited from the pack
BARE_MD_RE = re.compile(r"(?<![\w/.-])([\w-]+\.md)\b")
HISTORY_FILES = {"references/eval.md"}  # retired v1 file; carries v1 ids on purpose, with a banner
FILE_RE = re.compile(r"(?<![\w/.-])((?:\.\./journal-search/)?(?:references|scripts|hooks)/[\w.-]+\.(?:md|py|sh|json)|SKILL\.md)")
SECTION_RE = re.compile(r"`?((?:references|scripts)/[\w.-]+\.md|SKILL\.md)`?\s*(?:,\s*)?(?:\(|-|:|\s)*(?:section\s+)?[\"“]([^\"”]{3,80})[\"”]")
SYM_RE = re.compile(r"`?((?:references)/[\w.-]+\.md)`?\s*§\s*(\d+[a-z]?)")
ID_RE = re.compile(r"\bSKILL(?:\.md)?\s+(?:\"[^\"]*\"\s+)?((?:[ID]\d+)(?:\s*[,/]\s*(?:[ID]\d+))*)\b")
V1_RE = re.compile(r"\b[Rr]ules? \d{1,2}(?:\.\d)?\b|\brule-\d{1,2}\b")


def headings(path: Path) -> list[str]:
    out = []
    for line in path.read_text(encoding="utf-8").splitlines():
        m = re.match(r"^#{1,6}\s+(.*)$", line)
        if m:
            out.append(m.group(1).strip())
        m = re.match(r"^\s*(?:[-*]\s+)?\*\*([^*]{2,80})\*\*", line)
        if m:
            out.append(m.group(1).strip())
    return out


def main() -> int:
    pack = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_PACK
    pack = pack.resolve()
    errors: list[str] = []
    files = [p for p in pack.rglob("*") if p.is_file() and p.suffix in {".md", ".py", ".sh"} and not p.name.startswith("test_")]
    skill = (pack / "SKILL.md").read_text(encoding="utf-8")
    skill_ids = set(re.findall(r"\*\*((?:I[1-9]|D(?:10|[1-9]))) ", skill))
    heading_cache: dict[Path, list[str]] = {}
    repo_root = next((p for p in pack.parents if (p / ".git").exists() or (p / "docs").is_dir()), pack)
    md_names = {p.name for p in pack.parent.rglob("*.md")}

    for f in sorted(files):
        rel = f.relative_to(pack).as_posix()
        text = f.read_text(encoding="utf-8")
        heading = ""
        for i, line in enumerate(text.splitlines(), 1):
            if re.match(r"^#{1,6}\s", line):
                heading = line
            v1_context = "v1" in line.lower() or "v1" in heading.lower()
            for m in BARE_MD_RE.finditer(line):
                name = m.group(1)
                if name in BARE_DENY or (name not in EXTERNAL_MD and name not in md_names):
                    errors.append(f"{rel}:{i}: bare file name does not resolve in the pack: {name}")
            if re.search(r"\bREADME\b(?!\.md)", line):
                errors.append(f"{rel}:{i}: pointer to a README that is not in the pack")
            for m in REPO_PATH_RE.finditer(line):
                if m.group(1) not in EXAMPLE_PATHS and not (repo_root / m.group(1)).exists():
                    errors.append(f"{rel}:{i}: repository path does not exist: {m.group(1)}")
            for m in FILE_RE.finditer(line):
                ref = m.group(1)
                if "<" in ref or "*" in ref or ref in EXTERNAL:
                    continue
                target = (pack.parent / ref[3:]).resolve() if ref.startswith("../") else pack / ref
                if not target.exists():
                    errors.append(f"{rel}:{i}: file pointer does not resolve: {ref}")
            for m in SECTION_RE.finditer(line):
                ref, section = m.group(1), m.group(2).strip().rstrip(".")
                target = pack / ref
                if not target.exists():
                    continue
                heads = heading_cache.setdefault(target, headings(target))
                low = section.lower()
                if not any(low in h.lower() or h.lower() in low for h in heads):
                    errors.append(f"{rel}:{i}: section not found in {ref}: \"{section}\"")
            for m in ([] if v1_context else SYM_RE.finditer(line)):
                ref, num = m.group(1), m.group(2)
                target = pack / ref
                if not target.exists():
                    continue
                heads = heading_cache.setdefault(target, headings(target))
                if not any(re.match(rf"^{re.escape(num)}[.\s]", h) or re.match(rf"^§\s*{re.escape(num)}\b", h) for h in heads):
                    errors.append(f"{rel}:{i}: numbered section not found in {ref}: §{num}")
            for m in ID_RE.finditer(line):
                for ident in re.findall(r"[ID]\d+", m.group(1)):
                    if ident not in skill_ids:
                        errors.append(f"{rel}:{i}: SKILL id does not exist: {ident}")
            if rel not in HISTORY_FILES and not v1_context and V1_RE.search(line):
                errors.append(f"{rel}:{i}: v1 rule id outside a history file: {V1_RE.search(line).group(0)}")
    for sibling in sorted(d for d in pack.parent.iterdir() if d.is_dir() and d != pack):
        for f in sorted(sibling.rglob("*")):
            if not f.is_file() or f.suffix not in {".md", ".py", ".sh"} or f.name.startswith("test_") or "node_modules" in f.parts:
                continue
            files.append(f)
            for i, line in enumerate(f.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
                if V1_RE.search(line) and not re.search(r"\bv1\b", line, re.I):
                    errors.append(f"{f.relative_to(pack.parent).as_posix()}:{i}: v1 rule id outside a history file: {V1_RE.search(line).group(0)}")
    for e in errors:
        print(e)
    print(f"checked {len(files)} files, {len(errors)} problem(s)")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
