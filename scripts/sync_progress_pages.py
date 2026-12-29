"""Regenerate the PAGES list in docs/javascripts/practice/progress.js from the nav in mkdocs.yml.

Run after adding or renaming pages:  python scripts/sync_progress_pages.py
Use --check to fail (exit 1) when the list is out of date, e.g. in CI.
"""
import json
import pathlib
import re
import sys

import yaml

ROOT = pathlib.Path(__file__).resolve().parent.parent
MKDOCS = ROOT / "mkdocs.yml"
PROGRESS_JS = ROOT / "docs" / "javascripts" / "practice" / "progress.js"
SKIP = {"index.md", "practice/progress.md"}  # Home and the tracker itself


class _Loader(yaml.SafeLoader):
    pass


# mkdocs.yml uses !!python/name tags; they are irrelevant to the nav, so load them as plain strings.
_Loader.add_multi_constructor("tag:yaml.org,2002:python/", lambda loader, suffix, node: None)


def flatten(section, items, out):
    for item in items:
        if isinstance(item, str):
            if item not in SKIP:
                title = f"{section} overview" if item.endswith("index.md") else item
                out.append([section, title, item])
        else:
            for title, value in item.items():
                if isinstance(value, list):
                    flatten(section, value, out)
                elif value not in SKIP:
                    out.append([section, title, value])


def build_pages():
    nav = yaml.load(MKDOCS.read_text(encoding="utf-8"), Loader=_Loader)["nav"]
    pages = []
    for entry in nav:
        for section, value in entry.items():
            if isinstance(value, list):
                flatten(section, value, pages)
    return pages


def render(pages):
    lines = ",\n".join("    " + json.dumps(p, ensure_ascii=False) for p in pages)
    return "  var PAGES = [\n" + lines + "\n  ];"


def main():
    js = PROGRESS_JS.read_text(encoding="utf-8")
    new_block = render(build_pages())
    updated, n = re.subn(r"  var PAGES = \[\n.*?\n  \];", lambda _: new_block, js, count=1, flags=re.S)
    if n != 1:
        sys.exit("PAGES block not found in progress.js")
    if "--check" in sys.argv:
        if updated != js:
            sys.exit("progress.js PAGES is out of date: run python scripts/sync_progress_pages.py")
        print("progress.js PAGES is up to date")
        return
    PROGRESS_JS.write_text(updated, encoding="utf-8", newline="\n")
    print(f"wrote {len(build_pages())} pages to {PROGRESS_JS.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
