#!/usr/bin/env python3
"""Run the actual nightly publish step against a disposable gh and git."""

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path

VERSION = "0.1.10-nightly.20261101.1"
TAG = "v" + VERSION
FIX_BASE = "v0.1.19-nightly.20261231.7058"
FIX_VERSION = "0.1.19-nightly.20261231.705801"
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

    if "pingdotgg/t3code" in args:
        # Upstream knows only the upstream tag, never the version of a fix build.
        assert args[:3] == ["release", "view", os.environ["UPSTREAM_TAG"]], args
        print("upstream notes")
    elif args[:2] == ["release", "download"]:
        assert args[2] == FIX_BASE and "PATCHES.json" in args, args
        report = {"version": FIX_BASE[1:], "upstreamTag": FIX_BASE, "server": "built", "applied": [], "skipped": [], "notices": []}
        Path(args[args.index("--output") + 1]).write_text(json.dumps(report))
    elif args[:2] == ["release", "create"]:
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
        listed = json.dumps(list(releases.values()))
        if "--jq" in args:
            jq = ["jq", "-c", args[args.index("--jq") + 1]]
            listed = subprocess.run(jq, input=listed, text=True, capture_output=True, check=True).stdout
        print(listed)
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
        if tag == os.environ["TAG"]:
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


WORKFLOW = Path(__file__).resolve().parents[1] / ".github/workflows/nightly.yml"


class FixBuild(unittest.TestCase):
    """Runs each script of the publish job in order, for a fix build of nightly 7058."""

    STEPS = (
        "Verify build-stage patch apply",
        "Collect the server archives",
        "Collect the desktop app",
        "Write the report",
        "Publish the release",
    )

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = root = Path(tmp.name)
        for tool in """python3 bash jq awk sha256sum find sort diff tar gzip mkdir mktemp
                       cp mv rm ls wc""".split():
            (root / tool).symlink_to(shutil.which(tool))
        (root / "sleep").write_text("#!/bin/sh\n")
        (root / "sleep").chmod(0o755)
        node = subprocess.run(["node", "-p", "process.execPath"], text=True, capture_output=True, check=True)
        (root / "node").symlink_to(node.stdout.strip())
        (root / "gh").write_text(Path(__file__).read_text())
        (root / "gh").chmod(0o755)
        (root / "git").write_text("""#!/bin/sh
[ "$1" = ls-remote ] || exit 2
target=$(jq -r '.tag // empty' state.json)
[ -z "$target" ] || printf '%s\\trefs/tags/%s\\n' "$target" "$TAG"
""")
        (root / "git").chmod(0o755)
        (root / "scripts").mkdir()
        shutil.copy(Path(__file__).with_name("store.ts"), root / "scripts")

        def put(name, value):
            file = root / "in" / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(value if isinstance(value, str) else json.dumps(value))

        put("plan/plan.json", {"needed": True, "tag": FIX_BASE, "version": FIX_VERSION, "latest": True})
        put("plan/apply.json", {"applied": [], "skipped": [], "failed": [], "server": True, "mobile": True})
        put("plan/notices.json", [])
        for job in ("server", "server-arm64", "desktop", "android"):
            put(f"apply-ok-{job}/apply-{job}.json", {})
        (root / "top").mkdir()
        (root / "top/t3").write_text("t3")
        for job, arch in (("server", "x64"), ("server-arm64", "arm64")):
            put(f"{job}/x", "")
            archive = root / "in" / job / f"t3-{FIX_VERSION}-linux-{arch}.tar.gz"
            subprocess.run(["tar", "-czf", archive, "-C", root, "top"], check=True)
        put("desktop/T3-Code-Nightly-x86_64.AppImage", "app")
        put("desktop/nightly-linux.yml", f"version: {FIX_VERSION}")
        put(f"android/t3code-preview-{FIX_VERSION}.apk", "apk")

    def publish(self, *, tag=f"v{FIX_VERSION}", upstream_tag=FIX_BASE, steps=STEPS, **results):
        base = dict(PRIOR, tag_name=FIX_BASE, assets=[{"name": "PATCHES.json"}])
        db = self.root / "state.json"
        db.write_text(json.dumps({"tag": None, "main": MAIN, "releases": {"1": base}, "latest": False}))
        env = {
            "PATH": str(self.root),
            "HOME": str(self.root),
            "RUNNER_TEMP": str(self.root),
            "GITHUB_OUTPUT": str(self.root / "output"),
            "GITHUB_REPOSITORY": "test/store",
            "GITHUB_RUN_ID": "12",
            "GITHUB_RUN_ATTEMPT": "3",
            "UPSTREAM": "pingdotgg/t3code",
            "STORE_SHA": PLANNED,
            "REPLACE": "false",
            "VERSION": tag[1:],
            "TAG": tag,
            "UPSTREAM_TAG": upstream_tag,
            "FAIL": "",
            **{f"{job}_RESULT": "success" for job in ("SERVER", "SERVER_ARM64", "DESKTOP", "ANDROID")},
            **results,
        }
        workflow = WORKFLOW.read_text()
        for name in steps:
            (self.root / "output").write_text("")
            step = workflow.split(f"      - name: {name}\n")[1].split("\n      - ")[0]
            script = textwrap.dedent(step.split("        run: |\n")[1])
            script = re.sub(r"\$\{\{ steps\.desktop\.outputs\.(\w+) \}\}", lambda m: env.get(f"DESKTOP_{m[1].upper()}", ""), script)
            result = subprocess.run(
                ["bash", "-e", "-c", script], cwd=self.root, env=env, text=True, capture_output=True, check=False
            )
            if result.returncode:
                return name, result.stdout + result.stderr, json.loads(db.read_text())
            outputs = dict(line.split("=", 1) for line in (self.root / "output").read_text().splitlines())
            if name == "Collect the server archives":
                env.update(SERVER_STATE=outputs["state"], SERVER_ARM64_STATE=outputs["arm64_state"])
            if name == "Collect the desktop app":
                env.update(DESKTOP_STATE=outputs["state"], DESKTOP_FROM=outputs.get("from", ""))
        return None, "", json.loads(db.read_text())

    def test_a_fix_publishes_as_latest_with_both_identities(self):
        failed, log, state = self.publish()
        self.assertIsNone(failed, log)
        new = state["releases"]["2"]
        self.assertEqual((new["tag_name"], new["draft"], state["latest"]), (f"v{FIX_VERSION}", False, True))
        self.assertEqual(state["releases"]["1"]["tag_name"], FIX_BASE)
        self.assertEqual(
            {asset["name"] for asset in new["assets"]},
            {
                "PATCHES.json",
                "SHA256SUMS",
                "T3-Code-Nightly-x86_64.AppImage",
                "nightly-linux.yml",
                f"t3-{FIX_VERSION}-linux-arm64.tar.gz",
                f"t3-{FIX_VERSION}-linux-x64.tar.gz",
                f"t3code-preview-{FIX_VERSION}.apk",
            },
        )
        report = json.loads((self.root / "out/PATCHES.json").read_text())
        self.assertEqual((report["version"], report["upstreamTag"]), (FIX_VERSION, FIX_BASE))
        self.assertFalse(report["needsRepair"])

    def test_a_fix_with_a_failed_job_publishes_nothing(self):
        for job in ("SERVER", "SERVER_ARM64", "DESKTOP", "ANDROID"):
            for result in ("failure", "cancelled", *(["skipped"] if job != "ANDROID" else [])):
                with self.subTest(job=job, result=result):
                    failed, log, state = self.publish(**{f"{job}_RESULT": result})
                    self.assertEqual(failed, "Verify build-stage patch apply")
                    self.assertIn("refusing to publish", log)
                    self.assertEqual(list(state["releases"]), ["1"])

    def test_a_fix_with_no_phone_patch_publishes(self):
        failed, log, state = self.publish(ANDROID_RESULT="skipped")
        self.assertIsNone(failed, log)
        self.assertNotIn(f"t3code-preview-{FIX_VERSION}.apk", {a["name"] for a in state["releases"]["2"]["assets"]})

    def test_a_base_build_still_publishes_after_a_failed_job(self):
        failed, log, _ = self.publish(
            tag=FIX_BASE, steps=self.STEPS[:1], SERVER_RESULT="failure", DESKTOP_RESULT="skipped"
        )
        self.assertIsNone(failed, log)

    def test_each_source_checkout_uses_the_upstream_tag(self):
        workflow = WORKFLOW.read_text()
        tags = re.findall(r'git fetch .* origin "refs/tags/\$\{\{ (.+?) \}\}"', workflow)
        self.assertEqual(tags, ["steps.plan.outputs.tag"] + ["needs.plan.outputs.tag"] * 4)
        self.assertEqual(workflow.count("      VERSION: ${{ needs.plan.outputs.version }}\n"), 5)
        # Upstream's own archive has the upstream version in its name, ours has the store version.
        for arch in ("x64", "arm64"):
            self.assertIn(f'archive="t3-${{TAG#v}}-linux-{arch}.tar.gz"', workflow)
            self.assertIn(f'tar -xzf "release-cli/t3-$VERSION-linux-{arch}.tar.gz"', workflow)


class Publish(unittest.TestCase):
    def setUp(self):
        workflow = WORKFLOW.read_text()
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
