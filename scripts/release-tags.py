"""Resolve versioned and rolling tags while protecting latest from baseline publishing."""

import argparse
import json
import re


def release_tags(ref, baseline_only=False, requested_tag=""):
    if not baseline_only:
        match = re.fullmatch(
            r"v([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)(?:\+[0-9A-Za-z.-]+)?", ref
        )
        if not match:
            raise ValueError("Standard releases require a semantic version tag")
        version = match[1]
        standard = [version] if "-" in version else [version, "latest"]
        return {"standard": standard, "baseline": [f"{version}-baseline", "baseline"]}

    tag = requested_tag or ref.removeprefix("v")
    if not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}", tag):
        raise ValueError("Invalid Docker tag")
    if tag == "latest":
        raise ValueError("Baseline publishing must not overwrite latest")
    return {"baseline": [tag] if tag == "baseline" else [tag, "baseline"]}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ref")
    parser.add_argument("--baseline-only", action="store_true")
    parser.add_argument("--tag", default="")
    args = parser.parse_args()
    print(json.dumps(release_tags(args.ref, args.baseline_only, args.tag)))
