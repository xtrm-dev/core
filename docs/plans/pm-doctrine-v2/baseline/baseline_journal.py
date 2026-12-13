"""Journal entries per role and kind, and activations, over a 7-day window ending now (run on the server)."""
import collections
import json
import os
import sqlite3
import sys
import time
db = sqlite3.connect(f"file:{os.path.expanduser('~/.xtrm/state.db')}?mode=ro", uri=True)
end = int(sys.argv[1]) if len(sys.argv) > 1 else int(time.time() * 1000)
start = end - 7 * 86400 * 1000

def role(p):
    p = (p or "").lower()
    for r in ("board-helper", "pr-reviewer", "manager", "lead", "worker", "reviewer"):
        if r in p:
            return r
    return "other" if p else "(none)"

rows = db.execute("select participant_id, kind from issue_journal where created_at>=? and created_at<?", (start, end)).fetchall()
by_role = collections.defaultdict(collections.Counter)
for p, k in rows:
    by_role[role(p)][k] += 1
parts = collections.defaultdict(set)
for p, _ in rows:
    parts[role(p)].add(p)
out = {
    "window_utc": [time.strftime("%Y-%m-%dT%H:%MZ", time.gmtime(start / 1000)), time.strftime("%Y-%m-%dT%H:%MZ", time.gmtime(end / 1000))],
    "journal_total": len(rows),
    "journal_by_role": {r: {"total": sum(c.values()), "participants": len(parts[r]), "per_participant": round(sum(c.values()) / max(1, len(parts[r])), 1), "kinds": dict(c.most_common())} for r, c in sorted(by_role.items(), key=lambda x: -sum(x[1].values()))},
    "activations": dict(collections.Counter(f"{s}:{st}" for s, st in db.execute("select specialist,state from activations where last_activity_at>=? and last_activity_at<?", (start, end)))),
}
print(json.dumps(out, indent=1))
