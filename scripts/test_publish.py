#!/usr/bin/env python3
"""Run the actual nightly publish step against a disposable gh and git."""

import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path

VERSION = "0.1.10-nightly.20261101.1"
TAG = "v" + VERSION
PLANNED, MAIN = "a" * 40, "b" * 40
PRIOR = {
    "id": 1,
    "tag_name": TAG,
    "draft": False,
    "prerelease": False,
    "name": "prior",
    "body": "prior notes",
    "assets": ["archive", "checksums", "manifest"],
}


def fake_gh(args):
    db = Path("state.json")
    state = json.loads(db.read_text())
    releases = state["releases"]
    failure = os.environ["FAIL"]

    def save():
        db.write_text(json.dumps(state))

    if args[:2] == ["release", "create"]:
        assert "--draft" in args
        target = args[args.index("--target") + 1]
        if target == "main":
            target = state["main"]
        assets = []
        releases["2"] = {
            "id": 2,
            "tag_name": args[2],
            "target_commitish": target,
            "draft": True,
            "assets": assets,
        }
        for file in args[args.index("--notes-file") + 2 :]:
            path = Path(file)
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
            assets.append({"name": path.name, "digest": "sha256:" + digest, "state": "uploaded"})
            if failure == "upload":
                save()
                sys.exit(1)
        if failure == "bad digest":
            assets[0]["digest"] = "sha256:wrong"
        if failure == "missing":
            assets.pop()
        if failure == "tag moved":
            state["tag"] = MAIN
        save()
    elif args[:2] == ["release", "view"]:
        assert args[2] == releases["2"]["tag_name"]
        print(2)
    elif args[:2] == ["api", "--paginate"]:
        if failure == "lookup":
            sys.exit(1)
        print(json.dumps(list(releases.values())))
    elif args[:3] == ["api", "repos/test/store/releases/latest", "--jq"]:
        print(1)
    elif args == ["api", "repos/test/store/releases/2"]:
        print(json.dumps(releases["2"]))
    elif args[:4] == ["api", "--silent", "--method", "PATCH"]:
        key = args[4].split("/")[-1]
        values = dict(arg.split("=", 1) for arg in args[6::2])
        assert values["draft"] == "false" and values["target_commitish"] == PLANNED
        tag = values["tag_name"]
        if key == "2" and failure == "promote":
            sys.exit(1)
        if key == "1" and failure == "tag moved during backup":
            state["tag"] = MAIN
        if tag == TAG:
            # GitHub ignores target_commitish if the Git ref already exists.
            state["tag"] = state["tag"] or values["target_commitish"]
            if failure == "tag moved during promotion":
                state["tag"] = MAIN
            if failure == "missing published tag":
                state["tag"] = None
        releases[key].update(tag_name=tag, draft=False, prerelease=values["prerelease"] == "true")
        state["latest"] = values["make_latest"] == "true"
        save()
        if (key == "1" and failure == "interrupted") or (key == "2" and failure == "response lost"):
            sys.exit(1)
    else:
        raise AssertionError(args)


class Publish(unittest.TestCase):
    def setUp(self):
        workflow = (Path(__file__).resolve().parents[1] / ".github/workflows/nightly.yml").read_text()
        step = workflow.split("      - name: Publish the release\n")[1].split("\n      - name:")[0]
        self.assertIn("STORE_SHA: ${{ needs.plan.outputs.store_sha }}", step)
        self.script = textwrap.dedent(step.split("        run: |\n")[1])
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        # No fallback to a real git or gh, even if a fixture fails to start.
        for tool in ("python3", "bash", "jq", "awk", "sha256sum", "find", "sort", "diff"):
            (self.root / tool).symlink_to(shutil.which(tool))
        (self.root / "gh").write_text(Path(__file__).read_text())
        (self.root / "gh").chmod(0o755)
        (self.root / "git").write_text("""#!/bin/sh
[ "$1" = ls-remote ] || exit 2
[ "$FAIL" != "tag lookup" ] || exit 1
target=$(jq -r '.tag // empty' state.json)
if [ "$ANNOTATED" = "yes" ]; then
  printf '%s\\trefs/tags/%s^{}\\n' "$target" "$TAG"
  target=object
fi
if [ -n "$target" ]; then
  printf '%s\\trefs/tags/%s\\n' "$target" "$TAG"
fi
""")
        (self.root / "git").chmod(0o755)
        (self.root / "in/plan").mkdir(parents=True)
        (self.root / "in/plan/plan.json").write_text('{"latest":false}')
        out = self.root / "out"
        out.mkdir()
        (out / "notes.md").write_text("new notes")
        (out / "PATCHES.json").write_text("{}")
        sums = []
        for arch in ("x64", "arm64"):
            name = f"t3-{VERSION}-linux-{arch}.tar.gz"
            (out / name).write_text(arch)
            sums.append(f"{hashlib.sha256(arch.encode()).hexdigest()}  {name}\n")
        (out / "SHA256SUMS").write_text("".join(sums))

    def publish(self, *, existing=True, tag=PLANNED, fail="", ok=False, **inputs):
        db = self.root / "state.json"
        db.write_text(
            json.dumps(
                {"tag": tag, "main": MAIN, "releases": {"1": PRIOR} if existing else {}, "latest": True}
            )
        )
        env = {
            "PATH": str(self.root),
            "HOME": str(self.root),
            "RUNNER_TEMP": str(self.root),
            "GITHUB_REPOSITORY": "test/store",
            "GITHUB_RUN_ID": "12",
            "GITHUB_RUN_ATTEMPT": "3",
            "STORE_SHA": PLANNED,
            "VERSION": VERSION,
            "TAG": TAG,
            "REPLACE": str(existing).lower(),
            "SERVER_STATE": "built",
            "SERVER_ARM64_STATE": "built",
            "ANDROID_RESULT": "skipped",
            "DESKTOP_STATE": "not-needed",
            "DESKTOP_FROM": "",
            "FAIL": fail,
        }
        result = subprocess.run(
            ["bash", "-c", self.script],
            cwd=self.root,
            env={**env, **inputs},
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertEqual(result.returncode == 0, ok, result.stdout + result.stderr)
        return json.loads(db.read_text())

    def test_new_and_surviving_tags_use_the_planned_commit(self):
        for tag in [None, PLANNED]:
            state = self.publish(existing=False, tag=tag, ok=True)
            self.assertEqual(state["tag"], PLANNED)
            self.assertEqual(state["releases"]["2"]["target_commitish"], PLANNED)
            self.assertFalse(state["latest"])
        self.publish(ANNOTATED="yes", ok=True)

    def test_refuse_mismatch_or_failed_lookup_before_upload(self):
        for existing in [False, True]:
            state = self.publish(existing=existing, tag=MAIN)
            self.assertEqual(state["tag"], MAIN)
            self.assertNotIn("2", state["releases"])
        for inputs in [
            {"fail": "lookup"},
            {"fail": "tag lookup"},
            {"STORE_SHA": ""},
            {"REPLACE": "false"},
            {"SERVER_STATE": "failed"},
            {"ANDROID_RESULT": "success"},
            {"DESKTOP_STATE": "built"},
        ]:
            self.assertEqual(self.publish(**inputs)["releases"], {"1": PRIOR})

    def test_partial_file_listing_fails_before_upload(self):
        for tool in ("find", "sort"):
            with self.subTest(tool=tool), tempfile.TemporaryDirectory() as overrides:
                stub = Path(overrides) / tool
                stub.write_text("#!/bin/sh\nprintf '%s\\n' PATCHES.json SHA256SUMS\nexit 1\n")
                stub.chmod(0o755)
                state = self.publish(PATH=f"{overrides}:{self.root}")
                self.assertEqual(state["releases"], {"1": PRIOR})

    def test_tag_move_during_backup_blocks_promotion(self):
        state = self.publish(fail="tag moved during backup")
        self.assertEqual(state["tag"], MAIN)
        self.assertEqual(
            state["releases"]["1"], dict(PRIOR, tag_name=f"recovery-{TAG}-12-3", prerelease=True)
        )
        self.assertTrue(state["releases"]["2"]["draft"])

    def test_publication_requires_a_matching_tag_after_promotion(self):
        for failure, target in [("tag moved during promotion", MAIN), ("missing published tag", None)]:
            with self.subTest(failure=failure):
                state = self.publish(existing=False, tag=None, fail=failure)
                self.assertEqual(state["tag"], target)
                self.assertFalse(state["releases"]["2"]["draft"])

    def test_interrupted_or_unverified_upload_leaves_public_release_in_place(self):
        for fail in ["upload", "bad digest", "missing", "tag moved"]:
            with self.subTest(fail=fail):
                state = self.publish(fail=fail)
                self.assertEqual(state["releases"]["1"], PRIOR)
                self.assertTrue(state["releases"]["2"]["draft"])
                self.assertEqual(state["tag"], MAIN if fail == "tag moved" else PLANNED)

    def test_all_products_and_metadata_are_staged_together(self):
        for name in ("T3-Code-Nightly-x86_64.AppImage", "nightly-linux.yml", f"t3code-preview-{VERSION}.apk"):
            (self.root / "out" / name).write_text(name)
        (self.root / "in/plan/plan.json").write_text('{"latest":true}')
        state = self.publish(ANDROID_RESULT="success", DESKTOP_STATE="built", ok=True)
        self.assertTrue(state["latest"])
        self.assertEqual(
            {a["name"] for a in state["releases"]["2"]["assets"]},
            {f.name for f in (self.root / "out").iterdir()} - {"notes.md"},
        )

    def test_failed_promotion_restores_original_and_latest(self):
        state = self.publish(fail="promote")
        self.assertEqual(state["releases"]["1"], PRIOR)
        self.assertTrue(state["releases"]["2"]["draft"])
        self.assertTrue(state["latest"])
        self.assertEqual(state["tag"], PLANNED)

    def test_cutover_preserves_downloads_even_on_interrupt_or_lost_response(self):
        for fail in ["interrupted", "response lost", ""]:
            with self.subTest(fail=fail):
                state = self.publish(fail=fail, ok=not fail)
                self.assertEqual(state["tag"], PLANNED)
                backup = dict(PRIOR, tag_name=f"recovery-{TAG}-12-3", prerelease=True)
                self.assertEqual(state["releases"]["1"], backup)
                new = state["releases"]["2"]
                self.assertEqual(new["draft"], fail == "interrupted")
                if not new["draft"]:
                    self.assertEqual(new["tag_name"], TAG)
                    self.assertEqual(len(new["assets"]), 4)
                    self.assertFalse(state["latest"])


if __name__ == "__main__":
    if Path(sys.argv[0]).name == "gh":
        fake_gh(sys.argv[1:])
    else:
        unittest.main()
