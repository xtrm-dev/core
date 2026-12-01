"""The verifier must import in BOTH layouts it ships in.

`python -m verifier` (scripts/ on sys.path) is what the tests exercise, and `conftest.py`
puts `scripts/` on the path, which HIDES the other one. The documented invocation is
`python3 -m service_knowledge.scripts.verifier …` (SKILL.md, references/creating.md,
references/updating.md), where the package is imported as `service_knowledge.scripts.verifier`
and `scripts/` is NOT on sys.path. A top-level import of a sibling helper broke exactly that
form; this test runs the real subprocess so the hidden layout cannot regress silently.
"""
import os
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPTS_DIR = Path(__file__).resolve().parents[2]


def test_documented_packaged_invocation_starts(tmp_path: Path):
    """`python -m service_knowledge.scripts.verifier --help` resolves its imports."""
    pkg = tmp_path / "service_knowledge"
    pkg.mkdir()
    (pkg / "__init__.py").write_text("", encoding="utf-8")
    try:
        (pkg / "scripts").symlink_to(SCRIPTS_DIR, target_is_directory=True)
    except (OSError, NotImplementedError):
        pytest.skip("symlinks unavailable on this filesystem")

    env = {**os.environ, "PYTHONPATH": str(tmp_path)}
    proc = subprocess.run(
        [sys.executable, "-m", "service_knowledge.scripts.verifier", "--help"],
        cwd=str(tmp_path),
        capture_output=True,
        text=True,
        check=False,
        env=env,
        timeout=120,
    )

    assert proc.returncode == 0, proc.stderr
    assert "--gate-mode" in proc.stdout


def test_second_form_still_works(tmp_path: Path):
    """`python -m verifier` from the scripts directory keeps working."""
    proc = subprocess.run(
        [sys.executable, "-m", "verifier", "--help"],
        cwd=str(SCRIPTS_DIR),
        capture_output=True,
        text=True,
        check=False,
        timeout=120,
    )
    assert proc.returncode == 0, proc.stderr
