"""Transfer reviewed v2 assets on a GitHub runner; signing remains offline."""

import hashlib
import http.client
import json
import os
import pathlib
import re
import shutil
import stat
import subprocess
import tempfile
import zipfile

REPO = "germondai/trawl"
TAG = "v2.0.0"
MAX_FILE = 512 * 1024**2


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def command(args, output=None):
    result = subprocess.run(args, stdout=output or subprocess.PIPE, stderr=subprocess.PIPE, timeout=600)
    require(result.returncode == 0, f"{args[0]} operation failed (exit {result.returncode})")
    return result.stdout


def api(path, method="GET", output=None):
    data = command(["gh", "api", "--method", method, f"repos/{REPO}/{path}"], output)
    if output is not None or not data:
        return None
    require(len(data) < 4 * 1024**2, "Oversized API metadata")
    return json.loads(data)


def valid_file(entry):
    require(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,180}", entry["name"]), "Unsafe asset name")
    require(type(entry["bytes"]) is int and 0 < entry["bytes"] <= MAX_FILE, "Invalid asset size")
    require(re.fullmatch(r"[a-f0-9]{64}", entry["sha256"]), "Invalid asset digest")


def check_file(path, entry):
    valid_file(entry)
    require(path.is_file() and not path.is_symlink(), "Missing regular asset file")
    require(path.stat().st_size == entry["bytes"] and digest(path) == entry["sha256"], "Asset integrity mismatch")


def extract_member(archive_path, entry, output):
    member = entry["ciArtifact"]["member"]
    path = pathlib.PurePosixPath(member)
    require(not path.is_absolute() and ".." not in path.parts and "\\" not in member, "Unsafe artifact member")
    with zipfile.ZipFile(archive_path) as archive:
        matches = [item for item in archive.infolist() if item.filename == member]
        require(len(matches) == 1, "Missing or ambiguous artifact member")
        info = matches[0]
        require(not info.is_dir() and not stat.S_ISLNK(info.external_attr >> 16), "Linked artifact member")
        require(info.file_size == entry["bytes"], "Artifact member size mismatch")
        with archive.open(info) as source, output.open("xb") as target:
            shutil.copyfileobj(source, target, 1024 * 1024)
    check_file(output, entry)


def release_assets(release_id):
    assets = {}
    for page in range(1, 4):
        batch = api(f"releases/{release_id}/assets?per_page=100&page={page}")
        for item in batch:
            require(item["name"] not in assets, "Duplicate release asset name")
            assets[item["name"]] = item
        if len(batch) < 100:
            return assets
    raise ValueError("Too many staged release assets")


def check_draft(release):
    current = api(f"releases/{release['id']}")
    require(current["draft"] and current["tag_name"] == TAG and current["target_commitish"] == release["target_commitish"], "Approved draft state changed")


def upload(path, entry, release):
    check_file(path, entry)
    release_id = release["id"]
    current = release_assets(release_id).get(entry["name"])
    if current is None:
        check_draft(release)
        connection = http.client.HTTPSConnection("uploads.github.com", timeout=120)
        try:
            connection.putrequest("POST", f"/repos/{REPO}/releases/{release_id}/assets?name={entry['name']}")
            connection.putheader("Authorization", "Bearer " + os.environ["GH_TOKEN"])
            connection.putheader("User-Agent", "trawl-release-transfer")
            connection.putheader("Content-Type", "application/octet-stream")
            connection.putheader("Content-Length", str(entry["bytes"]))
            connection.endheaders()
            with path.open("rb") as stream:
                while chunk := stream.read(1024 * 1024):
                    connection.send(chunk)
            response = connection.getresponse()
            require(response.status == 201, f"Asset upload failed (HTTP {response.status})")
            response.read(1024 * 1024)
        finally:
            connection.close()
        current = release_assets(release_id).get(entry["name"])
    require(current is not None and current["size"] == entry["bytes"], "Published asset size mismatch")
    require(current["digest"] == "sha256:" + entry["sha256"], "Published asset digest mismatch")
    print(json.dumps({"uploaded": entry["name"], "sha256": entry["sha256"]}), flush=True)


def download_staged(name, directory, release_id):
    metadata = release_assets(release_id).get(name)
    require(metadata is not None, "Missing staged asset")
    target = directory / name
    with target.open("xb") as stream:
        command(["gh", "api", f"repos/{REPO}/releases/assets/{metadata['id']}", "-H", "Accept: application/octet-stream"], stream)
    return target


def assemble_parts(entry, directory, fetch_part):
    valid_file(entry)
    require(0 < len(entry["parts"]) <= 128, "Invalid part count")
    names = [part["name"] for part in entry["parts"]]
    require(len(names) == len(set(names)), "Duplicate upload parts")
    require(sum(part["bytes"] for part in entry["parts"]) == entry["bytes"], "Upload part sizes mismatch")
    target = directory / entry["name"]
    with target.open("xb") as output:
        for part in entry["parts"]:
            valid_file(part)
            require(part["name"].startswith(entry["name"] + ".upload-part-"), "Unexpected upload part")
            require(part["bytes"] <= 2 * 1024**2, "Oversized upload part")
            source = fetch_part(part["name"])
            check_file(source, part)
            with source.open("rb") as stream:
                shutil.copyfileobj(stream, output, 1024 * 1024)
    check_file(target, entry)
    return target


def main():
    require(os.environ.get("GITHUB_REPOSITORY") == REPO, "Unexpected repository")
    expected = os.environ.get("RELEASE_PLAN_SHA256", "")
    phase = os.environ.get("RELEASE_TRANSFER_PHASE", "")
    require(re.fullmatch(r"[a-f0-9]{64}", expected), "Invalid expected plan digest")
    require(phase in ("native", "android"), "Invalid transfer phase")
    releases = api("releases?per_page=100")
    selected = [item for item in releases if item["tag_name"] == TAG]
    require(len(selected) == 1 and selected[0]["draft"], "Expected one prepared draft release")
    release = selected[0]
    with tempfile.TemporaryDirectory(prefix="trawl-release-") as temporary:
        directory = pathlib.Path(temporary)
        plan_file = download_staged("release-upload-plan.json", directory, release["id"])
        require(plan_file.stat().st_size < 1024**2 and digest(plan_file) == expected, "Release plan integrity mismatch")
        plan = json.loads(plan_file.read_text())
        require(plan["version"] == "2.0.0", "Unexpected release version")
        for key in ("releaseCommit", "nativeCommit"):
            require(re.fullmatch(r"[a-f0-9]{40}", plan[key]), "Invalid source commit")
        require(release["target_commitish"] == plan["releaseCommit"], "Draft release target mismatch")
        require(api("git/ref/heads/main")["object"]["sha"] == plan["releaseCommit"], "Main moved since approval")
        require(type(plan["nativeRunId"]) is int and plan["nativeRunId"] > 0, "Invalid native run ID")
        run = api(f"actions/runs/{plan['nativeRunId']}")
        require(run["conclusion"] == "success" and run["head_sha"] == plan["nativeCommit"], "Native CI identity mismatch")
        trees = [api(f"git/commits/{plan[key]}")["tree"]["sha"] for key in ("releaseCommit", "nativeCommit")]
        require(trees[0] == trees[1], "Native CI source differs from release tree")
        receipts = []
        if phase == "native":
            entries = plan["nativeAssets"]
            require(len(entries) == 10 and len({item["name"] for item in entries}) == 10, "Expected ten native assets")
            require(sum(item["bytes"] for item in entries) < 2 * 1024**3, "Oversized native transfer")
            for entry in entries:
                valid_file(entry)
                origin = entry["ciArtifact"]
                require(type(origin["id"]) is int and origin["id"] > 0, "Invalid artifact ID")
                metadata = api(f"actions/artifacts/{origin['id']}")
                require(not metadata["expired"] and metadata["workflow_run"]["id"] == plan["nativeRunId"], "Artifact run mismatch")
                require(metadata["digest"] == origin["digest"] and metadata["size_in_bytes"] < MAX_FILE, "Artifact integrity metadata mismatch")
                archive = directory / "artifact.zip"
                with archive.open("wb") as stream:
                    api(f"actions/artifacts/{origin['id']}/zip", output=stream)
                require("sha256:" + digest(archive) == origin["digest"], "Artifact archive integrity mismatch")
                target = directory / entry["name"]
                extract_member(archive, entry, target)
                archive.unlink()
                upload(target, entry, release)
                receipts.append({key: entry[key] for key in ("name", "bytes", "sha256")})
            archives = plan["macArchives"]
            require(len(archives) == 2, "Expected two macOS updater archives")
            for entry in archives:
                require(entry["name"] in ("TRAWL_2.0.0_darwin-aarch64.app.tar.gz", "TRAWL_2.0.0_darwin-x86_64.app.tar.gz"), "Unexpected macOS archive name")
                existing = release_assets(release["id"]).get(entry["name"])
                if existing is not None:
                    require(existing["digest"].startswith("sha256:"), "Missing existing archive digest")
                    retained = {"name": entry["name"], "bytes": existing["size"], "sha256": existing["digest"][7:]}
                    valid_file(retained)
                    receipts.append({**retained, "existingArchiveRequiresLocalContentVerification": True})
                    continue
                dmg = next((item for item in entries if item["name"] == entry["dmg"]), None)
                require(dmg is not None and dmg["name"].endswith(".dmg"), "Missing source disk image")
                mount = directory / "mount"
                mount.mkdir()
                try:
                    command(["hdiutil", "attach", "-readonly", "-nobrowse", "-mountpoint", str(mount), str(directory / dmg["name"])])
                    app = mount / "TRAWL.app"
                    command(["codesign", "--verify", "--deep", "--strict", str(app)])
                    target = directory / entry["name"]
                    command(["tar", "--no-xattrs", "--no-acls", "-czf", str(target), "-C", str(mount), "TRAWL.app"])
                finally:
                    command(["hdiutil", "detach", str(mount)])
                    mount.rmdir()
                generated = {"name": entry["name"], "bytes": target.stat().st_size, "sha256": digest(target)}
                upload(target, generated, release)
                receipts.append({**generated, "sourceDmgSha256": dmg["sha256"]})
        else:
            entries = plan["androidAssets"]
            require(len(entries) == 2 and len({entry["name"] for entry in entries}) == 2, "Expected two Android assets")
            for entry in entries:
                require(entry["name"] in ("TRAWL_2.0.0_android-aarch64.apk", "TRAWL_2.0.0_android-armv7.apk"), "Unexpected APK name")
                valid_file(entry)
                existing = release_assets(release["id"]).get(entry["name"])
                if existing is None:
                    target = assemble_parts(entry, directory, lambda name: download_staged(name, directory, release["id"]))
                    upload(target, entry, release)
                else:
                    require(existing["size"] == entry["bytes"] and existing["digest"] == "sha256:" + entry["sha256"], "Existing APK integrity mismatch")
                staged = release_assets(release["id"])
                for part in entry["parts"]:
                    valid_file(part)
                    require(part["name"].startswith(entry["name"] + ".upload-part-"), "Unexpected cleanup part")
                    current = staged.get(part["name"])
                    if current is not None:
                        require(current["digest"] == "sha256:" + part["sha256"] and current["size"] == part["bytes"], "Upload part changed before cleanup")
                        check_draft(release)
                        api(f"releases/assets/{current['id']}", method="DELETE")
                receipts.append({key: entry[key] for key in ("name", "bytes", "sha256")})
        run_id = os.environ.get("GITHUB_RUN_ID", "")
        attempt = os.environ.get("GITHUB_RUN_ATTEMPT", "")
        require(run_id.isdigit() and attempt.isdigit(), "Missing workflow run identity")
        receipt = directory / f"{phase}-upload-receipt-{run_id}-{attempt}.json"
        receipt.write_text(json.dumps({"releaseCommit": plan["releaseCommit"], "nativeCommit": plan["nativeCommit"], "assets": receipts}, indent=2) + "\n")
        entry = {"name": receipt.name, "bytes": receipt.stat().st_size, "sha256": digest(receipt)}
        upload(receipt, entry, release)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        raise SystemExit(f"Release transfer failed: {type(error).__name__}: {error}") from None
