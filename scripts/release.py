"""Version, verify and publish the standalone AgentX binaries on GitHub."""

import hashlib
import json
import os
import re
import subprocess
import sys
import tarfile
import tempfile
import zipfile
from pathlib import Path
from urllib.parse import quote

ARCHIVES = sorted(
    f"agentx-{system}-{arch}.{suffix}"
    for system, suffix in (("linux", "tar.gz"), ("darwin", "tar.gz"), ("windows", "zip"))
    for arch in ("amd64", "arm64")
)
CHECKSUMS = "SHA256SUMS"
UPGRADE_NOTE = (
    "Start with `agentx start`. Upgrading from the Go version? Back up your data and use "
    "`agentx migrate-v1 <v1.db> --to <new-v2.db>` before starting with the new database."
)


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


def dev_version(base, tags, run, sha):
    # A prerelease of the next patch sorts above the current stable/source build.
    versions = [tuple(map(int, base.split(".")))]
    for tag in tags:
        match = re.fullmatch(r"v(\d+)\.(\d+)\.(\d+)", tag)
        if match:
            versions.append(tuple(map(int, match.groups())))
    major, minor, patch = max(versions)
    return f"{major}.{minor}.{patch + 1}-dev.{int(run)}+g{sha[:12]}"


def plan():
    sha = git("rev-parse", "HEAD")
    if os.environ["GITHUB_EVENT_NAME"] == "workflow_run":
        tag = "dev"
        base = json.loads(Path("packages/cli/package.json").read_text())["version"]
        tags = git("tag", "--merged", "HEAD", "--list", "v*").splitlines()
        version = dev_version(base, tags, os.environ["GITHUB_RUN_NUMBER"], sha)
    else:
        tag = os.environ["GITHUB_REF_NAME"]
        if not tag.startswith("v") or len(tag) == 1 or git("rev-parse", f"refs/tags/{tag}^{{commit}}") != sha:
            raise ValueError("Expected a version tag pointing at the checkout")
        version = tag[1:]
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as out:
        print(f"sha={sha}\ntag={tag}\nversion={version}", file=out)
    print(f"Building {tag} ({version}) at {sha}")


def digest(path):
    with path.open("rb") as data:
        return hashlib.file_digest(data, "sha256").hexdigest()


def prepare_checksums(folder):
    actual = {entry.name for entry in folder.iterdir()} - {CHECKSUMS}
    if actual != set(ARCHIVES):
        raise ValueError(f"Unexpected or missing archives: {sorted(actual ^ set(ARCHIVES))}")
    hashes = {}
    for name in ARCHIVES:
        path = folder / name
        if name.endswith(".zip"):
            with zipfile.ZipFile(path) as z:
                if z.namelist() != ["agentx.exe"] or not z.getinfo("agentx.exe").file_size or z.testzip():
                    raise ValueError(f"Invalid Windows archive: {name}")
        else:
            with tarfile.open(path, "r:gz") as tar:
                members = tar.getmembers()
                if (len(members) != 1 or members[0].name != "agentx" or not members[0].isfile()
                        or not members[0].size or not members[0].mode & 0o111):
                    raise ValueError(f"Invalid executable archive: {name}")
        hashes[name] = digest(path)
    sums = folder / CHECKSUMS
    sums.write_text("".join(f"{value}  {name}\n" for name, value in hashes.items()), encoding="ascii")
    hashes[CHECKSUMS] = digest(sums)
    return hashes


def api(path, method="GET", *, optional=False, **body):
    cmd = ["gh", "api", "--method", method, f"repos/{os.environ['GITHUB_REPOSITORY']}/{path}"]
    if body:
        cmd.extend(["--input", "-"])
    result = subprocess.run(cmd, input=json.dumps(body) if body else None, text=True, capture_output=True)
    if result.returncode:
        if optional and "(HTTP 404)" in result.stderr:
            return None
        raise RuntimeError(f"{method} {path}: {result.stderr.strip()}")
    return json.loads(result.stdout) if result.stdout else None


def check_assets(release, hashes, prefix=""):
    assets = {asset["name"]: asset for asset in release["assets"]}
    for name, value in hashes.items():
        asset = assets.get(prefix + name)
        if not asset or asset["state"] != "uploaded" or asset.get("digest") != f"sha256:{value}":
            raise RuntimeError(f"Missing or mismatched GitHub asset: {prefix}{name}")
    return assets


def move_dev_tag(sha):
    api("git/refs/tags/dev", "PATCH", sha=sha, force=True)


def rotate_dev(release, folder, hashes, version, sha):
    # Keep the previous files usable until every new upload has a verified GitHub digest.
    key = f"{os.environ['GITHUB_RUN_ID']}-{os.environ['GITHUB_RUN_ATTEMPT']}"
    prefix = f"next-{key}-"
    notes = f"Development build {version} from {sha}\n\n{UPGRADE_NOTE}"
    previous = api("git/ref/tags/dev")["object"]["sha"]
    path = f"releases/{release['id']}"
    undo = []
    backups = []
    try:
        with tempfile.TemporaryDirectory(dir=folder) as tmp:
            staged = [Path(tmp, prefix + name) for name in hashes]
            for name, upload in zip(hashes, staged):
                upload.hardlink_to(folder / name)
            subprocess.run(["gh", "release", "upload", "dev", *staged], check=True)
        assets = check_assets(api(path), hashes, prefix)
        if api("git/ref/heads/master")["object"]["sha"] != sha:
            print("A newer master commit arrived during upload. Keeping the previous release.")
            return False
        for name in hashes:
            if name in assets:
                old = f"releases/assets/{assets[name]['id']}"
                api(old, "PATCH", name=f"old-{key}-{name}")
                undo.append((old, name))
                backups.append(old)
            new = f"releases/assets/{assets[prefix + name]['id']}"
            api(new, "PATCH", name=name)
            undo.append((new, prefix + name))
        check_assets(api(path), hashes)
        move_dev_tag(sha)
        try:
            api(path, "PATCH", name=version, target_commitish=sha, prerelease=True,
                make_latest="false", body=notes)
        except Exception:
            move_dev_tag(previous)
            raise
    except Exception:
        for asset, name in reversed(undo):
            api(asset, "PATCH", name=name)
        raise
    finally:
        for asset in api(path)["assets"]:
            if asset["name"].startswith(prefix):
                api(f"releases/assets/{asset['id']}", "DELETE")
    for backup in backups:
        api(backup, "DELETE")
    return True


def publish(folder, tag, version, sha):
    hashes = prepare_checksums(folder)
    if git("rev-parse", "HEAD") != sha:
        raise ValueError("Unexpected publish checkout")
    if tag == "dev":
        if api("git/ref/heads/master")["object"]["sha"] != sha:
            print("Skipping an outdated master build.")
            return
        current = api("releases/tags/dev", optional=True)
        if current:
            if not rotate_dev(current, folder, hashes, version, sha):
                return
        else:
            subprocess.run(["gh", "release", "create", "dev", "--target", sha, "--title", version,
                            "--prerelease", "--latest=false", "--notes", f"Development build {version} from {sha}\n\n{UPGRADE_NOTE}",
                            *(folder / name for name in hashes)], check=True)
    else:
        if tag != f"v{version}" or api(f"commits/{quote(tag, safe='')}")["sha"] != sha:
            raise ValueError("Tag moved after the build")
        subprocess.run(["gh", "release", "create", tag, "--verify-tag", "--title", tag,
                        "--generate-notes", "--notes", UPGRADE_NOTE, "--latest", *(folder / name for name in hashes)], check=True)
    published = api(f"releases/tags/{quote(tag, safe='')}")
    check_assets(published, hashes)
    print(published["html_url"])


if __name__ == "__main__":
    if sys.argv[1:] == ["plan"]:
        plan()
    elif sys.argv[1:] == ["publish"]:
        publish(Path("dist/release"), os.environ["RELEASE_TAG"], os.environ["RELEASE_VERSION"], os.environ["RELEASE_SHA"])
    elif sys.argv[1:] == ["checksums"]:
        prepare_checksums(Path("dist/release"))
    else:
        sys.exit("Expected plan, checksums or publish")
