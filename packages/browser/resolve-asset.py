"""Resolve the shared verified browser pin for a Docker target architecture."""

import json
from pathlib import Path
import sys


def selected_asset(catalog_path: str, architecture: str):
    catalog = json.loads(Path(catalog_path).read_text())
    build = next(item for item in catalog["builds"] if item["version"] == catalog["recommendedVersion"])
    platforms = {"amd64": "linux-x64", "arm64": "linux-arm64"}
    if architecture not in platforms:
        raise ValueError(f"Unsupported Docker architecture: {architecture}")
    platform = platforms[architecture]
    asset = build["assets"][platform]
    version, release = build["version"].split("-", 1)
    return asset["url"], asset["sha256"], version, release


if __name__ == "__main__":
    print(*selected_asset(*sys.argv[1:]))
