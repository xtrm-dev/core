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
        cfg = ({"remote": "ssh:server", "remoteSb": "/opt/sb",
                "checkouts": {"c": {"projectId": "prj_demo"}}}
               if remote else {"checkouts": {}})
        (self.home / ".xtrm" / "config" / "substrate.json").write_text(json.dumps(cfg), encoding="utf-8")
        bindir = self.root / "bin"
        bindir.mkdir(exist_ok=True)
        fake = bindir / "ssh"
        self.log = self.root / "ssh.log"
        fake.write_text(
            "#!/usr/bin/env python3\n"
            "import json, os, sys\n"
            "with open(os.environ[\"FAKE_SSH_LOG\"], \"a\") as f: f.write(\" \".join(sys.argv[1:]) + chr(10))\n"
            "sys.stdout.write(json.dumps({'ok': True, 'data': {'entries': [], 'nextCursor': None}}))\n",
            encoding="utf-8")
        fake.chmod(0o755)
        env = {k: v for k, v in os.environ.items() if k != "SUBSTRATE_DB"}
        env["XDG_CACHE_HOME"] = str(self.root / "cache")
        env["PATH"] = f"{bindir}:{os.environ['PATH']}"
        env["FAKE_SSH_LOG"] = str(self.log)
        if env_home:
            env["HOME"] = str(self.home)
        return subprocess.run([sys.executable, str(self.script), "Drift", *extra],
                              capture_output=True, text=True, env=env, check=False)

    def test_a_remote_configuration_is_read_live_not_from_the_snapshot(self):
        """Proves the remote path ran, not merely that nothing complained.

        The fixture snapshot holds an entry matching the query, so "rc == 0 and no warning"
        would also hold if the code silently fell back to it — the fake ssh log is the only
        evidence that distinguishes the two.
        """
        proc = self.run_search()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertNotIn("local snapshot", proc.stderr)
        self.assertTrue(self.log.exists(), "no ssh call: the snapshot was used silently")
        self.assertIn("journal feed", self.log.read_text(encoding="utf-8"))
        self.assertNotIn("PROJ-120 seq1 finding", proc.stdout,
                         "a snapshot entry must not appear when the remote was read")

    def test_allow_stale_searches_the_snapshot_and_says_so(self):
        proc = self.run_search("--allow-stale")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("PROJ-120 seq1 finding", proc.stdout)
        self.assertIn("local snapshot", proc.stderr)

    def test_a_local_store_is_not_blocked(self):
        proc = self.run_search(remote=False)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("PROJ-120 seq1 finding", proc.stdout)
        self.assertIn("1 hit(s)", proc.stdout)

    def test_an_explicit_substrate_db_is_never_blocked(self):
        # HOME must be the fixture's, or the script reads the developer's real config and
        # the test cannot fail for the reason its name gives.
        env = {k: v for k, v in os.environ.items() if k != "SUBSTRATE_DB"}
        env.update({"SUBSTRATE_DB": str(self.store), "HOME": str(self.home),
                    "XDG_CACHE_HOME": str(self.root / "cache")})
        (self.home / ".xtrm" / "config" / "substrate.json").write_text(
            json.dumps({"remote": "ssh:nowhere", "remoteSb": "/opt/sb",
                        "checkouts": {"c": {"projectId": "prj_demo"}}}), encoding="utf-8")
        proc = subprocess.run([sys.executable, str(self.script), "Drift"],
                              capture_output=True, text=True, env=env, check=False)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("PROJ-120 seq1 finding", proc.stdout)
        self.assertIn("1 hit(s)", proc.stdout)
        self.assertIn("searching the local snapshot", proc.stderr,
                      "a forced store must still name the remote it bypassed")
        self.assertIn(str(self.store), proc.stderr)
        self.assertIn("ssh:nowhere", proc.stderr, "the note names the declared remote")


class RemoteFeed(unittest.TestCase):
    """A remote-configured host must be searched through the live store over ssh.

    `sb` is a thin ssh wrapper there, and `sb journal feed` is project-scoped and
    cursor-paginated — the same call the search makes. `ssh` is faked on PATH so the
    test asserts the argv the tool builds, not a live server.
    """

    FAKE_SSH = """#!/usr/bin/env python3
import json, os, sys
argv = sys.argv[1:]
with open(os.environ["FAKE_SSH_LOG"], "a") as log:
    log.write(" ".join(argv) + chr(10))
entries = json.loads(os.environ["FAKE_SSH_ENTRIES"])
if "--before" in argv:
    entries = []
next_cursor = "cursor-1" if entries else None
sys.stdout.write(json.dumps({"schema": "substrate-cli/v1", "ok": True,
                             "data": {"entries": entries, "nextCursor": next_cursor}}))
"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.tmp.name)
        home = self.root / "home"
        (home / ".xtrm" / "config").mkdir(parents=True)
        (home / ".xtrm" / "config" / "substrate.json").write_text(json.dumps({
            "remote": "ssh:server",
            "remoteSb": "/opt/sb",
            "checkouts": {"c": {"projectId": "prj_demo"}},
        }), encoding="utf-8")
        bindir = self.root / "bin"
        bindir.mkdir()
        fake = bindir / "ssh"
        fake.write_text(self.FAKE_SSH, encoding="utf-8")
        fake.chmod(0o755)
        self.log = self.root / "ssh.log"
        self.entries = [{
            "issueRef": "DEMO-7", "id": "jrn_1", "sequence": 3, "kind": "finding",
            "participantId": "alpha-lead", "createdAt": 1_790_000_000_000,
            "semantic": {"summary": "The rollback window was approved by the operator"},
        }]
        self.env = {k: v for k, v in os.environ.items() if k != "SUBSTRATE_DB"}
        self.env.update({
            "HOME": str(home),
            "PATH": f"{bindir}:{os.environ['PATH']}",
            "XDG_CACHE_HOME": str(self.root / "cache"),
            "FAKE_SSH_LOG": str(self.log),
            "FAKE_SSH_ENTRIES": json.dumps(self.entries),
        })
        self.script = HERE / "jsearch.py"

    def run_search(self, *extra):
        return subprocess.run([sys.executable, str(self.script), "rollback", *extra],
                              capture_output=True, text=True, env=self.env, check=False)

    def test_remote_is_read_over_ssh_and_indexed(self):
        proc = self.run_search()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("DEMO-7 seq3 finding", proc.stdout)
        calls = self.log.read_text(encoding="utf-8").strip().splitlines()
        self.assertTrue(calls, "no ssh call was made")
        self.assertIn("server /opt/sb journal feed --project prj_demo", calls[0])
        self.assertNotIn("--since", calls[0], "a first sync must not filter by time")

    def test_a_second_sync_resumes_from_the_last_timestamp(self):
        first = self.run_search()
        self.assertEqual(first.returncode, 0, first.stderr)
        second = self.run_search()
        self.assertEqual(second.returncode, 0, second.stderr)
        calls = self.log.read_text(encoding="utf-8").strip().splitlines()
        self.assertGreaterEqual(len(calls), 2)
        self.assertTrue(any("--since" in c for c in calls),
                        f"an incremental sync must ask only for new entries, saw: {calls}")
        self.assertIn("0 new", second.stdout, "a re-read boundary entry must not be duplicated")

    def test_remote_mode_is_not_blocked_by_the_snapshot_guard(self):
        proc = self.run_search()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertNotIn("local snapshot", proc.stderr + proc.stdout)

    def test_allow_stale_still_selects_the_local_snapshot(self):
        store = self.root / "home" / ".xtrm" / "state.db"
        make_store(store, [(1, "finding", "alpha", 1_790_000_000_000, "Snapshot-only finding")])
        proc = self.run_search("--allow-stale")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertFalse(self.log.exists(), "no ssh call may happen when the snapshot is chosen")


class RemoteFailures(unittest.TestCase):
    """A remote that fails must be loud: an outage must never read as "no hits".

    The reviewer mutated both failure branches to a silent `return` and the suite stayed
    green, which is the inversion this class removes.
    """

    def build(self, exit_code, stdout, stderr=""):
        root = pathlib.Path(self.tmp.name)
        home = root / "home"
        (home / ".xtrm" / "config").mkdir(parents=True, exist_ok=True)
        (home / ".xtrm" / "config" / "substrate.json").write_text(json.dumps({
            "remote": "ssh:server", "remoteSb": "/opt/sb",
            "checkouts": {"c": {"projectId": "prj_demo"}},
        }), encoding="utf-8")
        bindir = root / "bin"
        bindir.mkdir(exist_ok=True)
        fake = bindir / "ssh"
        fake.write_text(
            "#!/usr/bin/env python3\n"
            f"import sys\n"
            f"sys.stderr.write({stderr!r})\n"
            f"sys.stdout.write({stdout!r})\n"
            f"sys.exit({exit_code})\n",
            encoding="utf-8")
        fake.chmod(0o755)
        env = {k: v for k, v in os.environ.items() if k != "SUBSTRATE_DB"}
        env.update({"HOME": str(home), "PATH": f"{bindir}:{os.environ['PATH']}",
                    "XDG_CACHE_HOME": str(root / "cache")})
        return subprocess.run([sys.executable, str(HERE / "jsearch.py"), "anything"],
                              capture_output=True, text=True, env=env, check=False)

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()

    def test_a_failing_ssh_exits_non_zero_and_names_the_target(self):
        proc = self.build(3, "", "Permission denied (publickey).")
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("remote feed failed", proc.stderr)
        self.assertIn("server", proc.stderr)

    def test_unreadable_json_exits_non_zero(self):
        proc = self.build(0, "not json at all")
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("unreadable JSON", proc.stderr)

    def test_a_broken_remote_config_refuses_instead_of_using_the_snapshot(self):
        root = pathlib.Path(self.tmp.name)
        home = root / "home"
        (home / ".xtrm" / "config").mkdir(parents=True, exist_ok=True)
        (home / ".xtrm" / "config" / "substrate.json").write_text('{"remote": ', encoding="utf-8")
        env = {k: v for k, v in os.environ.items() if k != "SUBSTRATE_DB"}
        env.update({"HOME": str(home), "XDG_CACHE_HOME": str(root / "cache")})
        proc = subprocess.run([sys.executable, str(HERE / "jsearch.py"), "anything"],
                              capture_output=True, text=True, env=env, check=False)
        self.assertNotEqual(proc.returncode, 0, "a broken remote config must not fall back")
        self.assertIn("unreadable", proc.stderr.lower() + proc.stdout.lower())

    def test_a_remote_without_a_project_ids_refuses(self):
        root = pathlib.Path(self.tmp.name)
        home = root / "home"
        (home / ".xtrm" / "config").mkdir(parents=True, exist_ok=True)
        (home / ".xtrm" / "config" / "substrate.json").write_text(
            json.dumps({"remote": "ssh:server"}), encoding="utf-8")
        env = {k: v for k, v in os.environ.items() if k != "SUBSTRATE_DB"}
        env.update({"HOME": str(home), "XDG_CACHE_HOME": str(root / "cache")})
        proc = subprocess.run([sys.executable, str(HERE / "jsearch.py"), "anything"],
                              capture_output=True, text=True, env=env, check=False)
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("projectId", proc.stderr)


class RemoteSelection(unittest.TestCase):
    """Which store is chosen must follow sb's own precedence, not one config file.

    `sbRemoteModeFrom` (core cli/src/core/gh-pr-link.ts) reads: an explicit local store wins,
    then SUBSTRATE_REMOTE, then the remote key of SUBSTRATE_REMOTE_CONFIG or substrate.json.
    A host configured only through the environment must not be answered from the snapshot.
    """

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.tmp.name)
        self.home = self.root / "home"
        (self.home / ".xtrm").mkdir(parents=True)
        self.bindir = self.root / "bin"
        self.bindir.mkdir()
        self.log = self.root / "ssh.log"
        fake = self.bindir / "ssh"
        fake.write_text(
            "#!/usr/bin/env python3\n"
            "import json, os, sys\n"
            "with open(os.environ['FAKE_SSH_LOG'], 'a') as f: f.write(' '.join(sys.argv[1:]) + chr(10))\n"
            "sys.stdout.write(json.dumps({'ok': True, 'data': {'entries': [{'issueRef': 'ENV-1',"
            " 'id': 'jrn_env', 'sequence': 1, 'kind': 'finding', 'participantId': 'alpha',"
            " 'createdAt': 1790000000000, 'semantic': {'summary': 'env selected the remote'}}],"
            " 'nextCursor': None}}))\n",
            encoding="utf-8")
        fake.chmod(0o755)
        make_store(self.home / ".xtrm" / "state.db",
                   [(1, "finding", "snap", 1790000000000, "snapshot only entry")])

    def env(self, **extra):
        e = {k: v for k, v in os.environ.items()
             if k not in {"SUBSTRATE_DB", "SUBSTRATE_LOCAL_DB", "SUBSTRATE_REMOTE",
                          "SUBSTRATE_REMOTE_CONFIG"}}
        e.update({"HOME": str(self.home), "PATH": f"{self.bindir}:{os.environ['PATH']}",
                  "XDG_CACHE_HOME": str(self.root / "cache"), "FAKE_SSH_LOG": str(self.log)})
        e.update(extra)
        return e

    def run_search(self, **extra):
        project = extra.pop("JSEARCH_PROJECT", None)
        argv = [sys.executable, str(HERE / "jsearch.py"), "env"]
        if project:
            argv += ["--project", project]
        return subprocess.run(argv, capture_output=True, text=True,
                              env=self.env(**extra), check=False)

    def write_config(self, body):
        path = self.root / "alt-substrate.json"
        path.write_text(json.dumps(body), encoding="utf-8")
        return path

    def test_substrate_remote_alone_selects_the_remote(self):
        # With no config file there are no checkouts to enumerate, so the project is named
        # explicitly — the same requirement sb's env-only mode has to satisfy somehow.
        proc = self.run_search(SUBSTRATE_REMOTE="ssh:server", JSEARCH_PROJECT="prj_env")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue(self.log.exists(), "SUBSTRATE_REMOTE must reach the remote")
        self.assertIn("journal feed", self.log.read_text(encoding="utf-8"))
        self.assertNotIn("snapshot only entry", proc.stdout)

    def test_substrate_remote_config_names_the_file(self):
        cfg = self.write_config({"remote": "ssh:server", "remoteSb": "/opt/sb",
                                 "checkouts": {"c": {"projectId": "prj_env"}}})
        proc = self.run_search(SUBSTRATE_REMOTE_CONFIG=str(cfg))
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("--project prj_env", self.log.read_text(encoding="utf-8"))

    def test_an_explicit_local_store_beats_the_remote(self):
        local = self.home / ".xtrm" / "state.db"
        proc = self.run_search(SUBSTRATE_REMOTE="ssh:server", SUBSTRATE_LOCAL_DB=str(local))
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertFalse(self.log.exists(), "an explicit local store must win")

    def test_a_null_remote_fails_closed_instead_of_using_the_snapshot(self):
        cfg = self.write_config({"remote": None})
        proc = self.run_search(SUBSTRATE_REMOTE_CONFIG=str(cfg))
        self.assertNotEqual(proc.returncode, 0, "an explicit null remote must not be read as local")
        self.assertIn("non-empty string", proc.stderr + proc.stdout)

    def test_a_non_ssh_remote_fails_closed(self):
        cfg = self.write_config({"remote": "http://example.test"})
        proc = self.run_search(SUBSTRATE_REMOTE_CONFIG=str(cfg))
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("ssh:", proc.stderr + proc.stdout)


class RemoteDedupe(unittest.TestCase):
    """A page that repeats an entry id must index it once.

    `--before` is exclusive today, so the duplicate is latent rather than live — which is
    exactly why it needs an assertion: a future paging change would silently double rows and
    inflate the `+N new` line.
    """

    def test_a_repeated_id_in_one_page_is_indexed_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            home = root / "home"
            (home / ".xtrm" / "config").mkdir(parents=True)
            (home / ".xtrm" / "config" / "substrate.json").write_text(json.dumps({
                "remote": "ssh:server", "remoteSb": "/opt/sb",
                "checkouts": {"c": {"projectId": "prj_demo"}},
            }), encoding="utf-8")
            entry = {"issueRef": "DUP-1", "id": "jrn_same", "sequence": 1, "kind": "note",
                     "participantId": "alpha", "createdAt": 1790000000000,
                     "semantic": {"summary": "appears twice in one page"}}
            bindir = root / "bin"
            bindir.mkdir()
            fake = bindir / "ssh"
            fake.write_text(
                "#!/usr/bin/env python3\n"
                "import json, sys\n"
                f"entries = {json.dumps([entry, dict(entry, sequence=2)])}\n"
                "sys.stdout.write(json.dumps({'ok': True, 'data': {'entries': entries,"
                " 'nextCursor': None}}))\n",
                encoding="utf-8")
            fake.chmod(0o755)
            env = {k: v for k, v in os.environ.items()
                   if k not in {"SUBSTRATE_DB", "SUBSTRATE_LOCAL_DB", "SUBSTRATE_REMOTE"}}
            env.update({"HOME": str(home), "PATH": f"{bindir}:{os.environ['PATH']}",
                        "XDG_CACHE_HOME": str(root / "cache")})
            proc = subprocess.run([sys.executable, str(HERE / "jsearch.py")],
                                  capture_output=True, text=True, env=env, check=False)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertIn("+1 entries", proc.stdout, "the duplicate id must not be indexed twice")


def root_store(path):
    """A one-entry store at an arbitrary path, for the SUBSTRATE_LOCAL_DB cases."""
    make_store(path, [(1, "finding", "alt", 1_790_000_000_000, "Alt only")])
    return path


class ProjectScope(unittest.TestCase):
    """--project must narrow the sync even when the config lists checkouts.

    Rewriting main() once dropped this filter and the suite stayed green: an explicit
    --project then synced every configured project while claiming to scope one.
    """

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = pathlib.Path(self.tmp.name)
        self.root = root
        home = root / "home"
        (home / ".xtrm" / "config").mkdir(parents=True)
        (home / ".xtrm" / "config" / "substrate.json").write_text(json.dumps({
            "remote": "ssh:server", "remoteSb": "/opt/sb",
            "checkouts": {"a": {"projectId": "prj_a"}, "b": {"projectId": "prj_b"}},
        }), encoding="utf-8")
        bindir = root / "bin"
        bindir.mkdir()
        self.log = root / "ssh.log"
        fake = bindir / "ssh"
        fake.write_text(
            "#!/usr/bin/env python3\n"
            "import json, os, sys\n"
            "with open(os.environ['FAKE_SSH_LOG'], 'a') as f: f.write(' '.join(sys.argv[1:]) + chr(10))\n"
            "sys.stdout.write(json.dumps({'ok': True, 'data': {'entries': [], 'nextCursor': None}}))\n",
            encoding="utf-8")
        fake.chmod(0o755)
        self.env = {k: v for k, v in os.environ.items()
                    if k not in {"SUBSTRATE_DB", "SUBSTRATE_LOCAL_DB", "SUBSTRATE_REMOTE"}}
        self.env.update({"HOME": str(home), "PATH": f"{bindir}:{os.environ['PATH']}",
                         "XDG_CACHE_HOME": str(root / "cache"), "FAKE_SSH_LOG": str(self.log)})

    def run_search(self, *args):
        return subprocess.run([sys.executable, str(HERE / "jsearch.py"), *args],
                              capture_output=True, text=True, env=self.env, check=False)

    def test_project_narrows_the_sync(self):
        proc = self.run_search("--project", "prj_a")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        calls = self.log.read_text(encoding="utf-8")
        self.assertIn("--project prj_a", calls)
        self.assertNotIn("--project prj_b", calls, "--project must exclude the others")

    def test_an_unconfigured_project_is_refused(self):
        proc = self.run_search("--project", "prj_nope")
        self.assertNotEqual(proc.returncode, 0, "an unknown projectId must not sync everything")
        self.assertIn("not among the configured", proc.stderr)

    def test_a_defined_but_empty_substrate_db_is_not_a_local_store(self):
        """sbRemoteModeFrom: `explicit !== undefined && explicit !== ''` -> local.

        An empty value is DEFINED but does not name a store, so the config decides. An
        earlier version of this test asserted the opposite and made a regression look correct.
        """
        env = dict(self.env, SUBSTRATE_DB="")
        proc = subprocess.run([sys.executable, str(HERE / "jsearch.py"), "x"],
                              capture_output=True, text=True, env=env, check=False)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue(self.log.exists(),
                        "an empty SUBSTRATE_DB must leave the config in charge, so the remote is read")
        self.assertIn("journal feed", self.log.read_text(encoding="utf-8"))

    def test_a_named_local_store_is_the_one_read(self):
        """The store-path claim: SUBSTRATE_LOCAL_DB alone must select THAT store."""
        alt = root_store(self.root / "alt-state.db")
        env = dict(self.env, SUBSTRATE_LOCAL_DB=str(alt))
        proc = subprocess.run([sys.executable, str(HERE / "jsearch.py"), "Alt only"],
                              capture_output=True, text=True, env=env, check=False)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("alt", proc.stdout, "the named store must be the one searched")
        self.assertIn("Alt", proc.stdout)
        self.assertFalse(self.log.exists(), "a named local store must not reach the remote")


class SnapshotNote(unittest.TestCase):
    """The store note must fire for every route to the snapshot, and name the remote.

    A review caught the note becoming unreachable once it was derived from remote_state():
    that function short-circuits on any env-named store, so SUBSTRATE_DB/SUBSTRATE_LOCAL_DB
    printed only the bare "reading the local store" line. The assertion that would have
    caught it had been loosened in the same commit — this class is that assertion.
    """

    def build(self, extra_env=None, argv=()):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = pathlib.Path(tmp.name)
        home = root / "home"
        (home / ".xtrm" / "config").mkdir(parents=True)
        (home / ".xtrm" / "config" / "substrate.json").write_text(
            json.dumps({"remote": "ssh:server", "remoteSb": "/opt/sb",
                        "checkouts": {"c": {"projectId": "prj_demo"}}}), encoding="utf-8")
        store = home / ".xtrm" / "state.db"
        make_store(store, [(1, "finding", "alpha", 1_790_000_000_000, "snapshot entry")])
        env = {k: v for k, v in os.environ.items()
               if k not in {"SUBSTRATE_DB", "SUBSTRATE_LOCAL_DB", "SUBSTRATE_REMOTE",
                            "SUBSTRATE_REMOTE_CONFIG"}}
        env.update({"HOME": str(home), "XDG_CACHE_HOME": str(root / "cache")})
        env.update(extra_env or {})
        return subprocess.run([sys.executable, str(HERE / "jsearch.py"), "snapshot", *argv],
                              capture_output=True, text=True, env=env, check=False)

    def test_allow_stale_names_the_remote(self):
        proc = self.build(argv=("--allow-stale",))
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("searching the local snapshot", proc.stderr)
        self.assertIn("ssh:server", proc.stderr)

    def test_local_store_flag_prints_the_same_note(self):
        proc = self.build(argv=("--local-store",))
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("searching the local snapshot", proc.stderr)

    def test_substrate_db_still_names_the_remote_it_bypasses(self):
        env = {k: v for k, v in os.environ.items()
               if k not in {"SUBSTRATE_LOCAL_DB", "SUBSTRATE_REMOTE", "SUBSTRATE_REMOTE_CONFIG"}}
        root = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(lambda: __import__("shutil").rmtree(root, ignore_errors=True))
        home = root / "home"
        (home / ".xtrm" / "config").mkdir(parents=True)
        (home / ".xtrm" / "config" / "substrate.json").write_text(
            json.dumps({"remote": "ssh:server", "checkouts": {"c": {"projectId": "prj_demo"}}}),
            encoding="utf-8")
        store = home / ".xtrm" / "state.db"
        make_store(store, [(1, "finding", "alpha", 1_790_000_000_000, "snapshot entry")])
        env.update({"HOME": str(home), "XDG_CACHE_HOME": str(root / "cache"),
                    "SUBSTRATE_DB": str(store)})
        proc = subprocess.run([sys.executable, str(HERE / "jsearch.py"), "snapshot"],
                              capture_output=True, text=True, env=env, check=False)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("searching the local snapshot", proc.stderr)
        self.assertIn("ssh:server", proc.stderr)


    def test_an_env_declared_remote_is_named_with_its_source(self):
        """declared_remote's SUBSTRATE_REMOTE branch: the "where was it declared" half of the
        note. Untested until now — mutating the branch away left the suite green."""
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = pathlib.Path(tmp.name)
        home = root / "home"
        (home / ".xtrm").mkdir(parents=True)          # deliberately no config file
        store = home / ".xtrm" / "state.db"
        make_store(store, [(1, "finding", "alpha", 1_790_000_000_000, "snapshot entry")])
        env = {k: v for k, v in os.environ.items()
               if k not in {"SUBSTRATE_DB", "SUBSTRATE_LOCAL_DB", "SUBSTRATE_REMOTE_CONFIG"}}
        env.update({"HOME": str(home), "XDG_CACHE_HOME": str(root / "cache"),
                    "SUBSTRATE_REMOTE": "ssh:envhost", "SUBSTRATE_DB": str(store)})
        proc = subprocess.run([sys.executable, str(HERE / "jsearch.py"), "snapshot"],
                              capture_output=True, text=True, env=env, check=False)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("ssh:envhost", proc.stderr)
        self.assertIn("SUBSTRATE_REMOTE", proc.stderr)

    def test_an_override_config_names_its_path(self):
        """declared_remote's SUBSTRATE_REMOTE_CONFIG branch."""
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = pathlib.Path(tmp.name)
        home = root / "home"
        (home / ".xtrm").mkdir(parents=True)
        store = home / ".xtrm" / "state.db"
        make_store(store, [(1, "finding", "alpha", 1_790_000_000_000, "snapshot entry")])
        override = root / "override.json"
        override.write_text(json.dumps({"remote": "ssh:override"}), encoding="utf-8")
        env = {k: v for k, v in os.environ.items()
               if k not in {"SUBSTRATE_DB", "SUBSTRATE_LOCAL_DB", "SUBSTRATE_REMOTE"}}
        env.update({"HOME": str(home), "XDG_CACHE_HOME": str(root / "cache"),
                    "SUBSTRATE_REMOTE_CONFIG": str(override), "SUBSTRATE_DB": str(store)})
        proc = subprocess.run([sys.executable, str(HERE / "jsearch.py"), "snapshot"],
                              capture_output=True, text=True, env=env, check=False)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("ssh:override", proc.stderr)
        self.assertIn(str(override), proc.stderr)


if __name__ == "__main__":
    unittest.main()
