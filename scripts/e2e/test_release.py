"""Run the publication logic against real archives and a local model of GitHub assets."""

import io
import os
import tarfile
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from scripts import release

SHA = "a" * 40
OLD = "b" * 40
VERSION = "2.0.1-dev.12+gaaaaaaaaaaaa"


class ReleaseTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)
        self.env = patch.dict(os.environ, GITHUB_RUN_ID="12", GITHUB_RUN_ATTEMPT="1")
        self.env.start()
        self.addCleanup(self.env.stop)

    def archives(self):
        for name in release.ARCHIVES:
            if name.endswith(".zip"):
                with zipfile.ZipFile(self.folder / name, "w") as z:
                    z.writestr("agentx.exe", name)
            else:
                with tarfile.open(self.folder / name, "w:gz") as tar:
                    info = tarfile.TarInfo("agentx")
                    info.mode, info.size = 0o755, len(name)
                    tar.addfile(info, io.BytesIO(name.encode()))
        return release.prepare_checksums(self.folder)

    def test_version_is_above_package_and_reachable_stable_tags(self):
        self.assertEqual(release.dev_version("2.0.0", ["v0.0.5", "v2.0.1-rc.1"], "12", SHA), VERSION)
        self.assertEqual(release.dev_version("2.0.0", ["v2.9.3", "v2.10.1"], 13, SHA),
                         "2.10.2-dev.13+gaaaaaaaaaaaa")

    def test_pushed_tag_binds_checkout_and_version(self):
        output = self.folder / "output"
        with patch.dict(os.environ, GITHUB_EVENT_NAME="push", GITHUB_REF_NAME="v2.1.0", GITHUB_OUTPUT=str(output)):
            with patch.object(release, "git", side_effect=[SHA, OLD]):
                with self.assertRaisesRegex(ValueError, "tag"):
                    release.plan()
            self.assertFalse(output.exists())
            with patch.object(release, "git", return_value=SHA) as git:
                release.plan()
                git.assert_called_with("rev-parse", "refs/tags/v2.1.0^{commit}")
            self.assertEqual(output.read_text().splitlines(), [f"sha={SHA}", "tag=v2.1.0", "version=2.1.0"])

    def test_requires_six_valid_archives_and_matching_checksums(self):
        hashes = self.archives()
        sums = (self.folder / release.CHECKSUMS).read_text().splitlines()
        self.assertEqual(len(sums), 6)
        for line in sums:
            sha, name = line.split("  ")
            self.assertEqual(sha, hashes[name])
        bad = self.folder / "agentx-windows-arm64.zip"
        with zipfile.ZipFile(bad, "w") as z:
            z.writestr("subfolder/agentx.exe", "bad")
        with self.assertRaisesRegex(ValueError, "Invalid Windows archive"):
            release.prepare_checksums(self.folder)
        bad.unlink()
        with self.assertRaisesRegex(ValueError, "missing archives"):
            release.prepare_checksums(self.folder)

    def test_versioned_release_requires_the_original_remote_tag(self):
        hashes = self.archives()
        assets = [{"name": name, "state": "uploaded", "digest": f"sha256:{sha}"} for name, sha in hashes.items()]
        with (patch.object(release, "git", return_value=SHA),
              patch.object(release, "api", side_effect=[{"sha": OLD}, {"sha": SHA},
                                                      {"assets": assets, "html_url": "release"}]),
              patch.object(release.subprocess, "run") as create):
            with self.assertRaisesRegex(ValueError, "Tag moved"):
                release.publish(self.folder, "v2.1.0", "2.1.0", SHA)
            create.assert_not_called()
            release.publish(self.folder, "v2.1.0", "2.1.0", SHA)
            cmd = create.call_args.args[0]
            self.assertEqual(cmd[:5], ["gh", "release", "create", "v2.1.0", "--verify-tag"])
            self.assertIn("--latest", cmd)
            self.assertNotIn("--prerelease", cmd)
            self.assertEqual({p.name for p in cmd if isinstance(p, Path)}, set(hashes))

    def test_dev_rollover_verifies_staging_and_restores_old_assets_on_failure(self):
        hashes = self.archives()
        for outcome in ("success", "stale", "corrupt", "failed_metadata"):
            with self.subTest(outcome=outcome):
                tag, title = OLD, "old"
                assets = {i: {"id": i, "name": name, "digest": "sha256:old", "state": "uploaded"}
                          for i, name in enumerate(hashes)}
                original = {i: dict(a) for i, a in assets.items()}

                def upload(cmd, check):
                    self.assertEqual(cmd[:4], ["gh", "release", "upload", "dev"])
                    for i, file in enumerate(cmd[4:], 100):
                        sha = "bad" if outcome == "corrupt" else release.digest(file)
                        assets[i] = {"id": i, "name": file.name, "digest": f"sha256:{sha}", "state": "uploaded"}

                def api(path, method="GET", **kwargs):
                    nonlocal tag, title
                    if path == "git/ref/tags/dev":
                        return {"object": {"sha": tag}}
                    if path == "git/ref/heads/master":
                        return {"object": {"sha": OLD if outcome == "stale" and 100 in assets else SHA}}
                    if path == "git/refs/tags/dev":
                        self.assertTrue(kwargs["force"])
                        tag = kwargs["sha"]
                    elif path.startswith("releases/assets/"):
                        key = int(path.split("/")[-1])
                        if method == "DELETE":
                            del assets[key]
                        else:
                            self.assertNotIn(kwargs["name"], {a["name"] for a in assets.values()})
                            assets[key]["name"] = kwargs["name"]
                    elif path in ("releases/tags/dev", "releases/123"):
                        if method == "PATCH":
                            if outcome == "failed_metadata":
                                raise RuntimeError("simulated failure")
                            self.assertTrue(kwargs["prerelease"])
                            self.assertEqual(kwargs["make_latest"], "false")
                            title = kwargs["name"]
                        return {"id": 123, "assets": list(assets.values()), "html_url": "dev"}
                    else:
                        self.fail(path)

                with (patch.object(release, "git", return_value=SHA),
                      patch.object(release, "api", side_effect=api),
                      patch.object(release.subprocess, "run", side_effect=upload)):
                    if outcome in ("corrupt", "failed_metadata"):
                        with self.assertRaisesRegex(RuntimeError, "mismatched|simulated failure"):
                            release.publish(self.folder, "dev", VERSION, SHA)
                    else:
                        release.publish(self.folder, "dev", VERSION, SHA)
                if outcome == "success":
                    self.assertEqual((tag, title), (SHA, VERSION))
                    self.assertEqual({a["name"]: a["digest"] for a in assets.values()},
                                     {name: "sha256:" + sha for name, sha in hashes.items()})
                else:
                    self.assertEqual((tag, title), (OLD, "old"))
                    self.assertEqual(assets, original)
