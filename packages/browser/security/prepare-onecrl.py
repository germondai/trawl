#!/usr/bin/env python3
"""Initialize the pinned Camoufox 159 bundle's OneCRL before pooled browser use.

The browser includes the revocation records and startup import. Its idle-startup
registration still waits for a window, so pooled browsers need the earlier hook.
"""

import hashlib
from io import BytesIO
from pathlib import Path
import struct
import sys
from zipfile import BadZipFile, ZipFile


MANIFEST = "components/components.manifest"
MANIFEST_SHA256 = "c2522c8d061631ab9855b7650ed07c5871bf991bd36683fee40bccdac594d66f"
IDLE_INIT = "category browser-idle-startup resource://gre/modules/psm/RemoteSecuritySettings.sys.mjs RemoteSecuritySettings.init"
EARLY_INIT = IDLE_INIT.replace("browser-idle-startup", "browser-before-ui-startup")


def open_archive(path: Path) -> ZipFile:
    try:
        return ZipFile(path)
    except BadZipFile:
        # Mozilla's optimized JAR puts its central directory before the entries.
        data = path.read_bytes()
        end = data.rfind(b"PK\x05\x06")
        if end < 0 or data[4:8] != b"PK\x01\x02":
            raise
        record = list(struct.unpack_from("<4s4H2LH", data, end))
        size, offset, comment_size = record[5:]
        if offset != 4 or end + 22 + comment_size != len(data) or offset + size > end:
            raise ValueError(f"Unexpected optimized JAR layout: {path}")
        central = data[offset : offset + size]
        record[6] = end
        readable = data[:end] + central + struct.pack("<4s4H2LH", *record) + data[end + 22 :]
        return ZipFile(BytesIO(readable))


def prepare(root: Path):
    archive = root / "browser/omni.ja"
    temporary = archive.with_suffix(".patched")
    try:
        with open_archive(archive) as source:
            if source.namelist().count(MANIFEST) != 1:
                raise ValueError("Expected exactly one browser components manifest")
            original = source.read(MANIFEST)
            if hashlib.sha256(original).hexdigest() != MANIFEST_SHA256:
                raise ValueError("Unexpected pinned browser components manifest")
            manifest = original.decode()
            if manifest.count(IDLE_INIT) != 1:
                raise ValueError("Expected one OneCRL idle-startup registration")
            patched = manifest.replace(IDLE_INIT, EARLY_INIT).encode()
            with ZipFile(temporary, "w") as target:
                target.comment = source.comment
                for entry in source.infolist():
                    data = patched if entry.filename == MANIFEST else source.read(entry)
                    target.writestr(entry, data)
        temporary.chmod(archive.stat().st_mode)
        temporary.replace(archive)
    finally:
        temporary.unlink(missing_ok=True)


if __name__ == "__main__":
    prepare(Path(sys.argv[1]))
