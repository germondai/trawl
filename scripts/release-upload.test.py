"""Offline boundary checks for the one-time release transfer."""

import hashlib
import importlib.util
import pathlib
import tempfile
import unittest
from unittest.mock import patch
import zipfile

spec = importlib.util.spec_from_file_location("release_upload", pathlib.Path(__file__).with_name("release-upload.py"))
transfer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(transfer)


def entry(name, content):
    return {"name": name, "bytes": len(content), "sha256": hashlib.sha256(content).hexdigest()}


class ReleaseTransferTests(unittest.TestCase):
    def test_artifact_integrity_and_member_boundary(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            archive = root / "artifact.zip"
            content = b"verified fixture"
            with zipfile.ZipFile(archive, "w") as output:
                output.writestr("dmg/package.dmg", content)
            record = {**entry("package.dmg", content), "ciArtifact": {"member": "dmg/package.dmg"}}
            transfer.extract_member(archive, record, root / "valid.dmg")
            self.assertEqual((root / "valid.dmg").read_bytes(), content)
            for member in ("../escape", "/absolute", "dmg\\escape"):
                with self.assertRaises(ValueError):
                    transfer.extract_member(archive, {**record, "ciArtifact": {"member": member}}, root / "invalid.dmg")
            with self.assertRaises(ValueError):
                transfer.extract_member(archive, {**record, "sha256": "0" * 64}, root / "corrupt.dmg")

    def test_chunk_assembly_checks_each_part_and_final_bytes(self):
        for corrupt in (False, True):
            with self.subTest(corrupt=corrupt), tempfile.TemporaryDirectory() as temporary:
                root = pathlib.Path(temporary)
                content = b"signed APK fixture"
                parts = [entry(f"app.apk.upload-part-{index}", data) for index, data in enumerate((content[:6], content[6:]))]
                for record, data in zip(parts, (content[:6], content[6:])):
                    (root / record["name"]).write_bytes(data)
                if corrupt:
                    (root / parts[1]["name"]).write_bytes(b"corrupt")
                record = {**entry("app.apk", content), "parts": parts}
                if corrupt:
                    with self.assertRaises(ValueError):
                        transfer.assemble_parts(record, root, lambda name: root / name)
                else:
                    result = transfer.assemble_parts(record, root, lambda name: root / name)
                    self.assertEqual(result.read_bytes(), content)

    def test_draft_rechecked_by_id_before_writing(self):
        expected = {"id": 123, "target_commitish": "approved"}
        allowed = {"draft": True, "tag_name": "v2.0.0", "target_commitish": "approved"}
        with patch.object(transfer, "api", return_value=allowed) as api:
            transfer.check_draft(expected)
            api.assert_called_once_with("releases/123")
        for changed in ({"draft": False}, {"target_commitish": "moved"}, {"tag_name": "wrong"}):
            with self.subTest(changed=changed), patch.object(transfer, "api", return_value={**allowed, **changed}), self.assertRaises(ValueError):
                transfer.check_draft(expected)

    def test_invalid_filenames_and_size_are_rejected(self):
        for name in ("../escape", "app.apk?token=private", "--clobber", "/absolute"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                transfer.valid_file(entry(name, b"fixture"))
        with self.assertRaises(ValueError):
            transfer.valid_file({**entry("app.apk", b"fixture"), "bytes": True})


if __name__ == "__main__":
    unittest.main()
