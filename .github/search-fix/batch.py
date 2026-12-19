#!/usr/bin/env python3
"""Search fix batches (10ten Command → Growth → Suggested fixes → Approve & publish).

The dashboard sends a repo every fix approved for it while its last run was busy, as one batch, so one Claude run
applies them all (Dec 2026: one run per fix re-read CLAUDE.md and the page generators every time, the main cost of the
Anthropic key). The payload is {"batch": id, "fixes": [fix, ...]}; an older dashboard's {"fix": fix} is a batch of one.

    batch.py read            payload in $PAYLOAD: writes $RUNNER_TEMP/fixes.json and $RUNNER_TEMP/fixes/<n>-<id>.json,
                             prints the step outputs (id, page, intent, turns)
    batch.py check <dir>     runs check.py on every fix and fails if any fails, naming each one
    batch.py body            the pull request's description of every fix
"""
import glob
import json
import os
import re
import subprocess
import sys

MAX_FIXES = 8
TMP = os.environ.get("RUNNER_TEMP", "/tmp")
ID = re.compile(r"[A-Za-z0-9_-]{4,64}")


def fixes():
    return json.load(open(os.path.join(TMP, "fixes.json")))


def read():
    p = json.loads(os.environ.get("PAYLOAD") or "{}")
    fs = p.get("fixes") if isinstance(p.get("fixes"), list) else [p["fix"]] if isinstance(p.get("fix"), dict) else []
    if not fs: sys.exit("no fix in the payload")
    if len(fs) > MAX_FIXES: sys.exit(f"{len(fs)} fixes in one batch, more than {MAX_FIXES}")
    for f in fs:
        if not ID.fullmatch(str(f.get("id", ""))): sys.exit("bad fix id")
        if not str(f.get("page", "")).startswith("/") or ".." in f["page"]: sys.exit("bad page path")
    if len({f["id"] for f in fs}) != len(fs): sys.exit("a fix is in the batch twice")
    batch = str(p.get("batch") or fs[0]["id"])
    if not ID.fullmatch(batch): sys.exit("bad batch id")
    os.makedirs(os.path.join(TMP, "fixes"), exist_ok=True)
    for old in glob.glob(os.path.join(TMP, "fixes", "*.json")): os.remove(old)
    json.dump(fs, open(os.path.join(TMP, "fixes.json"), "w"), ensure_ascii=False, indent=1)
    for n, f in enumerate(fs, 1):
        json.dump(f, open(os.path.join(TMP, "fixes", f"{n:02d}-{f['id']}.json"), "w"), ensure_ascii=False)
    page = lambda f: re.sub(r"[^\w/.-]", "", f["page"])[:120]
    intent = lambda f: re.sub(r"[^\w ,.'-]", "", str(f.get("intent", "")))[:80]
    print("id=" + batch)
    print("page=" + (page(fs[0]) if len(fs) == 1 else f"{len(fs)} pages"))
    print("intent=" + (intent(fs[0]) if len(fs) == 1 else f"{len(fs)} approved fixes"))
    # Claude's turn budget grows with the batch: one fix took 12 to 45 turns on Opus (Dec 2026), later fixes in a batch
    # reuse what the first one read
    print(f"turns={min(40 + 15 * (len(fs) - 1), 100)}")
    for f in fs: print(f"  {f['id']}  {f['page']}", file=sys.stderr)


def check(root):
    here = os.path.dirname(os.path.abspath(__file__))
    failed = []
    for path in sorted(glob.glob(os.path.join(TMP, "fixes", "*.json"))):
        f = json.load(open(path))
        print(f"== {f['page']} ({f['id']})", flush=True)
        if subprocess.run([sys.executable, os.path.join(here, "check.py"), root, path]).returncode: failed.append(f["page"])
    if failed:
        print(f"::error::The page check failed for {len(failed)} of {len(glob.glob(os.path.join(TMP, 'fixes', '*.json')))}: " + ", ".join(failed), flush=True)
        sys.exit(1)


def body():
    fs = fixes()
    print("Approved on the 10ten Command dashboard (Growth → Suggested fixes) and applied by Claude"
          + (f", {len(fs)} fixes in one run.\n" if len(fs) > 1 else ".\n"))
    for f in fs:
        if len(fs) > 1: print(f"### {f.get('intent') or f['page']}\n")
        print(f"**Page:** `{f['page']}` ({'new page' if f.get('kind') == 'new' else 'changed'})  \n**Title:** {f.get('title','')}  \n**Description:** {f.get('description','')}  \n**Heading:** {f.get('h1') or '(unchanged)'}\n")
        if f.get("faq"): print("**FAQ:**\n" + "\n".join(f"- {x['q']}" for x in f["faq"]) + "\n")
        if f.get("queries"): print("**Searches:** " + " · ".join(q["query"] for q in f["queries"][:8]) + "\n")


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "read": read()
    elif cmd == "check" and len(sys.argv) == 3: check(sys.argv[2])
    elif cmd == "body": body()
    else: sys.exit(__doc__)
