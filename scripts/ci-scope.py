"""Select PR checks without coupling engine changes to application builds."""

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path


TARGETS = ["windows-2025", "ubuntu-24.04", "ubuntu-24.04-arm", "macos-15", "macos-15-intel"]
SCOPES = ("full", "core", "desktop", "web", "docs", "runtime", "desktop_native")
GLOBAL = {
    "package.json",
    "bun.lock",
    "tsconfig.json",
    "biome.json",
    "bunfig.toml",
    ".gitattributes",
    ".gitignore",
    "scripts/ci-scope.py",
}


def classify(paths, full=False):
    scopes = dict.fromkeys(SCOPES, False)
    platforms = False
    for path in paths:
        if path in GLOBAL or path.startswith(".github/workflows/"):
            full = True
        elif path.startswith("apps/docs/"):
            scopes["docs"] = True
        elif (
            path.endswith(".md")
            and (
                "/" not in path
                or path.startswith(("docs/", ".github/"))
                or path.rsplit("/", 1)[-1] in ("README.md", "CHANGELOG.md", "CONTRIBUTING.md")
            )
        ) or path in ("LICENSE", "NOTICE") or path.startswith(".github/ISSUE_TEMPLATE/"):
            continue
        elif path.startswith("apps/web/"):
            scopes["web"] = True
        elif path.startswith("apps/desktop/"):
            scopes["desktop"] = True
            if not path.startswith(
                ("apps/desktop/app/", "apps/desktop/tests/", "apps/desktop/public/")
            ) and path not in (
                "apps/desktop/nuxt.config.ts",
                "apps/desktop/tsconfig.json",
            ):
                scopes["desktop_native"] = scopes["runtime"] = platforms = True
        elif path.startswith(("packages/config/", "packages/types/", "packages/client/")):
            scopes["core"] = scopes["desktop"] = True
            if not path.startswith("packages/client/"):
                scopes["runtime"] = True
            # Rust embeds these files with include_str!; they are not frontend-only data.
            if path.startswith("packages/config/locales/") or path == "packages/config/src/keybindings.json":
                scopes["desktop_native"] = platforms = True
        elif path.startswith(("packages/runtime/", "native/", "tools/wafmeow/")):
            scopes["core"] = scopes["runtime"] = platforms = True
        elif path.startswith(("apps/api/", "packages/browser/", "packages/tiers/", "packages/telemetry/")):
            scopes["core"] = scopes["runtime"] = True
            platforms |= (
                path.endswith("/package.json")
                or path == "packages/browser/browser-catalog.json"
                or path.startswith("packages/browser/security/")
            )
        elif path.startswith(("packages/cli/", "apps/telemetry/", "scripts/")):
            scopes["core"] = True
        elif path.startswith("patches/"):
            full = True
        else:
            # Unknown build inputs must not silently lose coverage.
            full = True
    if full:
        scopes = dict.fromkeys(SCOPES, True)
    return {**scopes, "native_matrix": TARGETS if full or platforms else ["ubuntu-24.04"]}


def changed_files(event):
    base = event["pull_request"]["base"]["sha"]
    head = event["pull_request"]["head"]["sha"]
    if not all(re.fullmatch(r"[0-9a-f]{40}", sha) for sha in (base, head)):
        raise ValueError("Invalid PR commit identity")
    # Include deletions and both sides of renames; use the PR merge base, not its last push.
    output = subprocess.check_output(
        ["git", "diff", "--name-only", "--no-renames", "-z", f"{base}...{head}", "--"]
    )
    return output.decode("utf-8", errors="surrogateescape").rstrip("\0").split("\0") if output else []


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--files", action="store_true", help="Read a JSON file list from stdin instead of a GitHub event")
    parser.add_argument("--full", action="store_true", help="Select the complete verification gate")
    args = parser.parse_args()
    if args.files:
        files = json.load(sys.stdin)
        if not isinstance(files, list) or not all(isinstance(item, str) for item in files):
            raise ValueError("Expected a JSON array of repository paths")
        result = classify(files, args.full)
    else:
        full = args.full or os.environ["GITHUB_EVENT_NAME"] != "pull_request"
        files = [] if full else changed_files(json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text()))
        result = classify(files, full)
    if output := os.environ.get("GITHUB_OUTPUT"):
        with open(output, "a", encoding="utf-8") as stream:
            for name, value in result.items():
                stream.write(f"{name}={json.dumps(value, separators=(',', ':'))}\n")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
