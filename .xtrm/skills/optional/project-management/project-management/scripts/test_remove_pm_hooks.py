"""Tests for scripts/remove_pm_hooks.py: dry run by default, --apply removes only the replaced hooks and keeps a backup."""
import json
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import remove_pm_hooks  # noqa: E402

PACK = "python3 /p/project-management/hooks/"


def settings():
    return {"hooks": {
        "SessionStart": [{"matcher": "compact", "hooks": [{"type": "command", "command": PACK + "post_compact.py --mode compact"}]}],
        "PostToolUse": [{"matcher": "*", "hooks": [{"type": "command", "command": PACK + "checkpoint_warn.py"}]}],
        "Stop": [{"hooks": [{"type": "command", "command": PACK + "operator-questions.py --event stop"},
                            {"type": "command", "command": PACK + "promise-check.py --event stop"},
                            {"type": "command", "command": "node /mine/other-stop.mjs"}]}],
    }, "theme": "dark"}


def test_dry_run_changes_nothing(tmp_path, capsys):
    path = tmp_path / "settings.json"
    path.write_text(json.dumps(settings()))
    before = path.read_text()
    assert remove_pm_hooks.main([str(path)]) == 0
    assert path.read_text() == before
    out = capsys.readouterr().out
    assert "3 hook(s) would be removed" in out and "--apply" in out
    assert not list(tmp_path.glob("*.bak"))


def test_apply_removes_only_the_replaced_hooks_and_keeps_a_backup(tmp_path):
    path = tmp_path / "settings.json"
    path.write_text(json.dumps(settings()))
    assert remove_pm_hooks.main([str(path), "--apply"]) == 0
    got = json.loads(path.read_text())
    assert "PostToolUse" not in got["hooks"]
    assert got["hooks"]["Stop"][0]["hooks"] == [{"type": "command", "command": "node /mine/other-stop.mjs"}]
    assert got["hooks"]["SessionStart"] == settings()["hooks"]["SessionStart"]
    assert got["theme"] == "dark"
    assert len(list(tmp_path.glob("settings.json.*.bak"))) == 1


def test_missing_and_broken_files_are_skipped(tmp_path, capsys):
    broken = tmp_path / "broken.json"
    broken.write_text("{nope")
    assert remove_pm_hooks.main([str(tmp_path / "absent.json"), str(broken)]) == 0
    out = capsys.readouterr().out
    assert "not found, skipped" in out and "not valid JSON" in out
