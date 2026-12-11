"""Version-stable territory glob expansion (stdlib only, no package side effects).

`Path.glob("src/**")` matches directories only on CPython 3.11 and directories plus
files on 3.13+ (gh-70303), so the same territory produced an EMPTY corpus on the
oldest interpreter CI runs. The verifier then answered "insufficient evidence" for a
service whose sources exist — a wrong verdict with no error, which is the worst
failure shape available to an evidence gate.

A trailing "**" means "everything under here". Normalise it to "**/*" before
expanding, and every supported interpreter agrees.
"""
from __future__ import annotations

from pathlib import Path


def normalize_glob(pattern: str) -> str:
    """Return `pattern` with a trailing `**` widened to `**/*`."""
    stripped = pattern.rstrip("/")
    if not stripped:
        return pattern
    if stripped == "**":
        return "**/*"
    if stripped.endswith("/**"):
        return f"{stripped}/*"
    return pattern


def expand_globs(base_dir: Path, globs: list[str]) -> list[Path]:
    """Expand territory globs against `base_dir`, deterministically and deduplicated.

    Callers still filter for files and keep their own `seen` sets where ordering
    matters; this only guarantees that the same territory yields the same paths on
    every interpreter.
    """
    paths: list[Path] = []
    seen: set[Path] = set()
    for pattern in globs:
        for path in sorted(base_dir.glob(normalize_glob(pattern))):
            if path in seen:
                continue
            seen.add(path)
            paths.append(path)
    return paths
