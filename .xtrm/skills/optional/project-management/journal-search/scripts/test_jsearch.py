"""Tests for jsearch (FTS5 journal search) against a small Substrate-shaped store. Run: python3 test_jsearch.py"""
import json
import os
import pathlib
import sqlite3
import subprocess
import sys
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent


def make_store(path, rows):
    db = sqlite3.connect(path)
    db.executescript(
        "CREATE TABLE projects(id TEXT, prefix TEXT);"
        "CREATE TABLE issues(id TEXT, project_id TEXT, human_number INTEGER, title TEXT);"
        "CREATE TABLE issue_journal(id TEXT, issue_id TEXT, sequence INTEGER, kind TEXT, participant_id TEXT, created_at INTEGER,"
        " semantic_json TEXT, result_json TEXT, mechanical_json TEXT, refs_json TEXT);"
        "INSERT INTO projects VALUES ('p1','PROJ');"
        "INSERT INTO issues VALUES ('i1','p1',120,'Rollout of the parser');")
    for seq, kind, who, ts, summary in rows:
        db.execute("INSERT INTO issue_journal VALUES (?,'i1',?,?,?,?,?,NULL,NULL,NULL)",
                   (f"jrn_{seq}", seq, kind, who, ts, json.dumps({"summary": summary})))
    db.commit()
    db.close()


class Search(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.tmp.name)
        self.store = self.root / "state.db"
        make_store(self.store, [
            (1, "decision", "alpha-lead", 1_790_000_000_000, "The operator approved the rollback window for Friday"),
            (2, "finding", "worker-a", 1_790_000_100_000, "Parser drops rows with an empty symbol"),
        ])
        self.env = {**os.environ, "SUBSTRATE_DB": str(self.store), "XDG_CACHE_HOME": str(self.root / "cache")}

    def tearDown(self):
        self.tmp.cleanup()

    def run_js(self, *args):
        r = subprocess.run([sys.executable, str(HERE / "jsearch.py"), *args], env=self.env, capture_output=True,
                           text=True, check=False)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout

    def test_finds_by_words_and_filters(self):
        out = self.run_js("rollback operator")
        self.assertIn("PROJ-120 seq1 decision", out)
        self.assertIn("[rollback]", out)
        self.assertNotIn("seq2", self.run_js("rollback", "-k", "finding"))
        self.assertIn("seq2", self.run_js("parser", "-w", "worker"))

    def test_hyphenated_query_is_retried_as_phrases(self):
        out = self.run_js("empty-symbol")
        self.assertIn("query read as", out)

    def test_index_is_incremental_and_source_untouched(self):
        self.assertIn("+2 entries", self.run_js())
        db = sqlite3.connect(self.store)
        db.execute("INSERT INTO issue_journal VALUES ('jrn_3','i1',3,'result','worker-a',1790000200000,?,NULL,NULL,NULL)",
                   (json.dumps({"summary": "Parser fix merged"}),))
        db.commit()
        db.close()
        self.assertIn("+1 entries, total 3", self.run_js())
        self.assertTrue((self.root / "cache" / "journal-search").is_dir())

    def test_entries_sharing_the_last_millisecond_are_not_lost(self):
        self.run_js()
        db = sqlite3.connect(self.store)  # a late entry with the same timestamp as the newest indexed one
        db.execute("INSERT INTO issue_journal VALUES ('jrn_9','i1',9,'note','worker-b',1790000100000,?,NULL,NULL,NULL)",
                   (json.dumps({"summary": "Same millisecond entry about zebras"}),))
        db.commit()
        db.close()
        self.assertIn("+1 entries, total 3", self.run_js())
        self.assertIn("seq9", self.run_js("zebras"))
        self.assertIn("+0 entries, total 3", self.run_js())

    def test_missing_store_is_a_clean_error(self):
        self.env["SUBSTRATE_DB"] = str(self.root / "none.db")
        r = subprocess.run([sys.executable, str(HERE / "jsearch.py")], env=self.env, capture_output=True, text=True,
                           check=False)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("no Substrate store", r.stderr)
        self.assertNotIn("Traceback", r.stderr)

    def test_source_is_opened_read_only(self):
        self.store.chmod(0o444)
        self.assertIn("PROJ-120", self.run_js("parser"))


class RemoteSnapshot(unittest.TestCase):
    """A remote-configured host keeps ~/.xtrm/state.db as a stale local copy.

    Searching it answers "no hits" for entries that exist, and an empty result reads as
    "nothing was recorded". The search must refuse instead of answering.
    """

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.tmp.name)
        self.home = self.root / "home"
        (self.home / ".xtrm" / "config").mkdir(parents=True)
        self.store = self.home / ".xtrm" / "state.db"
        make_store(self.store, [(1, "finding", "alpha", 1_790_000_000_000, "Drift was silent")])
        self.script = HERE / "jsearch.py"

    def run_search(self, *extra, remote=True, env_home=True):
        cfg = {"remote": "ssh:server"} if remote else {"remote": None}
        (self.home / ".xtrm" / "config" / "substrate.json").write_text(json.dumps(cfg), encoding="utf-8")
        env = {k: v for k, v in os.environ.items() if k != "SUBSTRATE_DB"}
        env["XDG_CACHE_HOME"] = str(self.root / "cache")
        if env_home:
            env["HOME"] = str(self.home)
        return subprocess.run([sys.executable, str(self.script), "Drift", *extra],
                              capture_output=True, text=True, env=env, check=False)

    def test_refuses_a_snapshot_when_a_remote_is_configured(self):
        proc = self.run_search()
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("local snapshot", proc.stderr)
        self.assertIn("ssh:server", proc.stderr)
        self.assertIn("--allow-stale", proc.stderr)
        self.assertEqual(proc.stdout, "")

    def test_allow_stale_searches_it_but_warns(self):
        proc = self.run_search("--allow-stale")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("PROJ-120 seq1 finding", proc.stdout)
        self.assertIn("1 hit(s)", proc.stdout)
        self.assertIn("--allow-stale given", proc.stderr)

    def test_a_local_store_is_not_blocked(self):
        proc = self.run_search(remote=False)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("PROJ-120 seq1 finding", proc.stdout)
        self.assertIn("1 hit(s)", proc.stdout)

    def test_an_explicit_substrate_db_is_never_blocked(self):
        env = {**os.environ, "SUBSTRATE_DB": str(self.store), "XDG_CACHE_HOME": str(self.root / "cache")}
        (self.home / ".xtrm" / "config" / "substrate.json").write_text(json.dumps({"remote": "ssh:server"}), encoding="utf-8")
        proc = subprocess.run([sys.executable, str(self.script), "Drift"],
                              capture_output=True, text=True, env=env, check=False)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("PROJ-120 seq1 finding", proc.stdout)
        self.assertIn("1 hit(s)", proc.stdout)


if __name__ == "__main__":
    unittest.main()
