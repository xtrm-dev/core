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


def test_lookalike_hooks_are_kept(tmp_path):
    path = tmp_path / "settings.json"
    data = {"hooks": {"Stop": [{"hooks": [
        {"type": "command", "command": "node /x/operator-questions.py.bak"},
        {"type": "command", "command": "python3 /mine/my-promise-check.py"},
        {"type": "command", "command": PACK + "promise-check.py --event stop"},
    ]}]}}
    path.write_text(json.dumps(data))
    assert remove_pm_hooks.main([str(path), "--apply"]) == 0
    kept = [h["command"] for h in json.loads(path.read_text())["hooks"]["Stop"][0]["hooks"]]
    assert kept == ["node /x/operator-questions.py.bak", "python3 /mine/my-promise-check.py"]


def test_apply_keeps_the_mode_and_writes_through_a_symlink(tmp_path):
    real = tmp_path / "dotfiles" / "settings.json"
    real.parent.mkdir()
    real.write_text(json.dumps(settings()))
    real.chmod(0o600)
    link = tmp_path / "settings.json"
    link.symlink_to(real)
    assert remove_pm_hooks.main([str(link), "--apply"]) == 0
    assert link.is_symlink()
    assert (real.stat().st_mode & 0o777) == 0o600
    assert "PostToolUse" not in json.loads(real.read_text())["hooks"]


def test_non_object_settings_and_unknown_options(tmp_path, capsys):
    path = tmp_path / "settings.json"
    path.write_text("[]")
    other = tmp_path / "other.json"
    other.write_text(json.dumps(settings()))
    assert remove_pm_hooks.main([str(path), str(other)]) == 0
    out = capsys.readouterr().out
    assert "not a settings object, skipped" in out and "3 hook(s) would be removed" in out
    assert remove_pm_hooks.main([str(other), "--aply"]) == 2
