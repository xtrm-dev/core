#!/usr/bin/env python3
"""Full-text search over the Substrate journal (FTS5 + BM25), read-only on state.db.

Source: $SUBSTRATE_DB, else ~/.xtrm/state.db. Side index in
$XDG_CACHE_HOME/journal-search/index.db (default ~/.cache), incremental by created_at; one index per source.

When ~/.xtrm/config/substrate.json declares a remote ("remote": "ssh:<host>"), the
search reads the LIVE store the way `sb` does: one `ssh <host> <remoteSb> journal feed
--project <id> --limit N --json` per page, following `nextCursor`, indexed locally and
resumed from that cursor. No export dump and no access to the remote database file.

`~/.xtrm/state.db` is only a local snapshot on such a host, and a stale one silently
returns "no hits" — which reads as "nothing was recorded". Pass --allow-stale (or set
SUBSTRATE_DB) to search that snapshot on purpose.
  jsearch.py "promote merge 1490"
  jsearch.py "rollback operator" -p PROJ -k decision,blocker --since 2026-11-10 -n 20
  jsearch.py --rebuild
FTS5 query syntax: words AND by default, "exact phrase", OR, NOT, prefix*.
"""
import argparse, datetime as dt, json, os, sqlite3, subprocess, sys, urllib.parse, zlib

SRC = os.path.expanduser(os.environ.get("SUBSTRATE_DB")
                      or os.environ.get("SUBSTRATE_LOCAL_DB")
                      or "~/.xtrm/state.db")
_CACHE = os.environ.get("XDG_CACHE_HOME") or os.path.expanduser("~/.cache")
# One index per source store, so a second Substrate database never mixes into the first one's index.
IDX = os.path.join(_CACHE, "journal-search",
                   "index.db" if SRC == os.path.expanduser("~/.xtrm/state.db")
                   else f"index-{zlib.crc32(os.path.realpath(SRC).encode()):08x}.db")


def text_of(raw):
    if not raw:
        return ""
    if isinstance(raw, (dict, list)):      # the remote feed returns parsed payloads
        v = raw
    else:
        try:
            v = json.loads(raw)
        except (ValueError, TypeError):
            return str(raw)
    out = []

    def walk(x):
        if isinstance(x, str):
            out.append(x)
        elif isinstance(x, dict):
            for y in x.values():
                walk(y)
        elif isinstance(x, list):
            for y in x:
                walk(y)
        elif x is not None:
            out.append(str(x))

    walk(v)
    return "\n".join(out)


def explicit_local_store():
    """The local store the environment names, or None. Mirrors sbRemoteModeFrom.

    sb reads `env.SUBSTRATE_DB ?? env.SUBSTRATE_LOCAL_DB` and treats a local store as
    chosen only when that value is DEFINED **and non-empty** — a defined-but-empty
    SUBSTRATE_DB is not itself a local store, so the config decides. One helper, because
    the two halves of that rule drifting apart is exactly what a review caught here.
    """
    value = os.environ.get("SUBSTRATE_DB")
    if value is None:
        value = os.environ.get("SUBSTRATE_LOCAL_DB")
    return value or None


DEFAULT_SRC = os.path.expanduser("~/.xtrm/state.db")
CONFIG = os.path.expanduser("~/.xtrm/config/substrate.json")


def stale_snapshot_reason():
    """One line explaining which store is being read, when it is the local snapshot.

    A remote-configured host keeps ~/.xtrm/state.db as a stale copy, so reading it must be
    a visible choice: this returns the note printed on stderr, and returns None when no
    remote is declared or no store was forced. The remote path (remote_state/sync_remote)
    is the default and never reaches here.
    """
    declared = declared_remote()
    if not declared:
        return None
    remote, source = declared
    forced = bool("--allow-stale" in sys.argv or "--local-store" in sys.argv
                  or explicit_local_store())
    if not forced:
        return None
    try:
        age_days = (dt.datetime.now().timestamp() - os.path.getmtime(SRC)) / 86400
        age = f"{age_days:.1f} days old"
    except OSError:
        age = "age unknown"
    usable = remote.startswith("ssh:") and ":" in remote
    live = (f"the live store is the remote {remote!r} ({source})"
            if usable else
            f"a remote is declared as {remote!r} ({source}) but it is not an ssh: spec, so it "
            f"would refuse rather than read anything")
    return (f"jsearch: searching the local snapshot {SRC} ({age}) because a store was chosen; "
            f"{live}; omitting --allow-stale/--local-store/SUBSTRATE_DB/SUBSTRATE_LOCAL_DB "
            f"reads the live store.")


def declared_remote():
    """(spec, source) for a remote declared by SUBSTRATE_REMOTE or the config file, else None.

    Deliberately ignores the explicit-store short-circuit that `remote_state` applies: the
    snapshot note must still name the remote a caller chose to bypass. Coupling the note to
    `remote_state` made it unreachable for every env-named store, which is what a review
    caught — and the loosened assertion in the same commit hid it.
    """
    from_env = (os.environ.get("SUBSTRATE_REMOTE") or "").strip()
    if from_env:
        return from_env, "SUBSTRATE_REMOTE"
    cfg_path = os.environ.get("SUBSTRATE_REMOTE_CONFIG") or CONFIG
    try:
        with open(cfg_path, encoding="utf-8") as f:
            cfg = json.load(f)
    except (OSError, ValueError):
        return None
    if isinstance(cfg, dict) and cfg.get("remote"):
        remote = cfg.get("remote")
        return (remote, cfg_path) if isinstance(remote, str) else None
    return None


def remote_state(explicit_projects=None):
    """(state, detail): "none", "ok" (host, sb, projects) or "broken", following sb's precedence.

    Mirrors `sbRemoteModeFrom` in core (`cli/src/core/gh-pr-link.ts`): an explicit local store
    wins, then `SUBSTRATE_REMOTE`, then the `remote` key of `SUBSTRATE_REMOTE_CONFIG` or
    `~/.xtrm/config/substrate.json`; only `ssh:<host>` counts as remote. A remote that is
    DECLARED but unusable never falls back to the snapshot — that is the silent-absence
    failure this tool exists not to make.
    """
    if explicit_local_store():
        return "none", None                      # a non-empty local store wins
    from_env = (os.environ.get("SUBSTRATE_REMOTE") or "").strip()
    cfg_path = os.environ.get("SUBSTRATE_REMOTE_CONFIG") or CONFIG
    cfg = None
    cfg_error = None
    try:
        with open(cfg_path, encoding="utf-8") as f:
            cfg = json.load(f)
    except FileNotFoundError:
        cfg_error = f"{cfg_path} does not exist"
    except (OSError, ValueError) as exc:
        cfg_error = f"{cfg_path} is unreadable ({exc})"

    if from_env:
        remote, source = from_env, "SUBSTRATE_REMOTE"
    elif cfg_error:
        # No env remote and no usable config: local mode is honest only when nothing was
        # declared. A config that exists but cannot be read is a declared remote gone wrong.
        if os.path.exists(cfg_path):
            return "broken", cfg_error
        return "none", None
    elif isinstance(cfg, dict) and "remote" in cfg:
        remote, source = cfg.get("remote"), cfg_path
    else:
        return "none", None

    if not isinstance(remote, str) or not remote.strip():
        return "broken", f"{source}: 'remote' must be a non-empty string, got {remote!r}"
    remote = remote.strip()
    host = remote.split(":", 1)[1] if ":" in remote else ""
    if not remote.startswith("ssh:") or not host or host.startswith("-") or ":" in host or any(c.isspace() for c in host):
        return "broken", f"{source}: 'remote' must be ssh:<host>, got {remote!r}"

    projects = []
    for checkout in ((cfg or {}).get("checkouts") or {}).values():
        pid = checkout.get("projectId") if isinstance(checkout, dict) else None
        if pid and pid not in projects:
            projects.append(pid)
    if not projects and explicit_projects:
        projects = list(dict.fromkeys(explicit_projects))   # --project supplies the scope
    if not projects:
        return "broken", (f"{source} declares remote {remote!r} but no checkouts[*].projectId "
                          f"to read; pass --project ID or an explicit store with SUBSTRATE_DB")
    return "ok", (host, (cfg or {}).get("remoteSb") or "sb", projects)


def feed_pages(host, remote_sb, project_id, since=None, limit=500, timeout=120):
    """Yield journal entries from the remote, newest first.

    Measured against sb 0.4.0: `--since <ISO timestamp>` returns entries newer than that
    time and `--before <cursor>` pages to older ones within the same window, so a full
    sync pages from the newest entry back and an incremental one asks for what arrived
    after the last timestamp we indexed.
    """
    before = None
    while True:
        # Mirrors sb's own sshArgv (substrate src/remote/ssh.ts): BatchMode keeps a missing
        # key from becoming an interactive prompt inside a hook, and `--` stops a host string
        # that begins with "-" from being parsed as an ssh option.
        cmd = ["ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
               "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes",
               "-o", "PermitLocalCommand=no", "--", host, remote_sb,
               "journal", "feed", "--project", project_id, "--limit", str(limit), "--json"]
        if before:
            cmd += ["--before", before]
        elif since:
            cmd += ["--since", since]
        try:
            done = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False)
        except (OSError, subprocess.TimeoutExpired) as exc:
            sys.exit(f"jsearch: remote feed failed ({host}): {exc}")
        if done.returncode != 0:
            sys.exit(f"jsearch: remote feed failed ({host}, {project_id}): "
                     f"{(done.stderr or done.stdout).strip()[:300]}")
        try:
            payload = json.loads(done.stdout)["data"]
        except (ValueError, KeyError) as exc:
            sys.exit(f"jsearch: remote feed returned unreadable JSON ({host}): {exc}")
        entries = payload.get("entries") or []
        if not entries:
            return
        yield from entries
        before = payload.get("nextCursor")
        if not before:
            return


def index_remote(ix, entries):
    """Insert feed entries into the FTS table; return how many were new.

    `--since` is inclusive at its boundary, so a resume re-reads the last millisecond's
    entries; they are skipped by journal id, the same way the local path skips its cursor.
    """
    ids = [e.get("id") for e in entries if e.get("id")]
    seen = set()
    for i in range(0, len(ids), 400):
        chunk = ids[i:i + 400]
        seen.update(r[0] for r in ix.execute(
            f"SELECT jid FROM j WHERE jid IN ({','.join('?' * len(chunk))})", chunk))
    added = 0
    for e in entries:
        jid = e.get("id")
        if not jid or jid in seen:
            continue
        seen.add(jid)          # a later page can repeat the boundary entry; never insert twice
        ref = e.get("issueRef") or ""
        prefix = ref.split("-", 1)[0] if "-" in ref else ""
        body = "\n".join(t for t in (text_of(e.get("semantic")), text_of(e.get("result")),
                                      text_of(e.get("mechanical")), text_of(e.get("refs"))) if t)
        if not body.strip():
            body = e.get("kind") or ""
        cur = ix.execute("INSERT INTO j VALUES (?,?,?,?,?,?,?,?,?)",
                         (body, ref, prefix, e.get("sequence"), e.get("kind"),
                          e.get("participantId") or "", e.get("createdAt") or 0, ref,
                          e.get("id")))
        added += cur.rowcount
    return added


def sync_remote(remote, rebuild=False):
    """Sync the FTS index from the live store over ssh. Returns (connection, added)."""
    host, remote_sb, projects = remote
    key = f"index-remote-{zlib.crc32(f'{host}|{remote_sb}'.encode()):08x}.db"
    idx = os.path.join(_CACHE, "journal-search", key)
    os.makedirs(os.path.dirname(idx), exist_ok=True)
    ix = sqlite3.connect(idx)
    cols = [r[1] for r in ix.execute("PRAGMA table_info(j)")]
    if rebuild or (cols and "jid" not in cols):
        ix.executescript("DROP TABLE IF EXISTS j; DROP TABLE IF EXISTS meta;")
    ix.executescript(
        "CREATE VIRTUAL TABLE IF NOT EXISTS j USING fts5("
        "body, ref UNINDEXED, prefix UNINDEXED, seq UNINDEXED, kind UNINDEXED, who UNINDEXED,"
        "ts UNINDEXED, title, jid UNINDEXED, tokenize='unicode61 remove_diacritics 2');"
        "CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v);"
    )
    added = 0
    for pid in projects:
        row = ix.execute("SELECT v FROM meta WHERE k = ?", (f"last_ts:{pid}",)).fetchone()
        since = None if rebuild or not row else dt.datetime.fromtimestamp(
            int(row[0]) / 1000, dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        entries = list(feed_pages(host, remote_sb, pid, since=since))
        n = index_remote(ix, entries)
        added += n
        print(f"jsearch: {pid}: {len(entries)} fetched, {n} new", file=sys.stderr)
        if entries:
            newest = max(e.get("createdAt") or 0 for e in entries)
            ix.execute("INSERT OR REPLACE INTO meta VALUES (?, ?)", (f"last_ts:{pid}", newest))
    ix.commit()
    print(f"jsearch: indexed projects: {', '.join(projects)}", file=sys.stderr)
    return ix, added


def sync(rebuild=False):
    os.makedirs(os.path.dirname(IDX), exist_ok=True)
    ix = sqlite3.connect(IDX)
    if not os.path.isfile(SRC):
        sys.exit(f"jsearch: no Substrate store at {SRC} (set SUBSTRATE_DB)")
    cols = [r[1] for r in ix.execute("PRAGMA table_info(j)")]
    if rebuild or (cols and "jid" not in cols):  # an index from before the jid column is rebuilt once
        ix.executescript("DROP TABLE IF EXISTS j; DROP TABLE IF EXISTS meta;")
    ix.executescript(
        "CREATE VIRTUAL TABLE IF NOT EXISTS j USING fts5("
        "body, ref UNINDEXED, prefix UNINDEXED, seq UNINDEXED, kind UNINDEXED, who UNINDEXED,"
        "ts UNINDEXED, title, jid UNINDEXED, tokenize='unicode61 remove_diacritics 2');"
        "CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v INTEGER);"
    )
    last = (ix.execute("SELECT v FROM meta WHERE k='last_ts'").fetchone() or [0])[0]
    # The cursor is inclusive: entries sharing the last millisecond are re-read and skipped by journal id.
    seen = {r[0] for r in ix.execute("SELECT jid FROM j WHERE ts = ?", (last,))}
    uri = "file:" + urllib.parse.quote(os.path.realpath(SRC)) + "?mode=ro"
    src = sqlite3.connect(uri, uri=True)
    rows = src.execute(
        "SELECT p.prefix||'-'||i.human_number, p.prefix, j.sequence, j.kind, j.participant_id, j.created_at,"
        " i.title, j.semantic_json, j.result_json, j.mechanical_json, j.refs_json, j.id"
        " FROM issue_journal j JOIN issues i ON i.id=j.issue_id JOIN projects p ON p.id=i.project_id"
        " WHERE j.created_at >= ? ORDER BY j.created_at",
        (last,),
    ).fetchall()
    rows = [r for r in rows if r[11] not in seen]
    for r in rows:
        body = "\n".join(t for t in (text_of(r[7]), text_of(r[8]), text_of(r[9]), text_of(r[10])) if t)
        ix.execute("INSERT INTO j VALUES (?,?,?,?,?,?,?,?,?)",
                   (body, r[0], r[1], r[2], r[3], r[4] or "", r[5], r[6], r[11]))
    if rows:
        ix.execute("INSERT OR REPLACE INTO meta VALUES ('last_ts', ?)", (rows[-1][5],))
    ix.commit()
    return ix, len(rows)


def main():
    a = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    a.add_argument("query", nargs="?")
    a.add_argument("-p", "--prefix", help="project prefix, e.g. PROJ")
    a.add_argument("-k", "--kind", help="comma list: decision,finding,blocker,result,handoff,...")
    a.add_argument("-w", "--who", help="participant substring")
    a.add_argument("-r", "--ref", help="one issue, e.g. PROJ-120")
    a.add_argument("--since", help="YYYY-MM-DD (UTC)")
    a.add_argument("-n", type=int, default=15)
    a.add_argument("--rebuild", action="store_true")
    a.add_argument("--project", action="append", metavar="ID",
                   help="remote projectId to sync (repeatable); supplies the scope when a remote "
                        "is declared only through SUBSTRATE_REMOTE")
    a.add_argument("--allow-stale", "--local-store", dest="allow_stale", action="store_true",
                   help="read the local snapshot instead of the live remote, and say which store "
                        "was read (results may be old)")
    o = a.parse_args()

    # Mode, following sb's own precedence (SUBSTRATE_DB/SUBSTRATE_LOCAL_DB, then
    # SUBSTRATE_REMOTE, then SUBSTRATE_REMOTE_CONFIG or substrate.json): an explicit local
    # store or --allow-stale selects the snapshot; otherwise a declared remote is read live
    # over ssh. A remote that is declared but unusable exits rather than answering.
    forced_local = bool(explicit_local_store() or o.allow_stale)
    state, detail = remote_state(o.project)
    remote = detail if (state == "ok" and not forced_local) else None
    if state == "broken" and not forced_local:
        sys.exit(f"jsearch: {detail}")
    if state == "broken" and forced_local:
        print(f"jsearch: ignoring the unusable remote config because a local store was chosen "
              f"({detail})", file=sys.stderr)
    if remote is None:
        note = stale_snapshot_reason()
        if note:
            print(note, file=sys.stderr)
        else:
            print(f"jsearch: reading the local store {SRC}", file=sys.stderr)

    if remote is not None and o.project:
        host, rsb, projects = remote
        missing = [p for p in o.project if p not in projects]
        if missing and projects:
            sys.exit(f"jsearch: {missing} not among the configured projectIds {projects}")
        remote = (host, rsb, list(dict.fromkeys(o.project)))
    ix, added = sync_remote(remote, o.rebuild) if remote is not None else sync(o.rebuild)
    if not o.query:
        print(f"index synced, +{added} entries, total {ix.execute('SELECT count(*) FROM j').fetchone()[0]}")
        return
    where, args = ["j MATCH ?"], [o.query]
    if o.prefix:
        where.append("prefix = ?"); args.append(o.prefix.upper())
    if o.ref:
        where.append("ref = ?"); args.append(o.ref.upper())
    if o.kind:
        ks = [k.strip().lower() for k in o.kind.split(",") if k.strip()]
        where.append(f"kind IN ({','.join('?' * len(ks))})"); args += ks
    if o.who:
        where.append("who LIKE ?"); args.append(f"%{o.who}%")
    if o.since:
        ms = int(dt.datetime.strptime(o.since, "%Y-%m-%d").replace(tzinfo=dt.timezone.utc).timestamp() * 1000)
        where.append("ts >= ?"); args.append(ms)
    sql = ("SELECT ref, seq, kind, who, ts, bm25(j, 1.0, 0, 0, 0, 0, 0, 0, 0.5) AS s,"
           " snippet(j, 0, '[', ']', ' … ', 24) FROM j WHERE " + " AND ".join(where) + " ORDER BY s LIMIT ?")
    try:
        hits = ix.execute(sql, args + [o.n]).fetchall()
    except sqlite3.OperationalError as e:
        # Plain words with '-', '#', '.' break FTS5 syntax: retry with every token quoted as a phrase.
        safe = " ".join('"' + t.replace('"', '') + '"' for t in o.query.split() if t.replace('"', ''))
        try:
            hits = ix.execute(sql, [safe] + args[1:] + [o.n]).fetchall()
            print(f"(query read as {safe}; FTS5 said: {e})")
        except sqlite3.OperationalError:
            sys.exit(f"query error: {e}")
    for ref, seq, kind, who, ts, s, snip in hits:
        t = dt.datetime.fromtimestamp(ts / 1000, dt.timezone.utc).strftime("%m-%d %H:%MZ")
        print(f"{ref} seq{seq} {kind} {t} {who} ({-s:.1f})\n    {' '.join(snip.split())}")
    print(f"-- {len(hits)} hit(s); index +{added} new")


if __name__ == "__main__":
    main()
