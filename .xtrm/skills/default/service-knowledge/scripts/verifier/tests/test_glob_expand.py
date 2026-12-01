"""Territory glob expansion must not depend on the interpreter.

`Path.glob("source/**")` returned directories only on CPython 3.11 and files too on
3.13+ (gh-70303). On 3.11 the verifier built an EMPTY corpus and answered
"insufficient evidence" for a service whose sources exist — a wrong verdict with no
error. These tests pin the normalisation, so the regression cannot come back by way
of the interpreter the CI matrix still runs.
"""
from pathlib import Path

from verifier.glob_expand import expand_globs, normalize_glob


def test_trailing_doublestar_is_widened():
    assert normalize_glob("source/**") == "source/**/*"
    assert normalize_glob("source/**/") == "source/**/*"
    assert normalize_glob("**") == "**/*"


def test_non_doublestar_patterns_are_untouched():
    for pattern in ["source/*.py", "src/**/mod.py", "Dockerfile", "**/*.py"]:
        assert normalize_glob(pattern) == pattern


def test_files_under_a_trailing_doublestar_are_found(tmp_path: Path):
    (tmp_path / "source" / "config").mkdir(parents=True)
    (tmp_path / "source" / "main.py").write_text("x = 1\n", encoding="utf-8")
    (tmp_path / "source" / "config" / "settings.yaml").write_text("a: 1\n", encoding="utf-8")

    found = {p.relative_to(tmp_path).as_posix() for p in expand_globs(tmp_path, ["source/**"]) if p.is_file()}

    assert found == {"source/main.py", "source/config/settings.yaml"}


def test_expansion_is_deduplicated_across_overlapping_globs(tmp_path: Path):
    (tmp_path / "a.py").write_text("x = 1\n", encoding="utf-8")
    paths = expand_globs(tmp_path, ["*.py", "**", "**/*"])
    files = [p for p in paths if p.is_file()]
    assert len(files) == len(set(files)) == 1
