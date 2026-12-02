import hashlib
import importlib.util
from pathlib import Path
import struct
import tempfile
import unittest
from unittest import mock
from zipfile import ZipFile


spec = importlib.util.spec_from_file_location("prepare", Path(__file__).with_name("prepare-onecrl.py"))
prepare = importlib.util.module_from_spec(spec)
spec.loader.exec_module(prepare)


class OneCRLStartupTests(unittest.TestCase):
    def make_archive(self, root, manifest, optimized):
        archive = root / "browser/omni.ja"
        archive.parent.mkdir()
        with ZipFile(archive, "w") as target:
            target.writestr(prepare.MANIFEST, manifest)
            target.writestr("unrelated", b"unchanged")
        if optimized:
            data = archive.read_bytes()
            end = data.rfind(b"PK\x05\x06")
            record = list(struct.unpack_from("<4s4H2LH", data, end))
            size, offset = record[5:7]
            central = bytearray(data[offset:end])
            cursor = 0
            while cursor < len(central):
                local_offset = struct.unpack_from("<L", central, cursor + 42)[0]
                struct.pack_into("<L", central, cursor + 42, local_offset + 4 + size)
                name, extra, comment = struct.unpack_from("<3H", central, cursor + 28)
                cursor += 46 + name + extra + comment
            record[6] = 4
            archive.write_bytes(struct.pack("<L", 4 + size) + central + data[:offset] + struct.pack("<4s4H2LH", *record))
        return archive

    def test_preserves_resources_in_standard_and_optimized_archives(self):
        for optimized in (False, True):
            with self.subTest(optimized=optimized), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                manifest = prepare.IDLE_INIT.encode()
                archive = self.make_archive(root, manifest, optimized)
                pinned = hashlib.sha256(manifest).hexdigest()
                with mock.patch.object(prepare, "MANIFEST_SHA256", pinned):
                    prepare.prepare(root)
                with ZipFile(archive) as target:
                    self.assertEqual(target.read("unrelated"), b"unchanged")
                    self.assertEqual(target.read(prepare.MANIFEST), prepare.EARLY_INIT.encode())
                self.assertEqual(list(root.rglob("*.patched")), [])

    def test_unexpected_source_is_not_modified(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            archive = self.make_archive(root, b"unexpected source", True)
            original = archive.read_bytes()
            with self.assertRaisesRegex(ValueError, "Unexpected pinned browser"):
                prepare.prepare(root)
            self.assertEqual(archive.read_bytes(), original)
            self.assertEqual(list(root.rglob("*.patched")), [])


if __name__ == "__main__":
    unittest.main()
