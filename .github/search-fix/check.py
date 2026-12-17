#!/usr/bin/env python3
"""Search fix gate (10ten Command → Growth → Suggested fixes → Approve & publish).

After the site is built, the page the fix names must carry the approved words: its <title> holds the title, its meta
description holds the description, its first <h1> holds the heading (when one was given) and every FAQ question is on
the page. A new page must exist. Exit 1 says what is missing, and the workflow then leaves the PR open unmerged.

    python3 .github/search-fix/check.py <publish dir> <fix.json>
"""
import html
import json
import os
import re
import sys


def norm(s):
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", s or ""))).strip().lower()


# CLAUDE.md: never "legal" in page copy (the place name "Town of Legal" aside). A drafted fix that uses the word anyway
# is put on the page without it, so the approved words are compared without it too (Dec 17 2026: a title asking "where
# can I legally shoot today?" failed this check four times because the page rightly left "legally" out).
def want(s):
    s = re.sub(r"\btown of legal\b", "\0", norm(s))
    s = re.sub(r"\blegal(ly)?\b", " ", s).replace("\0", "town of legal")
    return re.sub(r"\s+", " ", s).strip()


def page_file(root, page):
    path = "/" + (page or "/").split("?")[0].split("#")[0].lstrip("/")
    if ".." in path.split("/"):
        sys.exit("bad page path")
    rel = path.lstrip("/")
    tries = [os.path.join(root, rel)] if rel.endswith(".html") else [os.path.join(root, rel, "index.html"), os.path.join(root, rel.rstrip("/") + ".html")]
    for t in tries:
        if os.path.isfile(t):
            return t
    return None


def check(root, fix):
    f = page_file(root, fix.get("page"))
    if not f:
        return [f"no built page for {fix.get('page')} under {root}"]
    doc = open(f, encoding="utf-8", errors="replace").read()
    title = re.search(r"<title[^>]*>(.*?)</title>", doc, re.S | re.I)
    desc = re.search(r"<meta[^>]+name=[\"']description[\"'][^>]*>", doc, re.I)
    desc = re.search(r"content=[\"'](.*?)[\"']", desc.group(0), re.S) if desc else None
    h1 = re.search(r"<h1[^>]*>(.*?)</h1>", doc, re.S | re.I)
    text = norm(doc)
    out = []
    if fix.get("title") and want(fix["title"]) not in norm(title.group(1) if title else ""):
        out.append(f"title is {norm(title.group(1)) if title else 'missing'!r}, want {fix['title']!r}")
    if fix.get("description") and want(fix["description"]) not in norm(desc.group(1) if desc else ""):
        out.append(f"meta description is {norm(desc.group(1)) if desc else 'missing'!r}, want {fix['description']!r}")
    if fix.get("h1") and want(fix["h1"]) not in norm(h1.group(1) if h1 else ""):
        out.append(f"first heading is {norm(h1.group(1)) if h1 else 'missing'!r}, want {fix['h1']!r}")
    for q in fix.get("faq") or []:
        if want(q.get("q")) not in text:
            out.append(f"FAQ question missing: {q.get('q')!r}")
    return out


if __name__ == "__main__":
    root, path = sys.argv[1], sys.argv[2]
    fix = json.load(open(path, encoding="utf-8"))
    problems = check(root, fix)
    for p in problems:
        print(f"::error::{p}")
    if problems:
        sys.exit(1)
    print(f"OK: {fix.get('page')} carries the approved title, description, heading and FAQ.")
