"""Merged PRs over a 7-day window: review rounds by xtrm-reviewer[bot], time to merge, reverts. Run locally (gh)."""
import json, subprocess, sys, statistics, datetime as dt
since = sys.argv[1]  # YYYY-MM-DD
until = sys.argv[2]
cfg = json.load(open(__import__("os").path.expanduser("~/.xtrm/config/substrate.json")))
repos = sorted({k.split("github.com/", 1)[1] for k in cfg.get("checkouts", {}) if "github.com/" in k})
res, per_repo, errors = [], {}, []
for r in repos:
    p = subprocess.run(["gh", "pr", "list", "-R", r, "--state", "merged", "--limit", "300", "--search", f"merged:{since}..{until}",
                        "--json", "number,title,createdAt,mergedAt,reviews"], capture_output=True, text=True)
    if p.returncode:
        errors.append(f"{r}: {p.stderr.strip()[:80]}"); continue
    prs = json.loads(p.stdout)
    per_repo[r] = len(prs)
    for x in prs:
        bot = [v for v in x["reviews"] if (v.get("author") or {}).get("login", "").startswith("xtrm-reviewer")]
        t = lambda s: dt.datetime.fromisoformat(s.replace("Z", "+00:00"))
        res.append({"repo": r, "n": x["number"], "rounds": len(bot), "hours": (t(x["mergedAt"]) - t(x["createdAt"])).total_seconds() / 3600,
                    "revert": x["title"].lower().startswith("revert") or "fix-forward" in x["title"].lower()})
rounds = [x["rounds"] for x in res]; hours = [x["hours"] for x in res]
q = lambda v, p: sorted(v)[min(len(v) - 1, int(p * len(v)))] if v else None
print(json.dumps({
    "window": [since, until], "merged_prs": len(res), "per_repo": {k: v for k, v in per_repo.items() if v},
    "review_rounds": {"mean": round(statistics.mean(rounds), 2) if rounds else None, "median": q(rounds, .5), "p90": q(rounds, .9), "zero_bot_reviews": rounds.count(0)},
    "hours_to_merge": {"median": round(q(hours, .5), 1) if hours else None, "p90": round(q(hours, .9), 1) if hours else None},
    "reverts_or_fix_forwards": [f"{x['repo']}#{x['n']}" for x in res if x["revert"]],
    "errors": errors,
}, indent=1))
