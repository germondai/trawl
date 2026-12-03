"""Archive a staged headless runtime for a GitHub release."""

import sys
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

source, output = map(Path, sys.argv[1:])
if not (source / "manifest.json").is_file():
    raise SystemExit(f"Missing runtime manifest in {source}")

with ZipFile(output, "w", compression=ZIP_DEFLATED) as archive:
    for path in sorted(source.rglob("*")):
        if path.is_symlink():
            raise SystemExit(f"Symlink in staged runtime: {path}")
        if path.is_file():
            archive.write(path, path.relative_to(source).as_posix())
