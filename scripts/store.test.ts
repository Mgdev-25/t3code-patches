// Run with: node --test scripts/*.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, matchesGlob, resolve } from "node:path";

import {
  ambiguousHunk,
  androidVersionCode,
  buildReport,
  checkAppUpdateYml,
  checkDesktopManifest,
  compareNightly,
  desktopState,
  formatApplyFailureSummary,
  isPublishedServerBaseline,
  lastDesktopRelease,
  movedHunks,
  parseSkipInput,
  parseUpdateManifest,
  patchChangeLines,
  preserveSameTagMergedNotices,
  previousReportTags,
  releaseNotes,
  partsOf,
  patchPaths,
  refusalOf,
  releasesToPrune,
  selectPreviousBaseline,
  selectTarget,
  splitStoreTag,
  syncEntries,
  validateList,
  type ApplyResult,
  type PatchList,
  type PrState,
  type Release,
  type UpstreamEntry,
} from "./store.ts";

const SHA = "a".repeat(40);
const release = (tagName: string, publishedAt: string): Release => ({ tagName, publishedAt });
const upstream = [
  release("v0.1.10-nightly.20261115.4723", "2026-11-15T05:48:22Z"),
  release("v0.1.10-nightly.20261114.4709", "2026-11-14T23:19:43Z"),
  release("v0.1.9", "2026-11-01T00:00:00Z"),
];

test("a manual plan publishes the newest upstream nightly as latest", () => {
  const plan = selectTarget({ upstream, store: [upstream[1]!], tag: "v0.1.10-nightly.20261115.4723" });
  assert.deepEqual(plan, {
    needed: true,
    tag: "v0.1.10-nightly.20261115.4723",
    version: "0.1.10-nightly.20261115.4723",
    latest: true,
  });
});

test("a manual plan does nothing when the store has the nightly", () => {
  assert.equal(selectTarget({ upstream, store: [upstream[0]!], tag: upstream[0]!.tagName }).needed, false);
});

test("plan can publish an older nightly that does not become the latest release", () => {
  const plan = selectTarget({ upstream, store: [upstream[0]!], tag: "v0.1.10-nightly.20261114.4709" });
  assert.equal(plan.needed, true);
  assert.equal(plan.latest, false);
});

test("plan refuses a tag that upstream did not publish", () => {
  assert.throws(() => selectTarget({ upstream, store: [], tag: "v0.1.10-nightly.20261116.9999" }));
});

test("replace publishes a nightly again, and only one that the run names", () => {
  assert.equal(
    selectTarget({ upstream, store: [upstream[0]!], tag: upstream[0]!.tagName, replace: true }).needed,
    true,
  );
  assert.throws(() => selectTarget({ upstream, store: [upstream[0]!], replace: true }), /replace needs a tag/);
});

test("nightly order uses the version core, then the date, then the build number", () => {
  assert.ok(compareNightly("v0.1.10-nightly.20261115.4723", "v0.1.10-nightly.20261114.4730") > 0);
  assert.ok(compareNightly("v0.1.10-nightly.20261115.4700", "v0.1.10-nightly.20261115.4723") < 0);
  assert.ok(compareNightly("v0.1.20-nightly.20270104.7300", "v0.1.19-nightly.20270105.7400") > 0);
});

// The real release lists of 2026-12-31, keyed by API path. The Shell wake gate tests hold the same file.
type RawRelease = {
  tag_name: string;
  target_commitish: string;
  published_at: string | null;
  draft: boolean;
  prerelease: boolean;
};
type Replies = Record<string, RawRelease | RawRelease[]>;
const UP = "repos/pingdotgg/t3code/releases";
const STORE_LIST = "repos/Mgdev-25/t3code-patches/releases?per_page=100";
const REAL_LISTS = readFileSync(resolve("scripts/fixtures/releases-2026-12-31.json"), "utf8");
const N7058 = "v0.1.19-nightly.20261231.7058";
const N6805 = "v0.1.18-nightly.20261226.6805";
const STABLE_19 = "c".repeat(40);
const raw = (tag_name: string, target_commitish: string, published_at = "2027-01-05T10:00:00Z"): RawRelease => ({
  tag_name,
  target_commitish,
  published_at,
  draft: false,
  prerelease: false,
});
const nightlyAt = (index: number) => raw(`v0.1.20-nightly.20270106.${7500 + index}`, String(index).padStart(40, "0"));

/** The real lists, with `upstream` releases put on top and other changes. */
function lists(change: { upstream?: RawRelease[]; latest?: RawRelease; store?: RawRelease[] } = {}): Replies {
  const replies = JSON.parse(REAL_LISTS) as Replies;
  const pages = [1, 2, 3, 4, 5].map((page) => `${UP}?per_page=100&page=${page}`);
  const all = [...(change.upstream ?? []), ...pages.flatMap((page) => replies[page] as RawRelease[])];
  pages.forEach((page, index) => (replies[page] = all.slice(index * 100, index * 100 + 100)));
  if (change.latest) replies[`${UP}/latest`] = change.latest;
  replies[STORE_LIST] = [...(change.store ?? []), ...(replies[STORE_LIST] as RawRelease[])];
  return replies;
}

/** Runs the real script with a fake gh that answers from `replies` and logs each call. */
function storeRun(replies: Replies, ...args: string[]) {
  const root = mkdtempSync(join(tmpdir(), "store-lists-"));
  try {
    writeFileSync(join(root, "replies.json"), JSON.stringify(replies));
    writeFileSync(join(root, "patches.json"), JSON.stringify({ keepDays: 10, upstream: [], own: [] }));
    writeFileSync(join(root, "calls"), "");
    writeFileSync(join(root, "gh"), `#!/bin/bash
printf '%s\\n' "$*" >> calls
[ "$1" = release ] && exit 0
shift
[ "$1" = --paginate ] && shift
jq -e --arg path "$1" '.[$path] // error("HTTP 404")' replies.json | jq -c "$3"
exit "\${PIPESTATUS[0]}"
`, { mode: 0o755 });
    const run = spawnSync(process.execPath, [resolve("scripts/store.ts"), ...args], {
      cwd: root,
      encoding: "utf8",
      env: { PATH: `${root}:/usr/bin:/bin`, GITHUB_REPOSITORY: "Mgdev-25/t3code-patches" },
    });
    const calls = readFileSync(join(root, "calls"), "utf8").trim().split("\n");
    return { status: run.status, stderr: run.stderr, calls, result: run.status === 0 ? JSON.parse(run.stdout) : null };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const planRun = (replies: Replies, ...args: string[]) => storeRun(replies, "plan", "--out", "plan.json", ...args);

test("the real lists give base 6805, which needs no build because 7058 is higher", () => {
  const { result } = planRun(lists());
  assert.deepEqual([result.tag, result.needed, result.latest], [N6805, false, false]);
  assert.match(result.reason, /^not needed: the store has v0\.1\.19-nightly\.20261231\.7058$/);

  // Also when the release of 6805 is gone.
  const gone = lists();
  gone[STORE_LIST] = (gone[STORE_LIST] as RawRelease[]).filter((item) => item.tag_name !== N6805);
  assert.equal(planRun(gone).result.needed, false);

  // A newer nightly alone starts no build.
  assert.equal(planRun(lists({ upstream: [nightlyAt(1)] })).result.needed, false);
});

test("a new stable chooses its nightly twin, also at position 150 of the list", () => {
  const stable = raw("v0.1.19", STABLE_19, "2027-01-05T12:00:00Z");
  const twins = [
    raw("v0.1.19-nightly.20270105.7402", STABLE_19),
    raw("v0.1.19-nightly.20270105.7400", STABLE_19),
  ];
  const twin = twins[0]!.tag_name;
  for (const newer of [0, 148]) {
    const upstream = [...Array.from({ length: newer }, (_, i) => nightlyAt(newer - i)), stable, ...twins];
    const replies = lists({ upstream, latest: stable });
    if (newer) assert.equal((replies[`${UP}?per_page=100&page=2`] as RawRelease[])[49]!.tag_name, twin);
    const expected = { needed: true, tag: twin, version: twin.slice(1), latest: true };
    assert.deepEqual(planRun(replies).result, expected);
    // The wake gate starts the run with the tag. The result is the same.
    assert.deepEqual(planRun(replies, "--tag", twin).result, expected);
    // A store on a 0.1.20 nightly never goes back.
    replies[STORE_LIST] = [nightlyAt(1), ...(replies[STORE_LIST] as RawRelease[])];
    assert.equal(planRun(replies).result.needed, false);
  }
});

test("a stable with no twin ends green, a failed read does not", () => {
  const lonely = planRun(lists({ latest: raw("v0.1.19", STABLE_19) }));
  assert.equal(lonely.status, 0, lonely.stderr);
  assert.equal(lonely.result.needed, false);
  assert.match(lonely.result.reason, /not needed: stable v0\.1\.19 has no nightly of the same commit/);

  const broken: Array<[string, (replies: Replies) => void, RegExp]> = [
    ["a failed latest read", (replies) => delete replies[`${UP}/latest`], /HTTP 404/],
    ["a failed page", (replies) => delete replies[`${UP}?per_page=100&page=3`], /HTTP 404/],
    ["an empty page", (replies) => (replies[`${UP}?per_page=100&page=2`] = []), /page=2 gave no release/],
    ["an empty store list", (replies) => (replies[STORE_LIST] = []), /store release list has no release/],
    ["a beta as latest", (replies) => (replies[`${UP}/latest`] = raw("android-beta-884", "main")), /android-beta-884 is not a published stable/],
    ["a stable that names a branch", (replies) => (replies[`${UP}/latest`] = raw("v0.1.19", "main")), /names no commit/],
  ];
  for (const [name, change, message] of broken) {
    const replies = lists();
    change(replies);
    const run = planRun(replies);
    assert.equal(run.status, 1, name);
    assert.match(run.stderr, message, name);
  }
});

test("a fix keeps the base of the highest store version and gets a higher version", () => {
  // Upstream has no nightly after 31 December yet, so a stable can still come from …20261231.7084.
  assert.match(planRun(lists(), "--fix").stderr, /must wait until upstream has a nightly with a later date/);
  assert.equal(planRun(lists({ upstream: [raw("v0.1.19-nightly.20261231.7084", STABLE_19)] }), "--fix").status, 1);

  const upstream = [raw("v0.1.19-nightly.20270101.7097", STABLE_19)];
  const first = { needed: true, tag: N7058, version: "0.1.19-nightly.20261231.705801", latest: true };
  assert.deepEqual(planRun(lists({ upstream }), "--fix").result, first);
  const second = planRun(lists({ upstream, store: [raw(`${N7058}01`, "main")] }), "--fix").result;
  assert.deepEqual(second, { ...first, version: "0.1.19-nightly.20261231.705802" });
  assert.match(planRun(lists({ upstream, store: [raw(`${N7058}99`, "main")] }), "--fix").stderr, /already has 99 fixes/);

  // The twin of a stable needs no later nightly: the next stable has a higher version core.
  const twin = raw("v0.1.19-nightly.20270105.7400", STABLE_19);
  const onStable = lists({ upstream: [raw("v0.1.19", STABLE_19), twin], store: [twin] });
  assert.equal(planRun(onStable, "--fix").result.version, "0.1.19-nightly.20270105.740001");

  for (const extra of [["--tag", N7058], ["--replace"]]) {
    assert.match(planRun(lists({ upstream }), "--fix", ...extra).stderr, /takes no tag and no replace/);
  }
});

test("a fix never hides a stable that is out and has no store build yet", () => {
  const latest = raw("v0.1.19", STABLE_19);
  const newer = raw("v0.1.20-nightly.20270101.7097", "main");
  const run = (twin: string | undefined, store: RawRelease[] = []) =>
    planRun(lists({ upstream: [newer, latest, ...(twin ? [raw(twin, STABLE_19)] : [])], latest, store }), "--fix");

  const sameDate = "v0.1.19-nightly.20261231.7084";
  assert.match(run(sameDate).stderr, /705801 would hide the stable v0\.1\.19\. Build v0\.1\.19-nightly\.20261231\.7084 first/);
  assert.equal(run(sameDate, [raw(sameDate, STABLE_19)]).result.version, "0.1.19-nightly.20261231.708401");
  // A twin of a later date stays higher than the fix. A stable with no twin blocks nothing.
  assert.equal(run("v0.1.19-nightly.20270101.7090").result.version, "0.1.19-nightly.20261231.705801");
  assert.equal(run(undefined).result.version, "0.1.19-nightly.20261231.705801");
  // A bad read of the stable is an error, not "no twin".
  assert.match(planRun(lists({ upstream: [newer], latest: raw("android-beta-884", "main") }), "--fix").stderr, /is not a published stable/);
});

test("versions and Android codes rise from a base to its fix to a later base", () => {
  const order = [
    ["0.1.18-nightly.20261225.6774", 677400],
    ["0.1.19-nightly.20261231.7058", 705800],
    ["0.1.19-nightly.20261231.705801", 705801],
    ["0.1.19-nightly.20270105.7400", 740000],
    ["0.1.19-nightly.20270105.740001", 740001],
    ["0.1.19-nightly.20270105.740099", 740099],
    // A second stable of the same date.
    ["0.1.20-nightly.20270105.7402", 740200],
    ["0.1.20-nightly.20270105.740201", 740201],
  ] as const;
  order.forEach(([version, code], index) => {
    assert.equal(androidVersionCode(version), code);
    if (index === 0) return;
    const [before, codeBefore] = order[index - 1]!;
    assert.ok(compareNightly(`v${before}`, `v${version}`) < 0, version);
    assert.ok(codeBefore < code, version);
  });
  assert.equal(storeRun({}, "version-code", "--version", "0.1.19-nightly.20270105.740001").result, 740001);
  assert.throws(() => androidVersionCode("0.1.19"));
  assert.deepEqual(splitStoreTag(N7058), { upstreamTag: N7058, fix: 0 });
  assert.deepEqual(splitStoreTag(`${N7058}12`), { upstreamTag: N7058, fix: 12 });
  assert.deepEqual(splitStoreTag("v0.2.0-nightly.20270601.12345"), { upstreamTag: "v0.2.0-nightly.20270601.12345", fix: 0 });
});

test("the report of a fix holds both identities", () => {
  const report = buildReport({
    plan: { needed: true, tag: N7058, version: "0.1.19-nightly.20261231.705801", latest: true },
    apply: { applied: [], skipped: [], server: true, mobile: false },
    notices: [],
    server: "built",
    android: "not-needed",
    desktop: "built",
  });
  assert.deepEqual([report.version, report.upstreamTag], ["0.1.19-nightly.20261231.705801", N7058]);
  // Its notes compare with the base that it fixes.
  const assets = ["PATCHES.json"];
  const store = [{ tagName: N7058, assets }, { tagName: `${N7058}01`, assets }];
  assert.deepEqual(previousReportTags(store, `${N7058}01`), [N7058]);
});

test("prune keeps the last 2 stable bases with their fixes and deletes older ones", () => {
  const sha = (digit: string) => digit.repeat(40);
  const old = "2026-12-01T00:00:00Z";
  const twins = [
    raw("v0.1.17-nightly.20261219.6451", sha("1")),
    raw(N6805, sha("2")),
    raw("v0.1.19-nightly.20270105.7400", sha("3")),
  ];
  const upstream = [
    ...twins,
    raw("v0.1.17", sha("1")),
    raw("v0.1.18", sha("2")),
    raw("v0.1.19", sha("3")),
    raw(N7058, sha("4")),
  ];
  const published = (item: RawRelease): Release => ({ tagName: item.tag_name, publishedAt: old, commit: item.target_commitish });
  const store = [
    `${N7058}01`,
    N7058,
    "v0.1.19-nightly.20270105.740002",
    "v0.1.19-nightly.20270105.740001",
    "v0.1.19-nightly.20270105.7400",
    `${N6805}01`,
    N6805,
    "v0.1.17-nightly.20261219.645101",
    "v0.1.17-nightly.20261219.6451",
    "recovery-x",
  ].map((tag) => release(tag, old));
  const gone = [`${N7058}01`, N7058, "v0.1.17-nightly.20261219.645101", "v0.1.17-nightly.20261219.6451"];
  const now = new Date("2027-02-01T00:00:00Z");
  assert.deepEqual(releasesToPrune(store, now, 10, upstream.map(published)), gone);
  // The newest release stays, also when it is a fix of a plain nightly.
  assert.deepEqual(releasesToPrune(store.slice(0, 2), now, 10, upstream.map(published)), [N7058]);
});

test("the prune command keeps 6805 of the real lists and deletes nothing after a failed read", () => {
  const deleted = (run: ReturnType<typeof storeRun>) => run.calls.filter((call) => call.startsWith("release delete"));
  const run = storeRun(lists(), "prune", "--keep-days", "0");
  assert.equal(run.status, 0, run.stderr);
  // All 25 releases are old here. The newest one and the base of stable 0.1.18 stay.
  assert.equal(run.result.deleted.length, 23);
  assert.equal(deleted(run).length, 23);
  assert.ok(!run.result.deleted.includes(N7058) && !run.result.deleted.includes(N6805));

  const broken = lists();
  broken[`${UP}?per_page=100&page=5`] = [];
  const failed = storeRun(broken, "prune", "--keep-days", "0");
  assert.equal(failed.status, 1);
  assert.deepEqual(deleted(failed), []);
});

test("parts: the phone app, the server, and docs that need no build", () => {
  assert.deepEqual(partsOf(["apps/mobile/src/a.ts", "docs/x.md"]), ["mobile"]);
  assert.deepEqual(partsOf(["packages/provider-muse/src/a.ts"]), ["server"]);
  assert.deepEqual(partsOf(["apps/mobile/a.ts", "packages/shared/b.ts"]), ["mobile", "server"]);
  assert.deepEqual(partsOf(["docs/user/usage.md"]), []);
});

test("patch paths come from the diff headers, renames give both names", () => {
  const patch = "diff --git a/one.ts b/one.ts\n@@\ndiff --git a/old.ts b/new.ts\n";
  assert.deepEqual(patchPaths(patch), ["one.ts", "old.ts", "new.ts"]);
});

test("a patch that adds a database migration is refused", () => {
  assert.match(refusalOf(["apps/server/src/persistence/Migrations/045_x.ts"]) ?? "", /migration/);
  assert.equal(refusalOf(["apps/server/src/x.ts"]), undefined);
});

test("the list allows at most 30 own patches, each with title, summary, check and dropWhen", () => {
  const own = (id: string) => ({ id, bug: 1, file: "f", title: "Title", summary: "Summary.", check: "c", dropWhen: "d" });
  const list: PatchList = {
    keepDays: 10,
    upstream: [],
    own: Array.from({ length: 31 }, (_, index) => own(`p${index}`)),
  };
  assert.match(validateList(list).join(), /cap is 30/);
  assert.deepEqual(validateList({ ...list, own: list.own.slice(0, 30) }), []);
  assert.match(validateList({ ...list, own: [{ ...own("x"), dropWhen: " " }] }).join(), /dropWhen/);
  assert.match(validateList({ ...list, own: [{ ...own("x"), title: " " }] }).join(), /title and a summary/);
  assert.match(validateList({ ...list, own: [{ ...own("x"), title: "Bad *title*" }] }).join(), /'\*'/);
  assert.match(validateList({ ...list, own: [{ ...own("x"), summary: "Line 1\nLine 2" }] }).join(), /single line/);
});

const entry = (pr: number): UpstreamEntry => ({
  pr,
  head: SHA,
  bug: 1,
  file: `p/${pr}.patch`,
  title: `Patch ${pr}`,
  summary: `Fixes ${pr}.`,
});

test("a PR merged into the tag leaves the list, others stay with notices", () => {
  const states = new Map<number, PrState>([
    [1, { state: "MERGED", headRefOid: "b".repeat(40), mergeCommit: "m1" }],
    [2, { state: "MERGED", headRefOid: SHA, mergeCommit: "m2" }],
    [3, { state: "OPEN", headRefOid: "c".repeat(40), mergeCommit: null }],
    [4, { state: "CLOSED", headRefOid: SHA, mergeCommit: null }],
    [5, { state: "OPEN", headRefOid: SHA, mergeCommit: null }],
  ]);
  const result = syncEntries({
    entries: [1, 2, 3, 4, 5].map(entry),
    states,
    // m2 merged after the tag was cut, so the tag does not hold it yet.
    inTag: (commit) => commit === "m1",
    tag: "v0.1.10-nightly.20261115.4723",
    partsOfEntry: (item) => (item.pr === 4 ? ["mobile"] : ["server"]),
  });
  assert.deepEqual(
    result.keep.map((item) => item.pr),
    [2, 3, 4, 5],
  );
  assert.deepEqual(result.notices, [
    { kind: "merged", pr: 1, tag: "v0.1.10-nightly.20261115.4723", title: "Patch 1", parts: ["server"] },
    { kind: "new-head", pr: 3, head: "c".repeat(40) },
    { kind: "closed", pr: 4, title: "Patch 4", parts: ["mobile"] },
  ]);
});

test("prune keeps the newest release and the last days", () => {
  const now = new Date("2026-11-25T12:00:00Z");
  const releases = [
    release("v0.1.10-nightly.20261115.4723", "2026-11-15T06:00:00Z"),
    release("v0.1.10-nightly.20261114.4709", "2026-11-14T23:30:00Z"),
    release("v0.1.10-nightly.20261113.4630", "2026-11-13T09:00:00Z"),
  ];
  assert.deepEqual(releasesToPrune(releases, now, 10, []), [
    "v0.1.10-nightly.20261114.4709",
    "v0.1.10-nightly.20261113.4630",
  ]);
  assert.deepEqual(releasesToPrune(releases.slice(0, 1), new Date("2027-01-01T00:00:00Z"), 10, []), []);
});

test("the report asks for a repair on a skipped patch, a failed build or a closed PR", () => {
  const plan = { needed: true, tag: "v0.1.10-nightly.20261115.4723", version: "0.1.10-nightly.20261115.4723", latest: true };
  const clean: ApplyResult = { applied: [{ id: "pr-1", parts: ["server"] }], skipped: [], server: true, mobile: false };
  const base = { plan, apply: clean, notices: [], server: "built", android: "not-needed", desktop: "built" } as const;
  assert.equal(buildReport(base).needsRepair, false);
  assert.equal(buildReport({ ...base, notices: [{ kind: "new-head", pr: 1, head: SHA }] }).needsRepair, false);
  assert.equal(buildReport({ ...base, notices: [{ kind: "closed", pr: 1 }] }).needsRepair, true);
  assert.equal(buildReport({ ...base, server: "failed" }).needsRepair, true);
  assert.equal(buildReport({ ...base, desktop: "failed" }).needsRepair, true);
  assert.equal(buildReport({ ...base, desktop: "not-needed" }).needsRepair, false);
  assert.equal(
    buildReport({ ...base, apply: { ...clean, skipped: [{ id: "x", reason: "does not apply" }] } }).needsRepair,
    true,
  );
});

test("the desktop is built only after a server build, else it keeps the last store files", () => {
  assert.equal(desktopState("success", "success"), "built");
  assert.equal(desktopState("success", "failure"), "failed");
  assert.equal(desktopState("success", "cancelled"), "failed");
  // A failed server build skips the desktop job: the desktop also failed.
  assert.equal(desktopState("failure", "skipped"), "failed");
  // No server patch: nothing to build, and no repair.
  assert.equal(desktopState("skipped", "skipped"), "not-needed");
});

test("a release that builds no desktop app keeps the files of the newest store release that has them", () => {
  const both = ["T3-Code-Nightly-x86_64.AppImage", "nightly-linux.yml", "SHA256SUMS"];
  const releases = [
    { tagName: "v0.1.11-nightly.20261119.4918", assets: both },
    { tagName: "v0.1.11-nightly.20261118.4903", assets: ["nightly-linux.yml"] },
    { tagName: "v0.1.11-nightly.20261118.4890", assets: both },
    { tagName: "v0.1.11-nightly.20261117.4864", assets: both },
  ];
  // The release of the run itself never counts, also when a replace run publishes it again.
  assert.equal(lastDesktopRelease(releases, "v0.1.11-nightly.20261119.4918"), "v0.1.11-nightly.20261118.4890");
  assert.equal(lastDesktopRelease(releases, "v0.1.11-nightly.20261120.5000"), "v0.1.11-nightly.20261119.4918");
  assert.equal(lastDesktopRelease(releases.slice(1, 2), "v0.1.11-nightly.20261120.5000"), undefined);
});

// Upstream's nightly-linux.yml of v0.1.11-nightly.20261119.4918.
const MANIFEST = `version: 0.1.11-nightly.20261119.4918
files:
  - url: T3-Code-Nightly-x86_64.AppImage
    sha512: EjCW+lCFUMyf/HZ2xxWJhg+lfaCgnic2v7c1nUyn20nFBdFtfuRfV4v2qBTW9/WwEDGIEE09frkcfi6XcPYthg==
    size: 256033014
    blockMapSize: 268026
  - url: T3-Code-0.1.11-nightly.20261119.4918-amd64.deb
    sha512: 4jAbGfsQjGG3X3IIWFDH6SVXAojAjHmgNMsZHq3UH0a3lzxH77LXtlEuPsDfXgffp0oD/J/J5ECEsOnUNiKOlg==
    size: 212362492
path: T3-Code-Nightly-x86_64.AppImage
sha512: EjCW+lCFUMyf/HZ2xxWJhg+lfaCgnic2v7c1nUyn20nFBdFtfuRfV4v2qBTW9/WwEDGIEE09frkcfi6XcPYthg==
releaseDate: '2026-11-19T05:19:50.032Z'
`;

test("the desktop manifest names the version, and the sha512 and size of the AppImage", () => {
  const manifest = parseUpdateManifest(MANIFEST);
  assert.equal(manifest.version, "0.1.11-nightly.20261119.4918");
  assert.equal(manifest.files.length, 2);
  const appImage = {
    sha512: "EjCW+lCFUMyf/HZ2xxWJhg+lfaCgnic2v7c1nUyn20nFBdFtfuRfV4v2qBTW9/WwEDGIEE09frkcfi6XcPYthg==",
    size: 256033014,
  };
  assert.deepEqual(checkDesktopManifest(manifest, "0.1.11-nightly.20261119.4918", appImage), []);
  assert.match(checkDesktopManifest(manifest, "0.1.11-nightly.20261120.5000", appImage).join(), /version/);
  assert.match(checkDesktopManifest(manifest, manifest.version, { ...appImage, size: 1 }).join(), /size/);
  assert.equal(checkDesktopManifest(manifest, manifest.version, { ...appImage, sha512: "x" }).length, 2);
});

test("the AppImage of the store updates from the store repo on the nightly channel", () => {
  const yml = "owner: Mgdev-25\nrepo: t3code-patches\nprovider: github\nreleaseType: prerelease\nchannel: nightly\nupdaterCacheDirName: t3code-updater\n";
  assert.deepEqual(checkAppUpdateYml(yml, "Mgdev-25/t3code-patches"), []);
  assert.match(checkAppUpdateYml(yml.replace("Mgdev-25", "pingdotgg").replace("t3code-patches", "t3code"), "Mgdev-25/t3code-patches").join(), /feed/);
  assert.match(checkAppUpdateYml(yml.replace("channel: nightly", "channel: latest"), "Mgdev-25/t3code-patches").join(), /channel/);
});

test("the notes name the desktop state and the release whose files it keeps", () => {
  const plan = { needed: true, tag: "v0.1.11-nightly.20261119.4918", version: "0.1.11-nightly.20261119.4918", latest: true };
  const apply: ApplyResult = { applied: [], skipped: [], server: true, mobile: false };
  const report = buildReport({
    plan, apply, notices: [], server: "built", android: "not-needed", desktop: "failed", desktopFrom: "v0.1.11-nightly.20261118.4903",
  });
  assert.equal(report.desktopFrom, "v0.1.11-nightly.20261118.4903");
  assert.match(releaseNotes(report), /Desktop AppImage: failed, files of v0\.1\.11-nightly\.20261118\.4903\./);
  const built = buildReport({ plan, apply, notices: [], server: "built", android: "not-needed", desktop: "built", desktopFrom: "x" });
  assert.equal(built.desktopFrom, null);
});

const UPSTREAM_NOTES = `**v0.1.12-nightly.20261121.5051** · 38 changes from 9 contributors

- **Queued slash commands.** Send slash commands while an agent is working.
- **Full file names.** Hover over truncated names in the Files tree.

### Plus 24 more bug fixes and performance improvements.

<details>
<summary>Full changelog</summary>

## What's Changed
* fix(server): something
</details>`;

test("previousReportTags lists store nightlies strictly older than the target with PATCHES.json newest first", () => {
  const releases = [
    { tagName: "v0.1.12-nightly.20261121.5051", assets: ["PATCHES.json"] },
    { tagName: "v0.1.12-nightly.20261121.5045", assets: ["SHA256SUMS"] },
    { tagName: "v0.1.12-nightly.20261121.5038", assets: ["PATCHES.json"] },
    { tagName: "v0.1.12-nightly.20261121.5024", assets: ["PATCHES.json"] },
  ];
  assert.deepEqual(previousReportTags(releases, "v0.1.12-nightly.20261121.5051"), [
    "v0.1.12-nightly.20261121.5038",
    "v0.1.12-nightly.20261121.5024",
  ]);
  assert.deepEqual(previousReportTags(releases, "v0.1.12-nightly.20261121.5024"), []);
});

test("releaseNotes keeps pure upstream notes when server patches did not change", () => {
  const plan = { needed: true, tag: "v0.1.12-nightly.20261121.5051", version: "0.1.12-nightly.20261121.5051", latest: true };
  const prev = buildReport({
    plan: { ...plan, tag: "v0.1.12-nightly.20261121.5038", version: "0.1.12-nightly.20261121.5038" },
    apply: {
      applied: [
        { id: "pr-25165", parts: ["server"], sha256: "aaaaaaaaaaaa", title: "Muse Code usage limits", summary: "Shows Muse Code usage." },
        { id: "pr-36186", parts: ["mobile"], sha256: "bbbbbbbbbbbb", title: "Remote dictation language", summary: "Sends selected language." },
      ],
      skipped: [
        { id: "pr-36187", reason: "does not apply" },
        { id: "1472-codex-credits", reason: "does not apply", parts: ["server"], title: "Voice cleanup Codex credits", summary: "Keeps Codex Terra while credits remain." },
      ],
      server: true,
      mobile: true,
    },
    notices: [{ kind: "closed", pr: 25165, title: "Muse Code usage limits", parts: ["server"] }],
    server: "built",
    android: "built",
    desktop: "built",
  });
  const current = buildReport({
    plan,
    apply: {
      applied: [
        { id: "pr-25165", parts: ["server"], sha256: "aaaaaaaaaaaa", title: "Muse Code usage limits", summary: "Shows Muse Code usage." },
        // Mobile-only additions, updates, skips, closures, merges, and android build failures stay out of the desktop popup.
        { id: "pr-36186", parts: ["mobile"], sha256: "cccccccccccc", title: "Remote dictation language", summary: "Sends selected language." },
        { id: "1407-notice-link", parts: ["mobile"], sha256: "dddddddddddd", title: "Phone notification deep link", summary: "Opens the tapped chat." },
      ],
      skipped: [
        { id: "1448-form-free-text-mic", reason: "does not apply", parts: ["mobile"], title: "Question form mic button", summary: "Shows mic in form." },
        // Consecutive skip for the same server patch does not repeat in the popup.
        { id: "1472-codex-credits", reason: "does not apply", parts: ["server"], title: "Voice cleanup Codex credits", summary: "Keeps Codex Terra while credits remain." },
      ],
      server: true,
      mobile: true,
    },
    // Repeat closed notice for pr-25165 does not re-emit; mobile merged/closed PRs stay out of desktop popup.
    notices: [
      { kind: "closed", pr: 25165, title: "Muse Code usage limits", parts: ["server"] },
      { kind: "closed", pr: 36186, title: "Remote dictation language", parts: ["mobile"] },
      { kind: "merged", pr: 36187, tag: plan.tag, title: "Mobile dictation tweak", parts: ["mobile"] },
    ],
    server: "built",
    android: "failed",
    desktop: "built",
  });
  assert.deepEqual(patchChangeLines(current, prev), []);
  const notes = releaseNotes(current, { upstreamNotes: UPSTREAM_NOTES, previousReport: prev });
  const beforeDetails = notes.slice(0, notes.indexOf("<details>\n<summary>Full changelog</summary>"));
  assert.doesNotMatch(beforeDetails, /Muse Code|Remote dictation|Phone notification|Question form|Mobile dictation|Store build/);
  assert.match(beforeDetails, /\*\*Queued slash commands\.\*\*/);
  assert.match(notes, /<details>\n<summary>Store patches<\/summary>/);

  // Older PATCHES.json entries without sha256 or title compare by id without false updates,
  // and missing parts on a legacy skipped entry do not leak into the desktop popup.
  const legacyPrev = {
    ...prev,
    applied: [{ id: "pr-25165", parts: ["server"] as const }],
    skipped: [
      { id: "pr-36187", reason: "does not apply" },
      { id: "1472-codex-credits", reason: "does not apply" },
    ],
  };
  assert.deepEqual(patchChangeLines(current, legacyPrev), []);
});

test("releaseNotes adds descriptive upstream-style bullets for changed server patches and combines new closures", () => {
  const plan = { needed: true, tag: "v0.1.12-nightly.20261121.5051", version: "0.1.12-nightly.20261121.5051", latest: true };
  // Legacy previous report (like 5071) lacks title/summary on applied entries; merge notice supplies the title.
  const prev = buildReport({
    plan: { ...plan, tag: "v0.1.12-nightly.20261121.5038", version: "0.1.12-nightly.20261121.5038" },
    apply: {
      applied: [
        { id: "pr-25165", parts: ["server"], sha256: "111111111111" },
        { id: "1456-notice-hold", parts: ["server"], sha256: "222222222222", title: "Child end notice hold", summary: "Groups child end notices up to 120 seconds." },
        { id: "pr-36186", parts: ["mobile"], sha256: "333333333333", title: "Remote dictation language", summary: "Sends selected language." },
      ],
      skipped: [{ id: "pr-99999", reason: "does not apply", parts: ["server"], title: "Old server fix", summary: "Old fix." }],
      server: true,
      mobile: true,
    },
    notices: [],
    server: "built",
    android: "built",
    desktop: "built",
  });
  const current = buildReport({
    plan,
    apply: {
      applied: [
        { id: "pr-39799", parts: ["server"], sha256: "444444444444", title: "Antigravity message queue", summary: "Queues messages while a question waits." },
        { id: "1456-notice-hold", parts: ["server"], sha256: "555555555555", title: "Child end notice hold", summary: "Groups child end notices up to 120 seconds." },
      ],
      skipped: [
        { id: "pr-36186", reason: "does not apply", parts: ["mobile"], title: "Remote dictation language", summary: "Sends selected language." },
        { id: "1472-codex-credits", reason: "does not apply", parts: ["server"], title: "Voice cleanup Codex credits", summary: "Keeps Codex Terra while credits remain." },
      ],
      server: true,
      mobile: false,
    },
    notices: [
      { kind: "merged", pr: 25165, tag: plan.tag, title: "Muse Code usage limits", parts: ["server"] },
      { kind: "closed", pr: 39799, title: "Antigravity message queue", parts: ["server"] },
    ],
    server: "built",
    android: "not-needed",
    desktop: "built",
  });
  const bullets = patchChangeLines(current, prev);
  assert.deepEqual(bullets, [
    "- **🟣 Antigravity message queue (closed upstream).** Queues messages while a question waits. Upstream PR closed without merge, review needed.",
    "- **🟣 Child end notice hold (updated).** Groups child end notices up to 120 seconds.",
    "- **🟣 Muse Code usage limits (merged upstream).** Included in upstream T3 Code, store patch dropped.",
    "- **🟣 Old server fix (dropped).** Removed from the store patch list.",
    "- **🟣 Voice cleanup Codex credits (left out).** Not included in this build. Keeps Codex Terra while credits remain.",
  ]);
  const notes = releaseNotes(current, { upstreamNotes: UPSTREAM_NOTES, previousReport: prev });
  assert.ok(
    notes.includes(
      "- **Full file names.** Hover over truncated names in the Files tree.\n" +
        bullets.join("\n") +
        "\n\n### Plus 24 more bug fixes and performance improvements.",
    ),
  );
});

test("store patch bullets start the bold title with a purple dot and match upstream highlight regex", () => {
  const upstreamHighlight = /^\*\*([^*]+)\*\* (.+)$/;
  const plan = { needed: true, tag: "v0.1.12-nightly.20261123.5124", version: "0.1.12-nightly.20261123.5124", latest: true };
  const prev = buildReport({
    plan: { ...plan, tag: "v0.1.12-nightly.20261122.5111", version: "0.1.12-nightly.20261122.5111" },
    apply: { applied: [], skipped: [], server: false, mobile: false },
    notices: [],
    server: "copied",
    android: "not-needed",
    desktop: "not-needed",
  });
  const current = buildReport({
    plan,
    apply: {
      applied: [
        {
          id: "1456-notice-hold",
          parts: ["server"],
          sha256: "aaaaaaaaaaaa",
          title: "Child end notice hold",
          summary: "Groups delegated child end notices for an idle parent up to 120 seconds.",
        },
      ],
      skipped: [],
      server: true,
      mobile: false,
    },
    notices: [],
    server: "built",
    android: "not-needed",
    desktop: "built",
  });
  const bullets = patchChangeLines(current, prev);
  assert.deepEqual(bullets, [
    "- **🟣 Child end notice hold.** Groups delegated child end notices for an idle parent up to 120 seconds.",
  ]);
  const match = upstreamHighlight.exec(bullets[0]!.replace(/^- /, ""));
  assert.ok(match !== null);
  assert.equal(match[1], "🟣 Child end notice hold.");
  assert.equal(match[2], "Groups delegated child end notices for an idle parent up to 120 seconds.");
});

test("failed server builds emit only the failure bullet, desktop-only failures keep shipped server bullets", () => {
  const plan = { needed: true, tag: "v0.1.12-nightly.20261121.5051", version: "0.1.12-nightly.20261121.5051", latest: true };
  const prev = buildReport({
    plan: { ...plan, tag: "v0.1.12-nightly.20261121.5038", version: "0.1.12-nightly.20261121.5038" },
    apply: { applied: [], skipped: [], server: false, mobile: false },
    notices: [],
    server: "copied",
    android: "not-needed",
    desktop: "not-needed",
  });
  const failed = buildReport({
    plan,
    apply: {
      applied: [{ id: "pr-39799", parts: ["server"], sha256: "444444444444", title: "Antigravity message queue", summary: "Queues messages while a question waits." }],
      skipped: [],
      server: true,
      mobile: false,
    },
    notices: [],
    server: "failed",
    android: "not-needed",
    desktop: "failed",
    desktopFrom: "v0.1.12-nightly.20261121.5038",
  });
  assert.equal(isPublishedServerBaseline(prev), true);
  assert.equal(isPublishedServerBaseline(failed), false);
  // Failed server build does not advertise pr-39799 even though apply succeeded.
  assert.deepEqual(patchChangeLines(failed, prev), [
    "- **🟣 Store build failed.** Server and desktop build failed, check the release details.",
  ]);
  // Desktop-only failure still shipped the patched server archive, so it keeps patch bullets plus the failure bullet.
  const desktopOnlyFailed = buildReport({
    plan,
    apply: {
      applied: [{ id: "pr-39799", parts: ["server"], sha256: "444444444444", title: "Antigravity message queue", summary: "Queues messages while a question waits." }],
      skipped: [],
      server: true,
      mobile: false,
    },
    notices: [],
    server: "built",
    android: "not-needed",
    desktop: "failed",
    desktopFrom: "v0.1.12-nightly.20261121.5038",
  });
  assert.equal(isPublishedServerBaseline(desktopOnlyFailed), true);
  assert.deepEqual(patchChangeLines(desktopOnlyFailed, prev), [
    "- **🟣 Antigravity message queue.** Queues messages while a question waits.",
    "- **🟣 Store build failed.** Desktop build failed, check the release details.",
  ]);
  // Without a healthy baseline, a merged mobile PR without server scope stays out of the desktop popup.
  const mergedWithoutBaseline = buildReport({
    plan,
    apply: { applied: [], skipped: [], server: false, mobile: false },
    notices: [
      { kind: "merged", pr: 36186, tag: plan.tag, title: "Remote dictation language", parts: ["mobile"] },
      { kind: "merged", pr: 25165, tag: plan.tag, title: "Muse Code usage limits", parts: ["server"] },
    ],
    server: "copied",
    android: "not-needed",
    desktop: "not-needed",
  });
  assert.deepEqual(patchChangeLines(mergedWithoutBaseline, failed), [
    "- **🟣 Muse Code usage limits (merged upstream).** Included in upstream T3 Code, store patch dropped.",
  ]);
  // Carrying merge notices across a failed release preserves "(merged upstream)" on the next healthy release.
  const healthyBefore = buildReport({
    plan: { ...plan, tag: "v0.1.12-nightly.20261121.5038", version: "0.1.12-nightly.20261121.5038" },
    apply: {
      applied: [{ id: "pr-25165", parts: ["server"], sha256: "111111111111" }],
      skipped: [],
      server: true,
      mobile: false,
    },
    notices: [],
    server: "built",
    android: "not-needed",
    desktop: "built",
  });
  const failedAfterSync = buildReport({
    plan,
    apply: { applied: [], skipped: [], server: false, mobile: false },
    notices: [{ kind: "merged", pr: 25165, tag: plan.tag, title: "Muse Code usage limits", parts: ["server"] }],
    server: "failed",
    android: "not-needed",
    desktop: "failed",
    desktopFrom: "v0.1.12-nightly.20261121.5038",
  });
  const baseline = selectPreviousBaseline([failedAfterSync, healthyBefore]);
  assert.ok(baseline.baseline !== null);
  const healthyNext = buildReport({
    plan: { ...plan, tag: "v0.1.12-nightly.20261122.5072", version: "0.1.12-nightly.20261122.5072" },
    apply: { applied: [], skipped: [], server: false, mobile: false },
    notices: [],
    server: "copied",
    android: "not-needed",
    desktop: "not-needed",
  });
  assert.deepEqual(patchChangeLines(healthyNext, baseline), [
    "- **🟣 Muse Code usage limits (merged upstream).** Included in upstream T3 Code, store patch dropped.",
  ]);
  // A replace run for the same tag keeps the older baseline and preserves merge notices from the replaced report.
  const firstRunOfTag = buildReport({
    plan,
    apply: { applied: [], skipped: [{ id: "1456-notice-hold", reason: "does not apply", parts: ["server"], title: "Child end notice hold", summary: "Groups child end notices." }], server: false, mobile: false },
    notices: [{ kind: "merged", pr: 25165, tag: plan.tag, title: "Muse Code usage limits", parts: ["server"] }],
    server: "copied",
    android: "not-needed",
    desktop: "not-needed",
  });
  const replaceBaseline = selectPreviousBaseline([healthyBefore], firstRunOfTag);
  assert.ok(replaceBaseline.baseline !== null);
  const restoredNotices = preserveSameTagMergedNotices([], replaceBaseline, plan.tag);
  assert.equal(restoredNotices.length, 1);
  const replacedReport = buildReport({
    plan,
    apply: { applied: [{ id: "1456-notice-hold", parts: ["server"], sha256: "222222222222", title: "Child end notice hold", summary: "Groups child end notices." }], skipped: [], server: true, mobile: false },
    notices: restoredNotices,
    server: "built",
    android: "not-needed",
    desktop: "built",
  });
  assert.deepEqual(patchChangeLines(replacedReport, replaceBaseline), [
    "- **🟣 Child end notice hold.** Groups child end notices.",
    "- **🟣 Muse Code usage limits (merged upstream).** Included in upstream T3 Code, store patch dropped.",
  ]);
  // A replace run with no older healthy baseline still preserves same-tag merge notices in both bullets and PATCHES.json.
  const replaceNoBaseline = selectPreviousBaseline([], firstRunOfTag);
  assert.equal(replaceNoBaseline.baseline, null);
  const restoredNoBaseline = preserveSameTagMergedNotices([], replaceNoBaseline, plan.tag);
  assert.equal(restoredNoBaseline.length, 1);
  const replacedNoBaselineReport = buildReport({
    plan,
    apply: { applied: [], skipped: [], server: false, mobile: false },
    notices: restoredNoBaseline,
    server: "copied",
    android: "not-needed",
    desktop: "not-needed",
  });
  assert.deepEqual(patchChangeLines(replacedNoBaselineReport, replaceNoBaseline), [
    "- **🟣 Muse Code usage limits (merged upstream).** Included in upstream T3 Code, store patch dropped.",
  ]);
});

test("releaseNotes inserts a blank line before bullets when upstream summary has no bullet list", () => {
  const noBullets = `**v0.1.12-nightly.20261122.5072** · 5 changes from 2 contributors

### Plus 5 more bug fixes and performance improvements.

<details>
<summary>Full changelog</summary>

## What's Changed
* fix(server): something
</details>`;
  const plan = { needed: true, tag: "v0.1.12-nightly.20261122.5072", version: "0.1.12-nightly.20261122.5072", latest: true };
  const prev = buildReport({
    plan: { ...plan, tag: "v0.1.12-nightly.20261122.5071", version: "0.1.12-nightly.20261122.5071" },
    apply: { applied: [], skipped: [], server: false, mobile: false },
    notices: [],
    server: "copied",
    android: "not-needed",
    desktop: "not-needed",
  });
  const current = buildReport({
    plan,
    apply: {
      applied: [{ id: "1456-notice-hold", parts: ["server"], sha256: "aaaaaaaaaaaa", title: "Child end notice hold", summary: "Groups child end notices." }],
      skipped: [],
      server: true,
      mobile: false,
    },
    notices: [],
    server: "built",
    android: "not-needed",
    desktop: "built",
  });
  const notes = releaseNotes(current, { upstreamNotes: noBullets, previousReport: prev });
  assert.ok(
    notes.includes(
      "**v0.1.12-nightly.20261122.5072** · 5 changes from 2 contributors\n\n" +
        "- **🟣 Child end notice hold.** Groups child end notices.\n\n" +
        "### Plus 5 more bug fixes and performance improvements.",
    ),
  );
});

test("buildReport and releaseNotes handle optional serverArm64 states and legacy reports cleanly", () => {
  const plan = { needed: true, tag: "v0.1.17-nightly.20261216.6316", version: "0.1.17-nightly.20261216.6316", latest: true };
  const apply: ApplyResult = {
    applied: [{ id: "53-speech-cascade-hook", parts: ["server"], sha256: "aaaaaaaaaaaa", title: "Speech cascade", summary: "Forwards audio." }],
    skipped: [],
    server: true,
    mobile: false,
  };

  const built = buildReport({
    plan,
    apply,
    notices: [],
    server: "built",
    serverArm64: "built",
    android: "not-needed",
    desktop: "built",
  });
  assert.equal(built.serverArm64, "built");
  assert.equal(built.needsRepair, false);
  assert.match(releaseNotes(built), /Server archive: built\. Server arm64 archive: built\./);

  const copied = buildReport({
    plan,
    apply: { applied: [], skipped: [], server: false, mobile: false },
    notices: [],
    server: "copied",
    serverArm64: "copied",
    android: "not-needed",
    desktop: "not-needed",
  });
  assert.equal(copied.serverArm64, "copied");
  assert.equal(copied.needsRepair, false);

  const failed = buildReport({
    plan,
    apply,
    notices: [],
    server: "built",
    serverArm64: "failed",
    android: "not-needed",
    desktop: "built",
  });
  assert.equal(failed.serverArm64, "failed");
  assert.equal(failed.needsRepair, true);
  // serverArm64 failure stays out of the desktop update popup and lives in the collapsed Store patches block.
  const notesWithUpstream = releaseNotes(failed, {
    upstreamNotes: UPSTREAM_NOTES,
    previousReport: { ...built, serverArm64: undefined },
  });
  const beforeDetails = notesWithUpstream.slice(0, notesWithUpstream.indexOf("<details>\n<summary>Full changelog</summary>"));
  assert.doesNotMatch(beforeDetails, /arm64|Store build|failed/i);
  assert.match(notesWithUpstream, /Server arm64 archive: failed\./);

  // Legacy reports omitting serverArm64 omit the field and summary fragment cleanly.
  const legacy = buildReport({
    plan,
    apply,
    notices: [],
    server: "built",
    android: "not-needed",
    desktop: "built",
  });
  assert.equal("serverArm64" in legacy, false);
  assert.doesNotMatch(releaseNotes(legacy), /Server arm64 archive/);
});

const STORE_SCRIPT = resolve(import.meta.dirname, "store.ts");
const NIGHTLY_WORKFLOW = resolve(import.meta.dirname, "../.github/workflows/nightly.yml");

function createApplyFixture(
  patches: ReadonlyArray<{
    readonly id: string;
    readonly file: string;
    readonly diff?: string;
  }>,
) {
  const root = mkdtempSync(join(tmpdir(), "t3-store-apply-"));
  const src = join(root, "upstream");
  const store = join(root, "store");
  mkdirSync(join(src, "apps/server/src"), { recursive: true });
  mkdirSync(join(store, "patches/own"), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: src });
  writeFileSync(join(src, "apps/server/src/app.ts"), "export const value = 1;\n");

  const list: PatchList = {
    keepDays: 10,
    upstream: [],
    own: patches.map((patch, index) => ({
      id: patch.id,
      bug: index + 1,
      file: patch.file,
      title: `Patch ${patch.id}`,
      summary: `Summary for ${patch.id}.`,
      check: "test",
      dropWhen: "merged upstream",
    })),
  };
  writeFileSync(join(store, "patches.json"), `${JSON.stringify(list, null, 2)}\n`);
  for (const patch of patches) {
    if (patch.diff !== undefined) {
      writeFileSync(join(store, patch.file), patch.diff);
    }
  }
  return { root, src, store };
}

const cleanEnv = (extra?: Record<string, string>) => ({
  ...process.env,
  GITHUB_STEP_SUMMARY: "",
  ...extra,
});

const CLEAN_SERVER_DIFF = [
  "diff --git a/apps/server/src/app.ts b/apps/server/src/app.ts",
  "--- a/apps/server/src/app.ts",
  "+++ b/apps/server/src/app.ts",
  "@@ -1 +1 @@",
  "-export const value = 1;",
  "+export const value = 2;",
  "",
].join("\n");

const CONFLICTING_SERVER_DIFF = [
  "diff --git a/apps/server/src/app.ts b/apps/server/src/app.ts",
  "--- a/apps/server/src/app.ts",
  "+++ b/apps/server/src/app.ts",
  "@@ -1 +1 @@",
  "-export const value = 999;",
  "+export const value = 1000;",
  "",
].join("\n");

const MIGRATION_DIFF = [
  "diff --git a/apps/server/src/persistence/Migrations/999_bad.ts b/apps/server/src/persistence/Migrations/999_bad.ts",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/apps/server/src/persistence/Migrations/999_bad.ts",
  "@@ -0,0 +1 @@",
  "+export const migration = true;",
  "",
].join("\n");

test("apply exits 0 when every active patch applies cleanly", () => {
  const { root, src, store } = createApplyFixture([
    { id: "1-clean", file: "patches/own/1-clean.patch", diff: CLEAN_SERVER_DIFF },
  ]);
  try {
    const out = join(root, "apply.json");
    const run = spawnSync(process.execPath, [STORE_SCRIPT, "apply", "--src", src, "--out", out, "--skip", ""], {
      cwd: store,
      encoding: "utf8",
      env: cleanEnv(),
    });
    assert.equal(run.status, 0, run.stderr);
    const result = JSON.parse(readFileSync(out, "utf8")) as ApplyResult;
    assert.equal(result.applied.length, 1);
    assert.equal(result.applied[0]?.id, "1-clean");
    assert.deepEqual(result.skipped, []);
    assert.deepEqual(result.failed, []);
    assert.equal(result.server, true);
    assert.equal(result.mobile, false);
    assert.equal(readFileSync(join(src, "apps/server/src/app.ts"), "utf8"), "export const value = 2;\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("moved hunks follow Git section order and preserve exact old lines", () => {
  const patch = [
    MIGRATION_DIFF,
    "diff --git a/old name b/new name",
    "rename from old name",
    "rename to new name",
    "--- a/old name",
    "+++ b/new name",
    "@@ -5,2 +5 @@",
    "--- old",
    "-@@ tail",
    "\\ No newline at end of file",
    "+replacement",
    "",
  ].join("\n");
  const log = 'Checking patch new...\nwarning: old name has type 100755, expected 100644\nChecking patch "old name" => "new name"...\nHunk #1 succeeded at 4 (offset -1 line).\n';
  const [move] = movedHunks(patch, log);
  assert.deepEqual(move, { file: "old name", from: 5, at: 4, before: "-- old\n@@ tail" });
  assert.equal(ambiguousHunk(move, "-- old\n@@ tail\nother\n-- old\n@@ tail"), undefined);
  assert.throws(() => movedHunks(patch + patch, log), /multiple patch sections/);
  assert.throws(() => movedHunks(patch, log.replace("#1", "#2")), /cannot match/);
});

const block = "left\nold\nright\n";
const replaceBlock = " left\n-old\n+new\n right\n";
const repeated = `first\n${block}gap\n${block}end\n`;
for (const { name, original, hunks, reason, expected } of [
  {
    name: "refuses a moved hunk with two matches",
    original: repeated,
    hunks: "@@ -3,3 +3,3 @@\n" + replaceBlock,
    reason: "patch line 3 moved to 2, also matches 6",
  },
  {
    name: "accepts a moved hunk with one match",
    original: `first\n${block}end\n`,
    hunks: "@@ -3,3 +3,3 @@\n" + replaceBlock,
  },
  {
    name: "accepts an exact hunk with two matches",
    original: repeated,
    hunks: "@@ -2,3 +2,3 @@\n" + replaceBlock,
  },
  {
    name: "reports pre-patch lines including a match used by an earlier growing hunk",
    original: repeated,
    hunks: "@@ -2,3 +2,4 @@\n left\n-old\n+new\n+extra\n right\n@@ -7,3 +8,3 @@\n" + replaceBlock,
    reason: "patch line 7 moved to 6, also matches 2",
  },
  {
    name: "reports pre-patch lines when Git puts a hunk above an earlier one",
    original: `first\n${block}gap\n${block}own\nlast\n`,
    hunks: "@@ -9,2 +9,3 @@\n own\n+extra\n last\n@@ -12,3 +13,3 @@\n" + replaceBlock,
    reason: "patch line 12 moved to 6, also matches 2",
  },
  {
    name: "refuses a moved hunk with no Git offset after an earlier hunk landed below it",
    original: `first\nx\n${block}gap\n${block}own\nlast\n`,
    hunks: "@@ -2,2 +2,3 @@\n own\n+extra\n last\n@@ -6,3 +7,3 @@\n" + replaceBlock,
    reason: "patch line 6 moved to 7, also matches 3",
  },
  {
    name: "accepts an exact hunk with a Git offset after an earlier hunk landed below it",
    original: `first\nx\n${block}gap\n${block}own\nlast\n`,
    hunks: "@@ -2,2 +2,3 @@\n own\n+extra\n last\n@@ -7,3 +8,3 @@\n" + replaceBlock,
    expected: `first\nx\n${block}gap\n${block.replace("old", "new")}own\nextra\nlast\n`,
  },
  {
    name: "accepts an exact EOF insertion with no context",
    original: block,
    hunks: "@@ -3,0 +4 @@\n+extra\n",
    expected: `${block}extra\n`,
  },
  {
    name: "refuses a deletion with no context that moved up one line",
    original: "old\nmiddle\nold\n",
    hunks: "@@ -4 +3,0 @@\n-old\n",
    reason: "patch line 4 moved to 3, also matches 1",
  },
  {
    name: "refuses a moved EOF insertion with an earlier identical tail",
    original: repeated.slice(0, -4),
    hunks: "@@ -4,3 +4,4 @@\n left\n old\n right\n+extra\n",
    reason: "patch line 4 moved to 6, also matches 2",
  },
]) {
  test("apply " + name, () => {
    const diff = CLEAN_SERVER_DIFF.split("@@")[0] + hunks;
    const { root, src, store } = createApplyFixture([{ id: "1-offset", file: "patches/own/1-offset.patch", diff }]);
    try {
      const file = join(src, "apps/server/src/app.ts");
      writeFileSync(file, original);
      const out = join(root, "apply.json");
      const run = spawnSync(process.execPath, [STORE_SCRIPT, "apply", "--src", src, "--out", out], {
        cwd: store,
        encoding: "utf8",
        env: cleanEnv(),
      });
      assert.equal(run.status, reason ? 1 : 0, run.stderr);
      const result = JSON.parse(readFileSync(out, "utf8")) as ApplyResult;
      if (reason) {
        assert.equal(result.failed?.[0]?.reason, "ambiguous hunk in apps/server/src/app.ts: " + reason);
        assert.match(run.stderr, /Patch 1-offset failed to apply/);
      } else {
        assert.deepEqual(result.failed, []);
      }
      assert.equal(readFileSync(file, "utf8"), reason ? original : (expected ?? original.replace("old", "new")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("apply fails closed on any unrequested patch apply failure, refusal, or missing file and blocks report/publish", () => {
  const { root, src, store } = createApplyFixture([
    { id: "1-clean", file: "patches/own/1-clean.patch", diff: CLEAN_SERVER_DIFF },
    { id: "2-conflict", file: "patches/own/2-conflict.patch", diff: CONFLICTING_SERVER_DIFF },
    { id: "3-migration", file: "patches/own/3-migration.patch", diff: MIGRATION_DIFF },
    { id: "4-missing", file: "patches/own/4-missing.patch" },
  ]);
  try {
    const out = join(root, "apply.json");
    const stepSummary = join(root, "step-summary.md");
    const run = spawnSync(process.execPath, [STORE_SCRIPT, "apply", "--src", src, "--out", out, "--skip", ""], {
      cwd: store,
      encoding: "utf8",
      env: cleanEnv({ GITHUB_STEP_SUMMARY: stepSummary }),
    });
    assert.equal(run.status, 1);
    const result = JSON.parse(readFileSync(out, "utf8")) as ApplyResult;
    assert.equal(result.applied.map((item) => item.id).join(","), "1-clean");
    assert.deepEqual(result.skipped, []);
    assert.deepEqual(
      result.failed?.map((item) => item.id),
      ["2-conflict", "3-migration", "4-missing"],
    );
    assert.match(result.failed?.[0]?.reason ?? "", /^does not apply:/);
    assert.match(result.failed?.[1]?.reason ?? "", /database migration/);
    assert.match(result.failed?.[2]?.reason ?? "", /patch file is missing/);
    assert.equal(result.server, false);
    assert.equal(result.mobile, false);

    assert.match(run.stderr, /::error::Patch 2-conflict failed to apply: does not apply:/);
    assert.match(run.stderr, /::error::Patch 3-migration failed to apply: adds a database migration/);
    assert.match(run.stderr, /::error::Patch 4-missing failed to apply: patch file is missing:/);
    const summary = readFileSync(stepSummary, "utf8");
    assert.match(summary, /Patch apply failed closed \(3 active patches\)/);
    assert.match(summary, /`2-conflict`: does not apply:/);
    assert.match(summary, /`3-migration`: adds a database migration/);
    assert.match(summary, /`4-missing`: patch file is missing:/);
    assert.equal(summary.trim(), formatApplyFailureSummary(result.failed ?? []));

    // Zero publish invariant: report refuses an apply.json with failed patches.
    const planFile = join(root, "plan.json");
    const noticesFile = join(root, "notices.json");
    const reportOut = join(root, "out");
    mkdirSync(reportOut, { recursive: true });
    writeFileSync(
      planFile,
      JSON.stringify({ needed: true, tag: "v0.1.18-nightly.20261219.6491", version: "0.1.18-nightly.20261219.6491", latest: true }),
    );
    writeFileSync(noticesFile, "[]");
    const reportRun = spawnSync(
      process.execPath,
      [
        STORE_SCRIPT,
        "report",
        "--plan",
        planFile,
        "--apply",
        out,
        "--notices",
        noticesFile,
        "--server",
        "copied",
        "--android",
        "not-needed",
        "--desktop",
        "not-needed",
        "--out",
        reportOut,
      ],
      { cwd: store, encoding: "utf8", env: cleanEnv() },
    );
    assert.notEqual(reportRun.status, 0);
    assert.match(
      reportRun.stderr,
      /refusing to build release report with failed patches: 2-conflict, 3-migration, 4-missing/,
    );

    // Workflow publish job must require plan success and positive build-stage patch-apply verification.
    const workflow = readFileSync(NIGHTLY_WORKFLOW, "utf8");
    assert.match(
      workflow,
      /publish:\n\s+needs: \[plan, server, server-arm64, android, desktop\]\n\s+if: \$\{\{ !cancelled\(\) && needs\.plan\.result == 'success' && needs\.plan\.outputs\.needed == 'true' \}\}/,
    );
    for (const job of ["server", "server-arm64", "desktop", "android"]) {
      assert.match(workflow, new RegExp(`name: apply-ok-${job}\\b`));
    }
    assert.match(workflow, /\$RUNNER_TEMP\/in\/apply-ok-\$job\/apply-\$job\.json/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("apply allows explicit manual --skip override while still failing closed on unskipped failures", () => {
  const { root, src, store } = createApplyFixture([
    { id: "1-clean", file: "patches/own/1-clean.patch", diff: CLEAN_SERVER_DIFF },
    { id: "2-conflict", file: "patches/own/2-conflict.patch", diff: CONFLICTING_SERVER_DIFF },
  ]);
  try {
    // Skipping only the clean patch still fails closed because 2-conflict was not skipped.
    const partialOut = join(root, "apply-partial.json");
    const partialRun = spawnSync(
      process.execPath,
      [STORE_SCRIPT, "apply", "--src", src, "--out", partialOut, "--skip", "1-clean"],
      { cwd: store, encoding: "utf8", env: cleanEnv() },
    );
    assert.equal(partialRun.status, 1);
    const partialResult = JSON.parse(readFileSync(partialOut, "utf8")) as ApplyResult;
    assert.deepEqual(
      partialResult.skipped.map((item) => item.id),
      ["1-clean"],
    );
    assert.deepEqual(
      partialResult.failed?.map((item) => item.id),
      ["2-conflict"],
    );

    // Explicitly skipping the failing patch succeeds and records it in PATCHES.json.
    const overrideOut = join(root, "apply-override.json");
    const overrideRun = spawnSync(
      process.execPath,
      [STORE_SCRIPT, "apply", "--src", src, "--out", overrideOut, "--skip", "2-conflict"],
      { cwd: store, encoding: "utf8", env: cleanEnv() },
    );
    assert.equal(overrideRun.status, 0, overrideRun.stderr);
    const overrideResult = JSON.parse(readFileSync(overrideOut, "utf8")) as ApplyResult;
    assert.deepEqual(
      overrideResult.applied.map((item) => item.id),
      ["1-clean"],
    );
    assert.deepEqual(
      overrideResult.skipped.map((item) => ({ id: item.id, reason: item.reason })),
      [{ id: "2-conflict", reason: "left out by the run input" }],
    );
    assert.deepEqual(overrideResult.failed, []);
    assert.equal(overrideResult.server, true);

    const planFile = join(root, "plan.json");
    const noticesFile = join(root, "notices.json");
    const reportOut = join(root, "out");
    mkdirSync(reportOut, { recursive: true });
    writeFileSync(
      planFile,
      JSON.stringify({ needed: true, tag: "v0.1.18-nightly.20261219.6491", version: "0.1.18-nightly.20261219.6491", latest: true }),
    );
    writeFileSync(noticesFile, "[]");
    const reportRun = spawnSync(
      process.execPath,
      [
        STORE_SCRIPT,
        "report",
        "--plan",
        planFile,
        "--apply",
        overrideOut,
        "--notices",
        noticesFile,
        "--server",
        "built",
        "--android",
        "not-needed",
        "--desktop",
        "built",
        "--out",
        reportOut,
      ],
      { cwd: store, encoding: "utf8", env: cleanEnv() },
    );
    assert.equal(reportRun.status, 0, reportRun.stderr);
    const patchesJson = JSON.parse(readFileSync(join(reportOut, "PATCHES.json"), "utf8")) as {
      skipped: ReadonlyArray<{ id: string; reason: string }>;
      needsRepair: boolean;
    };
    assert.deepEqual(
      patchesJson.skipped.map((item) => ({ id: item.id, reason: item.reason })),
      [{ id: "2-conflict", reason: "left out by the run input" }],
    );
    assert.equal(patchesJson.needsRepair, true);

    // Explicit --skip all override works via CLI and leaves failed empty.
    assert.deepEqual([...parseSkipInput(" a , , b ")], ["a", "b"]);
    const skipAllOut = join(root, "apply-skip-all.json");
    const skipAllRun = spawnSync(
      process.execPath,
      [STORE_SCRIPT, "apply", "--src", src, "--out", skipAllOut, "--skip", "all"],
      { cwd: store, encoding: "utf8", env: cleanEnv() },
    );
    assert.equal(skipAllRun.status, 0, skipAllRun.stderr);
    const skipAllResult = JSON.parse(readFileSync(skipAllOut, "utf8")) as ApplyResult;
    assert.deepEqual(skipAllResult.failed, []);
    assert.equal(skipAllResult.skipped.length, 2);
    assert.equal(skipAllResult.server, false);
    assert.equal(skipAllResult.mobile, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("plan looks up a nightly past the 500 newest releases by exact tag and never promotes it to latest", (t) => {
  const { root, store } = createApplyFixture([]);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tag = "v0.1.10-nightly.20261101.1";
  const page = Array.from({ length: 30 }, (_, i) =>
    release(`v0.1.10-nightly.20261101.${31 - i}`, `2026-11-01T10:00:${String(31 - i).padStart(2, "0")}Z`),
  );
  writeFileSync(join(root, "page"), JSON.stringify(page));
  writeFileSync(join(root, "gh"), `#!/bin/sh
case "$*" in
  "api repos/pingdotgg/t3code/releases?per_page=100&page="[1-5]" "*) cat ../page ;;
  "api repos/pingdotgg/t3code/releases/tags/${tag} "*) cat ../exact ;;
  "api --paginate repos/test/store/releases?per_page=100 "*) ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 });
  const plan = (requested: string) => spawnSync(process.execPath, [STORE_SCRIPT, "plan", "--tag", requested, "--out", "plan.json"], {
    cwd: store, encoding: "utf8", env: { PATH: `${root}:/usr/bin`, GITHUB_REPOSITORY: "test/store" },
  });

  // No lookup for a listed nightly. A real lookup error must fail closed.
  assert.equal(JSON.parse(plan(page[0]!.tagName).stdout).latest, true);
  assert.equal(JSON.parse(plan(page[1]!.tagName).stdout).latest, false);
  assert.equal(plan(tag).status, 1);
  const old = release(tag, "2026-11-01T10:00:01Z");
  for (const invalid of [{ ...old, isDraft: true }, { ...old, publishedAt: null }, page[0]]) {
    writeFileSync(join(root, "exact"), JSON.stringify(invalid));
    assert.match(plan(tag).stderr, /upstream has no published release/);
  }
  writeFileSync(join(root, "exact"), JSON.stringify(old));
  assert.deepEqual(JSON.parse(plan(tag).stdout), { needed: true, tag, version: tag.slice(1), latest: false });
});

test("unknown exclusions fail before planning or applying, except PRs retired in this sync", (t) => {
  const { root, src, store } = createApplyFixture([
    { id: "1-clean", file: "patches/own/1-clean.patch", diff: CLEAN_SERVER_DIFF },
  ]);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = (...args: string[]) => spawnSync(process.execPath, [STORE_SCRIPT, ...args, "--out", "result.json"], {
    cwd: store, encoding: "utf8", env: { PATH: root },
  });
  for (const skip of ["1-cleen", "1-clean, 1-cleen, bad", "all,1-cleen"]) {
    const plan = run("plan", "--skip", skip);
    assert.equal(plan.status, 1);
    assert.match(plan.stderr, /Unknown --skip patch IDs: 1-cleen/);
    if (skip.includes("bad")) assert.match(plan.stderr, /1-cleen, bad/);
  }
  const apply = (...args: string[]) => run("apply", "--src", src, ...args);
  assert.match(apply("--skip", "1-cleen").stderr, /Unknown --skip patch IDs: 1-cleen/);
  assert.equal(readFileSync(join(src, "apps/server/src/app.ts"), "utf8"), "export const value = 1;\n");
  writeFileSync(join(store, "notices.json"), JSON.stringify([{ kind: "merged", pr: 42 }, { kind: "closed", pr: 41 }]));
  assert.match(apply("--skip", "pr-41", "--notices", "notices.json").stderr, /Unknown --skip patch IDs: pr-41/);
  const retired = apply("--skip", "pr-42,1-clean", "--notices", "notices.json");
  assert.equal(retired.status, 0, retired.stderr);
  assert.deepEqual(JSON.parse(retired.stdout).skipped.map((item: { id: string }) => item.id), ["1-clean"]);
});

test("a spaced mobile filename selects its build alone and alongside a server patch", (t) => {
  const path = "apps/mobile/src/New Panel.tsx";
  const mobile = `diff --git a/${path} b/${path}
new file mode 100644
--- /dev/null
+++ b/${path}
@@ -0,0 +1 @@
+export const panel = true;
`;
  for (const server of [false, true]) {
    const diff = server ? CLEAN_SERVER_DIFF + mobile : mobile;
    const { root, store, src } = createApplyFixture([{ id: "panel", file: "patches/own/panel.patch", diff }]);
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const result = JSON.parse(execFileSync(process.execPath, [STORE_SCRIPT, "apply", "--src", src, "--out", "apply.json"], {
      cwd: store, encoding: "utf8", env: cleanEnv(),
    }));
    assert.equal(result.mobile, true);
    assert.equal(result.server, server);
    assert.equal(readFileSync(join(src, path), "utf8"), "export const panel = true;\n");
  }
  assert.deepEqual(partsOf(patchPaths("diff --git a/docs/old guide.md b/docs/new guide.md\n")), []);
  assert.throws(() => patchPaths(mobile + 'diff --git "a/x" "b/x"\n'), /unsupported Git diff header/);
  assert.throws(() => patchPaths("diff --git a/b b/x b/y\n"), /unsupported Git diff header/);
});

test("publish downloads the plan, apply receipts and final products without the desktop input", () => {
  const workflow = readFileSync(NIGHTLY_WORKFLOW, "utf8");
  const publish = workflow.slice(workflow.indexOf("\n  publish:"));
  const pattern = /actions\/download-artifact@v4\s+with:\s+pattern: "(.+)"/.exec(publish)?.[1];
  assert.ok(pattern);
  assert.match(workflow, /actions\/download-artifact@v4\s+with:\s+name: desktop-bundle/);
  const server = ["server", "server-arm64", "desktop", "apply-ok-server", "apply-ok-server-arm64", "apply-ok-desktop"];
  const phone = ["android", "apply-ok-android"];
  for (const products of [[...server, ...phone], server, phone, ["apply-ok-server"], []]) {
    const required = ["plan", ...products];
    const uploaded = products.includes("server") ? [...required, "desktop-bundle"] : required;
    assert.deepEqual(uploaded.filter((name) => matchesGlob(name, pattern)), required);
  }
});
