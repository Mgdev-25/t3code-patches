// Patch store for T3 Code. One script with no model, run by .github/workflows/nightly.yml.
//
// Commands:
//   plan    --out <file> [--tag <tag> [--replace] | --fix] [--skip a,b]   pick the upstream base to publish
//   sync    --tag <tag> --notices <file>             drop merged PRs from patches.json
//   apply   --src <dir> --out <file> [--skip a,b] [--notices <file>]    apply the list to an upstream checkout
//   marker  --archive <file> --report <file>         put PATCHES.json in a built server archive
//   desktop-state  --server <result> --desktop <result>  the desktop state from the 2 job results
//   desktop-source --tag <tag>                       the store release whose desktop files to keep
//   desktop-check  --dir <dir> --version <v> --app-update <file>  check a built desktop app
//   previous-report --tag <tag> --out <file>         download PATCHES.json of the prior store release
//   report  --plan <f> --apply <f> --notices <f> --server <state> [--server-arm64 <state>]
//           --android <state> --desktop <state> [--desktop-from <tag>] [--upstream-notes <f>]
//           [--prev-report <f>] --out <dir>
//   version-code --version <v>                       the Android versionCode of a store version
//   prune   --keep-days <n>                          delete old store releases, keep the last stable bases
//
// Each command prints one JSON line. The pure functions below have tests in store.test.ts.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  existsSync,
  unlinkSync,
  readdirSync,
  renameSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const UPSTREAM = "pingdotgg/t3code";
export const MAX_OWN_PATCHES = 30;
export const NIGHTLY_TAG = /^v(\d+\.\d+\.\d+-nightly\.\d{8}\.\d+)$/;
export const STABLE_TAG = /^v\d+\.\d+\.\d+$/;
/**
 * The store tag of a fix build: the upstream tag of its base plus 2 digits, so …7100 gives …710001.
 * Upstream builds have 4 or 5 digits. This form is no longer clear when they reach 100000.
 */
const FIX_TAG = /^(v\d+\.\d+\.\d+-nightly\.\d{8}\.\d{4,})(0[1-9]|[1-9]\d)$/;
const MAX_FIXES = 99;
/** The stable bases whose releases and fixes stay, whatever their age. */
const KEEP_STABLE_BASES = 2;
const UPSTREAM_PAGES = 5;
const FULL_SHA = /^[0-9a-f]{40}$/;
const MIGRATIONS_DIR = "apps/server/src/persistence/Migrations/";

export interface UpstreamEntry {
  readonly pr: number;
  readonly head: string;
  readonly bug: number;
  readonly file: string;
  readonly title: string;
  readonly summary: string;
}

export interface OwnEntry {
  readonly id: string;
  readonly bug: number;
  readonly file: string;
  readonly title: string;
  readonly summary: string;
  readonly check: string;
  readonly dropWhen: string;
}

export interface PatchList {
  readonly keepDays: number;
  readonly upstream: ReadonlyArray<UpstreamEntry>;
  readonly own: ReadonlyArray<OwnEntry>;
}

export type Part = "server" | "mobile";

export interface Applied {
  readonly id: string;
  readonly parts: ReadonlyArray<Part>;
  /** First 12 hex chars of the patch file's SHA-256, so release notes spot rebased patches. */
  readonly sha256?: string;
  readonly title?: string;
  readonly summary?: string;
}

export interface Skipped {
  readonly id: string;
  readonly reason: string;
  readonly parts?: ReadonlyArray<Part>;
  readonly title?: string;
  readonly summary?: string;
}

export interface ApplyResult {
  readonly applied: ReadonlyArray<Applied>;
  readonly skipped: ReadonlyArray<Skipped>;
  readonly failed?: ReadonlyArray<Skipped>;
  readonly server: boolean;
  readonly mobile: boolean;
}

export interface Release {
  readonly tagName: string;
  readonly publishedAt: string;
  readonly isDraft?: boolean;
  /** The target commit. Upstream always sets the full SHA on its stables and nightlies. */
  readonly commit?: string;
}

/**
 * A build has 2 identities. `tag` is the upstream tag: the source, upstream's archives and the merged
 * PRs. `version` is the store version: our release tag `v<version>`, packages and archives. They differ
 * only for a fix build.
 */
export interface Plan {
  readonly needed: boolean;
  readonly tag: string;
  readonly version: string;
  readonly latest: boolean;
  /** Why no build is needed. */
  readonly reason?: string;
}

export interface PrState {
  readonly state: "OPEN" | "CLOSED" | "MERGED";
  readonly headRefOid: string;
  readonly mergeCommit: string | null;
}

export type Notice =
  | {
      readonly kind: "merged";
      readonly pr: number;
      readonly tag: string;
      readonly title?: string;
      readonly parts?: ReadonlyArray<Part>;
    }
  | { readonly kind: "new-head"; readonly pr: number; readonly head: string }
  | {
      readonly kind: "closed";
      readonly pr: number;
      readonly title?: string;
      readonly parts?: ReadonlyArray<Part>;
    };

export type MergedNotice = Extract<Notice, { readonly kind: "merged" }>;

/** The id of a list entry, as the report and the --skip input name it. */
export const entryId = (entry: UpstreamEntry | OwnEntry): string =>
  "pr" in entry ? `pr-${entry.pr}` : entry.id;

/** Upstream PRs first, then own patches, each in list order. Own patches can build on PRs. */
export const applyOrder = (list: PatchList): ReadonlyArray<UpstreamEntry | OwnEntry> => [
  ...list.upstream,
  ...list.own,
];

export function validateList(list: PatchList): ReadonlyArray<string> {
  const errors: string[] = [];
  if (list.own.length > MAX_OWN_PATCHES) {
    errors.push(`${list.own.length} own patches, the cap is ${MAX_OWN_PATCHES}`);
  }
  const ids = applyOrder(list).map(entryId);
  for (const id of new Set(ids)) {
    if (ids.filter((other) => other === id).length > 1) errors.push(`duplicate entry ${id}`);
  }
  for (const entry of list.upstream) {
    if (!/^[0-9a-f]{40}$/.test(entry.head)) errors.push(`pr-${entry.pr} head is not a full SHA`);
  }
  for (const entry of list.own) {
    if (!entry.check.trim() || !entry.dropWhen.trim()) {
      errors.push(`${entry.id} needs a check and a dropWhen line`);
    }
  }
  for (const entry of applyOrder(list)) {
    const id = entryId(entry);
    const title = typeof entry.title === "string" ? entry.title.trim() : "";
    const summary = typeof entry.summary === "string" ? entry.summary.trim() : "";
    if (!title || !summary) {
      errors.push(`${id} needs a title and a summary`);
    } else {
      if (/[*\r\n]/.test(title)) errors.push(`${id} title cannot contain '*' or newlines`);
      if (/[\r\n]/.test(summary)) errors.push(`${id} summary must be a single line`);
    }
  }
  return errors;
}

/** A space is legal in either path. Refuse quoted or ambiguous separators rather than guess. */
function diffPaths(header: string): [string, string] {
  const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(header);
  if (!match || match[2]!.includes(" b/")) {
    throw new Error("unsupported Git diff header (expected unquoted a/ and b/ paths): " + header);
  }
  return [match[1]!, match[2]!];
}

export function patchPaths(patch: string): ReadonlyArray<string> {
  const paths = new Set<string>();
  for (const [header] of patch.matchAll(/^diff --git .*$/gm)) {
    for (const path of diffPaths(header)) paths.add(path);
  }
  return [...paths];
}

interface MovedHunk {
  file: string;
  from: number;
  at: number;
  before: string;
}

/** The hunks that Git moved. Pairs its diagnostics by section order (printed paths may be quoted). */
export function movedHunks(patch: string, verbose: string): MovedHunk[] {
  type Hunk = { from: number; at: number; delta: number; before: string };
  const sections: { file: string; hunks: Hunk[] }[] = [];
  const seen = new Set<string>();
  const lines = patch.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith("diff --git ")) {
      const [file, destination] = diffPaths(Buffer.from(line, "latin1").toString("utf8"));
      for (const path of new Set([file, destination])) {
        if (seen.has(path)) throw new Error(`multiple patch sections for ${path}`);
        seen.add(path);
      }
      sections.push({ file, hunks: [] });
    }
    if (!line.startsWith("@@")) continue;
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    const section = sections.at(-1);
    if (!header || !section) throw new Error("cannot parse patch hunk: " + line);
    let old = Number(header[2] ?? 1);
    let remaining = Number(header[4] ?? 1);
    // An empty old range names the line before it. Git looks for a hunk at the plain new line.
    const from = Number(header[1]) + (old === 0 ? 1 : 0);
    const at = Number(header[3]) || 1;
    const hunk = { from, at, delta: remaining - old, before: "" };
    while (old > 0 || remaining > 0) {
      const body = lines[++i];
      if (body === undefined || !/^(?:[ +-]|$)/.test(body)) throw new Error("invalid hunk in " + section.file);
      const noNewline = lines[i + 1] === "\\ No newline at end of file";
      if (!body.startsWith("+")) {
        hunk.before += body.slice(1) + (noNewline ? "" : "\n");
        old--;
      }
      if (!body.startsWith("-")) remaining--;
      if (noNewline) i++;
    }
    section.hunks.push(hunk);
  }

  let index = -1;
  const mismatch = new Error("cannot match git apply diagnostics to patch hunks");
  for (const line of verbose.trimEnd().split("\n")) {
    // For example a changed file mode. Git applies the patch all the same.
    if (line.startsWith("warning: ")) continue;
    if (line.startsWith("Checking patch ")) {
      index++;
      continue;
    }
    const move = /^Hunk #(\d+) succeeded at (\d+) \(offset -?\d+ lines?\)\.$/.exec(line);
    const hunk = move && sections[index]?.hunks[Number(move[1]) - 1];
    if (!hunk) throw mismatch;
    hunk.at = Number(move[2]);
  }
  if (index + 1 !== sections.length) throw mismatch;

  // Git reports the line after it applied the earlier hunks, and it can put a hunk above one of
  // them. Take these hunks back, the last one first, to get the line before the patch. Only that
  // line tells if a hunk moved: Git's own offset is wrong after an earlier hunk lands below.
  return sections.flatMap(({ file, hunks }) =>
    hunks.flatMap(({ from, at, before }, number) => {
      for (const earlier of hunks.slice(0, number).reverse()) {
        if (at > earlier.at) at -= earlier.delta;
      }
      return at === from ? [] : [{ file, from, at, before }];
    }),
  );
}

/** The reason to refuse a moved hunk whose old text is at more than one line of `original`, or undefined. */
export function ambiguousHunk({ file, from, at, before }: MovedHunk, original: string): string | undefined {
  const matches: number[] = [];
  let line = 1;
  for (let start = 0; start < original.length; line++) {
    if (original.startsWith(before, start) && (before.endsWith("\n") || start + before.length === original.length)) {
      matches.push(line);
    }
    const end = original.indexOf("\n", start);
    if (end < 0) break;
    start = end + 1;
  }
  if (!matches.includes(at)) throw new Error(`cannot match moved hunk in ${file} at line ${at}`);
  if (matches.length < 2) return undefined;
  const other = matches.filter((n) => n !== at).join(", ");
  return `ambiguous hunk in ${file}: patch line ${from} moved to ${at}, also matches ${other}`;
}

/** Which build a patch needs. Docs change no build; `apps/mobile` is the phone; the rest is the server. */
export function partsOf(paths: ReadonlyArray<string>): ReadonlyArray<Part> {
  const parts = new Set<Part>();
  for (const path of paths) {
    if (path.startsWith("docs/") || path.endsWith(".md")) continue;
    parts.add(path.startsWith("apps/mobile/") ? "mobile" : "server");
  }
  return [...parts].sort();
}

/** A reason to refuse a patch before it is applied, or undefined. */
export function refusalOf(paths: ReadonlyArray<string>): string | undefined {
  return paths.some((path) => path.startsWith(MIGRATIONS_DIR))
    ? "adds a database migration, which blocks the next plain build"
    : undefined;
}

/** The upstream tag and the fix number of a store tag. A base build has fix 0. */
export function splitStoreTag(tag: string): { readonly upstreamTag: string; readonly fix: number } {
  const match = FIX_TAG.exec(tag);
  return match === null ? { upstreamTag: tag, fix: 0 } : { upstreamTag: match[1]!, fix: Number(match[2]) };
}

/** The Android versionCode: base build x 100 + fix number. Android refuses a lower one. */
export function androidVersionCode(version: string): number {
  if (!NIGHTLY_TAG.test(`v${version}`)) throw new Error(`${version} is not a store version`);
  const { upstreamTag, fix } = splitStoreTag(`v${version}`);
  return nightlyKey(upstreamTag)[4]! * 100 + fix;
}

const isPublished = (release: Release): boolean => !release.isDraft && Boolean(release.publishedAt);

const isStableTwin = (nightly: Release, upstream: ReadonlyArray<Release>): boolean =>
  FULL_SHA.test(nightly.commit ?? "") &&
  upstream.some(
    (release) => STABLE_TAG.test(release.tagName) && isPublished(release) && release.commit === nightly.commit,
  );

/** The newest stable of upstream, or an error. A bad read must never look like "no twin". */
function checkedStable(stable: Release | undefined): Release {
  if (stable === undefined || !STABLE_TAG.test(stable.tagName) || !isPublished(stable)) {
    throw new Error(`upstream's latest release ${stable?.tagName ?? "(none)"} is not a published stable`);
  }
  if (!FULL_SHA.test(stable.commit ?? "")) throw new Error(`${stable.tagName} names no commit`);
  return stable;
}

/** The highest nightly with the commit of a stable, or undefined. */
const twinOf = (stable: Release, nightlies: ReadonlyArray<Release>): string | undefined =>
  nightlies
    .filter((release) => release.commit === stable.commit)
    .map((release) => release.tagName)
    .sort(compareNightly)
    .at(-1);

/**
 * The upstream build to publish.
 * - Default: the nightly with the commit of the newest stable. It is needed only when it is higher than
 *   each store version, because an installed app never goes back.
 * - `tag`: a manual choice of one nightly. `replace` publishes it again.
 * - `fix`: the base of the highest store version again, with the patches of today and a higher version.
 */
export function selectTarget(input: {
  readonly upstream: ReadonlyArray<Release>;
  readonly stable?: Release;
  readonly lookup?: (tag: string) => Release;
  readonly store: ReadonlyArray<Release>;
  readonly tag?: string;
  readonly replace?: boolean;
  readonly fix?: boolean;
}): Plan {
  const nightlies = input.upstream
    .filter((release) => isPublished(release) && NIGHTLY_TAG.test(release.tagName))
    .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
  if (nightlies.length === 0) throw new Error("upstream has no published nightly");
  const highest = input.store
    .map((release) => release.tagName)
    .filter((tag) => NIGHTLY_TAG.test(tag))
    .sort(compareNightly)
    .at(-1);
  const upstreamRelease = (tag: string): Release => {
    // An exact lookup can confirm an older manual choice, but must never promote it to latest.
    const release = nightlies.find((item) => item.tagName === tag) ?? input.lookup?.(tag);
    if (release?.tagName !== tag || !isPublished(release)) {
      throw new Error(`upstream has no published release ${tag}`);
    }
    return release;
  };
  const wanted = input.tag?.trim();

  if (input.fix) {
    if (wanted || input.replace) throw new Error("a fix build takes no tag and no replace");
    if (highest === undefined) throw new Error("the store has no release to fix");
    const { upstreamTag, fix } = splitStoreTag(highest);
    if (fix >= MAX_FIXES) throw new Error(`${upstreamTag} already has ${MAX_FIXES} fixes`);
    const tag = `${upstreamTag}${String(fix + 1).padStart(2, "0")}`;
    if (splitStoreTag(tag).upstreamTag !== upstreamTag || compareNightly(tag, highest) <= 0) {
      throw new Error(`${tag} is not a fix version higher than ${highest}`);
    }
    // A fix is higher than each nightly of its own date. So it would hide a stable that upstream
    // still cuts from one of them. A later nightly rules that out.
    const date = nightlyKey(upstreamTag)[3]!;
    if (
      !isStableTwin(upstreamRelease(upstreamTag), input.upstream) &&
      !nightlies.some((release) => nightlyKey(release.tagName)[3]! > date)
    ) {
      throw new Error(`a fix of ${upstreamTag} must wait until upstream has a nightly with a later date`);
    }
    // The newest stable can already be out, on a nightly of that date, with no store build yet.
    const twin = twinOf(checkedStable(input.stable), nightlies);
    if (twin !== undefined && compareNightly(twin, highest) > 0 && compareNightly(tag, twin) > 0) {
      throw new Error(`${tag} would hide the stable ${input.stable!.tagName}. Build ${twin} first`);
    }
    return { needed: true, tag: upstreamTag, version: tag.slice(1), latest: true };
  }

  if (wanted) {
    const version = NIGHTLY_TAG.exec(wanted)?.[1];
    if (version === undefined) throw new Error(`${wanted} is not a nightly tag`);
    const release = upstreamRelease(wanted);
    const needed = input.replace === true || !input.store.some((item) => item.tagName === wanted);
    return {
      needed,
      tag: wanted,
      version,
      latest:
        (wanted === nightlies[0]!.tagName || isStableTwin(release, input.upstream)) &&
        (highest === undefined || compareNightly(highest, wanted) <= 0),
      ...(needed ? {} : { reason: `not needed: the store has ${wanted}` }),
    };
  }

  if (input.replace) throw new Error("replace needs a tag");
  const stable = checkedStable(input.stable);
  if (highest === undefined) throw new Error("the store release list has no release");
  const twin = twinOf(stable, nightlies);
  if (twin === undefined) {
    const reason = `not needed: stable ${stable.tagName} has no nightly of the same commit`;
    return { needed: false, tag: "", version: "", latest: false, reason };
  }
  const needed = compareNightly(twin, highest) > 0;
  return {
    needed,
    tag: twin,
    version: twin.slice(1),
    latest: needed,
    ...(needed ? {} : { reason: `not needed: the store has ${highest}` }),
  };
}

/** Version core, date and build number of a nightly tag, in the order that compares. */
function nightlyKey(tag: string): ReadonlyArray<number> {
  const match = /^v(\d+)\.(\d+)\.(\d+)-nightly\.(\d{8})\.(\d+)$/.exec(tag);
  if (match === null) throw new Error(`${tag} is not a nightly tag`);
  return match.slice(1).map(Number);
}

/** Orders 2 nightly tags by version core, then by date, then by build number, as each updater does. */
export function compareNightly(a: string, b: string): number {
  const keyB = nightlyKey(b);
  return nightlyKey(a).map((part, index) => part - keyB[index]!).find((difference) => difference !== 0) ?? 0;
}

/**
 * The list after an upstream nightly. A PR merged into `tag` leaves the list. The merge is read
 * from the PR state and its merge commit, because a squash merge does not keep the head SHA.
 * A PR with a new head keeps its pin. A closed PR stays until Morgan decides.
 */
export function syncEntries(input: {
  readonly entries: ReadonlyArray<UpstreamEntry>;
  readonly states: ReadonlyMap<number, PrState>;
  readonly inTag: (mergeCommit: string) => boolean;
  readonly tag: string;
  readonly partsOfEntry?: (entry: UpstreamEntry) => ReadonlyArray<Part> | undefined;
}): { readonly keep: ReadonlyArray<UpstreamEntry>; readonly notices: ReadonlyArray<Notice> } {
  const keep: UpstreamEntry[] = [];
  const notices: Notice[] = [];
  for (const entry of input.entries) {
    const state = input.states.get(entry.pr);
    if (state === undefined) throw new Error(`no state for PR ${entry.pr}`);
    const title = entry.title.trim();
    const parts = input.partsOfEntry?.(entry);
    if (state.state === "MERGED" && state.mergeCommit !== null && input.inTag(state.mergeCommit)) {
      notices.push({
        kind: "merged",
        pr: entry.pr,
        tag: input.tag,
        ...(title ? { title } : {}),
        ...(parts !== undefined ? { parts } : {}),
      });
      continue;
    }
    keep.push(entry);
    if (state.state === "CLOSED") {
      notices.push({
        kind: "closed",
        pr: entry.pr,
        ...(title ? { title } : {}),
        ...(parts !== undefined ? { parts } : {}),
      });
    } else if (state.state === "OPEN" && state.headRefOid !== entry.head) {
      notices.push({ kind: "new-head", pr: entry.pr, head: state.headRefOid });
    }
  }
  return { keep, notices };
}

/**
 * Store releases to delete: those older than `keepDays`. The newest one always stays, and so does each
 * release of the last 2 stable bases with their fixes. `upstream` tells which bases are stable.
 */
export function releasesToPrune(
  releases: ReadonlyArray<Release>,
  now: Date,
  keepDays: number,
  upstream: ReadonlyArray<Release>,
): ReadonlyArray<string> {
  const nightlies = releases
    .filter((release) => NIGHTLY_TAG.test(release.tagName))
    .sort((a, b) => compareNightly(b.tagName, a.tagName));
  const cutoff = now.getTime() - keepDays * 24 * 60 * 60 * 1000;
  const baseOf = (release: Release) => splitStoreTag(release.tagName).upstreamTag;
  const twins = new Set(
    upstream
      .filter((release) => NIGHTLY_TAG.test(release.tagName) && isStableTwin(release, upstream))
      .map((release) => release.tagName),
  );
  const stableBases = [...new Set(nightlies.map(baseOf))].filter((tag) => twins.has(tag));
  const kept = new Set(stableBases.slice(0, KEEP_STABLE_BASES));
  return nightlies
    .slice(1)
    .filter((release) => !kept.has(baseOf(release)))
    .filter((release) => Date.parse(release.publishedAt) < cutoff)
    .map((release) => release.tagName);
}

export type BuildState = "built" | "copied" | "failed" | "not-needed";

/** A GitHub Actions job result, as `needs.<job>.result` gives it. */
export type JobResult = "success" | "failure" | "cancelled" | "skipped";

/** The Linux x64 desktop files of a release. electron-updater reads the manifest, then the AppImage. */
export const DESKTOP_APPIMAGE = "T3-Code-Nightly-x86_64.AppImage";
export const DESKTOP_MANIFEST = "nightly-linux.yml";
export const DESKTOP_FILES: ReadonlyArray<string> = [DESKTOP_APPIMAGE, DESKTOP_MANIFEST];

/**
 * The desktop state of a release. The desktop job packages the bundle of the server job, so it
 * runs only after a server build. With no server patch there is nothing to build: the release
 * keeps the desktop files of the last store release, as it does after a failed build.
 */
export function desktopState(server: JobResult, desktop: JobResult): BuildState {
  if (server === "skipped") return "not-needed";
  return server === "success" && desktop === "success" ? "built" : "failed";
}

export interface ReleaseAssets {
  readonly tagName: string;
  readonly assets: ReadonlyArray<string>;
}

/** The newest store nightly other than `tag` that holds both desktop files, or undefined. */
export function lastDesktopRelease(releases: ReadonlyArray<ReleaseAssets>, tag: string): string | undefined {
  return releases
    .filter((release) => release.tagName !== tag && NIGHTLY_TAG.test(release.tagName))
    .filter((release) => DESKTOP_FILES.every((file) => release.assets.includes(file)))
    .sort((a, b) => compareNightly(b.tagName, a.tagName))[0]?.tagName;
}

export interface ManifestFile {
  readonly url: string;
  readonly sha512: string;
  readonly size: number;
}

export interface UpdateManifest {
  readonly version: string;
  readonly path: string;
  readonly sha512: string;
  readonly files: ReadonlyArray<ManifestFile>;
}

/**
 * Reads the few fields of an electron-builder update manifest that the store checks. The file is
 * flat YAML: top keys, and a `files` list of `- url:` entries with indented keys.
 */
export function parseUpdateManifest(text: string): UpdateManifest {
  const top: Record<string, string> = {};
  const files: Array<Record<string, string>> = [];
  for (const line of text.split(/\r?\n/)) {
    const entry = /^\s+-\s+(\w+):\s*(.*)$/.exec(line);
    const field = /^\s+(\w+):\s*(.*)$/.exec(line);
    const key = /^(\w+):\s*(.*)$/.exec(line);
    if (entry !== null) files.push({ [entry[1]!]: unquote(entry[2]!) });
    else if (field !== null && files.length > 0) files[files.length - 1]![field[1]!] = unquote(field[2]!);
    else if (key !== null) top[key[1]!] = unquote(key[2]!);
  }
  return {
    version: top.version ?? "",
    path: top.path ?? "",
    sha512: top.sha512 ?? "",
    files: files.map((file) => ({ url: file.url ?? "", sha512: file.sha512 ?? "", size: Number(file.size) })),
  };
}

const unquote = (value: string) => value.trim().replace(/^(['"])(.*)\1$/, "$2");

/** What is wrong with a built desktop manifest for the AppImage `appImage` of `version`. */
export function checkDesktopManifest(
  manifest: UpdateManifest,
  version: string,
  appImage: { readonly sha512: string; readonly size: number },
): ReadonlyArray<string> {
  const errors: string[] = [];
  if (manifest.version !== version) errors.push(`manifest version ${manifest.version}, expected ${version}`);
  if (manifest.path !== DESKTOP_APPIMAGE) errors.push(`manifest path ${manifest.path}, expected ${DESKTOP_APPIMAGE}`);
  if (manifest.sha512 !== appImage.sha512) errors.push("manifest sha512 does not match the AppImage");
  const file = manifest.files.find((item) => item.url === DESKTOP_APPIMAGE);
  if (file === undefined) errors.push(`manifest lists no ${DESKTOP_APPIMAGE}`);
  else {
    if (file.sha512 !== appImage.sha512) errors.push("files entry sha512 does not match the AppImage");
    if (file.size !== appImage.size) errors.push(`files entry size ${file.size}, the AppImage has ${appImage.size}`);
  }
  return errors;
}

/**
 * What is wrong with the app-update.yml inside the AppImage. It must name the store repo, so an
 * installed store build keeps updating from the store, and the nightly channel.
 */
export function checkAppUpdateYml(text: string, repo: string): ReadonlyArray<string> {
  const fields = new Map<string, string>();
  for (const match of text.matchAll(/^(\w+):\s*(.*)$/gm)) fields.set(match[1]!, unquote(match[2]!));
  const [owner, name] = repo.split("/");
  const errors: string[] = [];
  if (fields.get("provider") !== "github") errors.push(`provider ${fields.get("provider")}, expected github`);
  if (fields.get("owner") !== owner || fields.get("repo") !== name) {
    errors.push(`feed ${fields.get("owner")}/${fields.get("repo")}, expected ${repo}`);
  }
  if (fields.get("channel") !== "nightly") errors.push(`channel ${fields.get("channel")}, expected nightly`);
  return errors;
}

/** `version` is the store version and `upstreamTag` its base. They differ for a fix build. */
export interface Report {
  readonly version: string;
  readonly upstreamTag: string;
  readonly server: BuildState;
  readonly serverArm64?: BuildState;
  readonly android: BuildState;
  readonly desktop: BuildState;
  /** The store release whose desktop files this release keeps, when it did not build its own. */
  readonly desktopFrom: string | null;
  readonly applied: ReadonlyArray<Applied>;
  readonly skipped: ReadonlyArray<Skipped>;
  readonly notices: ReadonlyArray<Notice>;
  /** True when a repair chat has work: a skipped patch, a failed build or a closed PR. */
  readonly needsRepair: boolean;
}

/** Prior healthy desktop baseline plus merged notices carried across failed or replaced runs. */
export interface PreviousContext {
  readonly baseline: Report | null;
  readonly carriedMergedNotices: ReadonlyArray<MergedNotice>;
}

export function buildReport(input: {
  readonly plan: Plan;
  readonly apply: ApplyResult;
  readonly notices: ReadonlyArray<Notice>;
  readonly server: BuildState;
  readonly serverArm64?: BuildState | undefined;
  readonly android: BuildState;
  readonly desktop: BuildState;
  readonly desktopFrom?: string | undefined;
}): Report {
  return {
    version: input.plan.version,
    upstreamTag: input.plan.tag,
    server: input.server,
    ...(input.serverArm64 === undefined ? {} : { serverArm64: input.serverArm64 }),
    android: input.android,
    desktop: input.desktop,
    desktopFrom: input.desktop === "built" ? null : (input.desktopFrom ?? null),
    applied: input.apply.applied,
    skipped: input.apply.skipped,
    notices: input.notices,
    needsRepair:
      input.apply.skipped.length > 0 ||
      (input.apply.failed?.length ?? 0) > 0 ||
      input.server === "failed" ||
      input.serverArm64 === "failed" ||
      input.android === "failed" ||
      input.desktop === "failed" ||
      input.notices.some((notice) => notice.kind === "closed"),
  };
}

/** Store nightlies strictly older than `tag` that hold PATCHES.json, newest first. */
export function previousReportTags(releases: ReadonlyArray<ReleaseAssets>, tag: string): ReadonlyArray<string> {
  return releases
    .filter((release) => NIGHTLY_TAG.test(release.tagName) && compareNightly(release.tagName, tag) < 0)
    .filter((release) => release.assets.includes("PATCHES.json"))
    .sort((a, b) => compareNightly(b.tagName, a.tagName))
    .map((release) => release.tagName);
}

/** True when a release shipped a non-failed server build (or clean upstream copy). */
export const isPublishedServerBaseline = (report: Report): boolean => report.server !== "failed";

/**
 * Picks the newest prior report whose server build did not fail as the baseline and carries
 * forward any `merged` notices from a same-tag release being replaced and from failed releases
 * skipped along the way, even when no older healthy baseline exists.
 */
export function selectPreviousBaseline(
  reports: ReadonlyArray<Report>,
  sameTagReport?: Report | null,
): PreviousContext {
  const carried: MergedNotice[] = [];
  const collectMerged = (report: Report) => {
    for (const notice of report.notices) {
      if (notice.kind === "merged") carried.push(notice);
    }
  };
  if (sameTagReport !== null && sameTagReport !== undefined) {
    collectMerged(sameTagReport);
  }
  let baseline: Report | null = null;
  for (const report of reports) {
    if (isPublishedServerBaseline(report)) {
      baseline = report;
      break;
    }
    collectMerged(report);
  }
  const seen = new Set<number>();
  const carriedMergedNotices = carried.filter((notice) => {
    if (seen.has(notice.pr)) return false;
    seen.add(notice.pr);
    return true;
  });
  return { baseline, carriedMergedNotices };
}

function normalizePrevious(previous?: Report | PreviousContext | null): PreviousContext {
  if (previous === null || previous === undefined) {
    return { baseline: null, carriedMergedNotices: [] };
  }
  if ("baseline" in previous) {
    return {
      baseline:
        previous.baseline !== null && isPublishedServerBaseline(previous.baseline)
          ? previous.baseline
          : null,
      carriedMergedNotices: previous.carriedMergedNotices,
    };
  }
  return {
    baseline: isPublishedServerBaseline(previous) ? previous : null,
    carriedMergedNotices: [],
  };
}

/** Keeps merged notices recorded for `tag` on an earlier run when a `replace` run republishes `tag`. */
export function preserveSameTagMergedNotices(
  notices: ReadonlyArray<Notice>,
  previous: Report | PreviousContext | null | undefined,
  tag: string,
): ReadonlyArray<Notice> {
  const existing = new Set(
    notices.filter((notice) => notice.kind === "merged").map((notice) => notice.pr),
  );
  const restored = normalizePrevious(previous).carriedMergedNotices.filter(
    (notice) => notice.tag === tag && !existing.has(notice.pr),
  );
  return restored.length > 0 ? [...notices, ...restored] : notices;
}

const FULL_CHANGELOG_MARKER = /<details>\s*<summary>\s*Full changelog\s*<\/summary>/i;

interface PatchMeta {
  readonly parts?: ReadonlyArray<Part> | undefined;
  readonly title?: string | undefined;
}

const hasServerPart = (parts?: ReadonlyArray<Part>): boolean =>
  parts !== undefined && parts.includes("server");

const ensurePeriod = (text: string): string => {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
};

function formatPatchBullet(title: string, body: string): string {
  const cleanTitle = title.trim().replace(/\.+$/, "").replace(/\*/g, "");
  return `- **🟣 ${cleanTitle}.** ${ensurePeriod(body)}`;
}

function mergeMeta(...sources: ReadonlyArray<PatchMeta | undefined>): PatchMeta {
  return {
    parts: sources.find((source) => source?.parts !== undefined)?.parts,
    title: sources.find((source) => source?.title?.trim())?.title,
  };
}

/**
 * Upstream-style `- **🟣 Title.** Description.` bullets for server and desktop patches that changed
 * compared to the previous published store build, were left out, newly closed upstream, or failed
 * to build. Mobile-only patches stay in PATCHES.json and the collapsed Store patches block. Empty
 * when clean and unchanged so the desktop update notice stays pure upstream T3 Code notes.
 */
export function patchChangeLines(
  report: Report,
  previous?: Report | PreviousContext | null,
): ReadonlyArray<string> {
  if (report.server === "failed") {
    const label = report.desktop === "failed" ? "Server and desktop" : "Server";
    return [
      formatPatchBullet(
        "Store build failed",
        `${label} build failed, check the release details.`,
      ),
    ];
  }

  const { baseline, carriedMergedNotices } = normalizePrevious(previous);

  const bullets: string[] = [];
  const currentMeta = new Map<string, PatchMeta>();
  for (const item of report.applied) currentMeta.set(item.id, item);
  for (const item of report.skipped) currentMeta.set(item.id, item);

  const prevMeta = new Map<string, PatchMeta>();
  if (baseline !== null) {
    for (const item of baseline.applied) prevMeta.set(item.id, item);
    for (const item of baseline.skipped) prevMeta.set(item.id, item);
  }

  const noticeMeta = new Map<string, PatchMeta>();
  for (const notice of carriedMergedNotices) {
    noticeMeta.set(`pr-${notice.pr}`, { parts: notice.parts, title: notice.title });
  }
  for (const notice of report.notices) {
    if (notice.kind === "merged" || notice.kind === "closed") {
      noticeMeta.set(`pr-${notice.pr}`, { parts: notice.parts, title: notice.title });
    }
  }

  const labelOf = (id: string, meta?: PatchMeta): string => meta?.title?.trim() || id;
  const merged = new Set([
    ...report.notices.filter((notice) => notice.kind === "merged").map((notice) => `pr-${notice.pr}`),
    ...carriedMergedNotices.map((notice) => `pr-${notice.pr}`),
  ]);
  const prevSkipped = new Set((baseline?.skipped ?? []).map((item) => item.id));
  const prevClosed = new Set(
    (baseline?.notices ?? [])
      .filter((notice) => notice.kind === "closed")
      .map((notice) => `pr-${notice.pr}`),
  );
  const newlyClosed = new Set(
    report.notices
      .filter((notice) => notice.kind === "closed")
      .map((notice) => `pr-${notice.pr}`)
      .filter((id) => !prevClosed.has(id)),
  );
  const handledClosed = new Set<string>();

  if (baseline !== null) {
    const prevApplied = new Map(baseline.applied.map((item) => [item.id, item] as const));
    for (const item of report.applied) {
      if (!item.parts.includes("server")) continue;
      const prev = prevApplied.get(item.id);
      const closed = newlyClosed.has(item.id);
      if (prev === undefined) {
        const base = ensurePeriod(item.summary?.trim() || "Included in this store build.");
        if (closed) {
          handledClosed.add(item.id);
          bullets.push(
            formatPatchBullet(
              `${labelOf(item.id, item)} (closed upstream)`,
              `${base} Upstream PR closed without merge, review needed.`,
            ),
          );
        } else {
          bullets.push(formatPatchBullet(labelOf(item.id, item), base));
        }
      } else if (prev.sha256 !== undefined && item.sha256 !== undefined && prev.sha256 !== item.sha256) {
        const base = ensurePeriod(item.summary?.trim() || "Updated for this nightly.");
        if (closed) {
          handledClosed.add(item.id);
          bullets.push(
            formatPatchBullet(
              `${labelOf(item.id, item)} (updated, closed upstream)`,
              `${base} Upstream PR closed without merge, review needed.`,
            ),
          );
        } else {
          bullets.push(formatPatchBullet(`${labelOf(item.id, item)} (updated)`, base));
        }
      }
    }
    const currentIds = new Set([
      ...report.applied.map((item) => item.id),
      ...report.skipped.map((item) => item.id),
    ]);
    const prevIds = [
      ...new Set([
        ...baseline.applied.map((item) => item.id),
        ...baseline.skipped.map((item) => item.id),
        ...merged,
      ]),
    ];
    for (const id of prevIds) {
      if (currentIds.has(id)) continue;
      const meta = mergeMeta(noticeMeta.get(id), prevMeta.get(id));
      if (!hasServerPart(meta.parts)) continue;
      if (merged.has(id)) {
        bullets.push(
          formatPatchBullet(
            `${labelOf(id, meta)} (merged upstream)`,
            "Included in upstream T3 Code, store patch dropped.",
          ),
        );
      } else {
        bullets.push(
          formatPatchBullet(`${labelOf(id, meta)} (dropped)`, "Removed from the store patch list."),
        );
      }
    }
  } else {
    for (const id of merged) {
      const meta = noticeMeta.get(id);
      if (!hasServerPart(meta?.parts)) continue;
      bullets.push(
        formatPatchBullet(
          `${labelOf(id, meta)} (merged upstream)`,
          "Included in upstream T3 Code, store patch dropped.",
        ),
      );
    }
  }

  for (const item of report.skipped) {
    if (!hasServerPart(item.parts)) continue;
    const closed = newlyClosed.has(item.id);
    if (prevSkipped.has(item.id) && !closed) continue;
    const detail = item.summary?.trim();
    if (closed) {
      handledClosed.add(item.id);
      bullets.push(
        formatPatchBullet(
          `${labelOf(item.id, item)} (left out, closed upstream)`,
          "Not included in this build. Upstream PR closed without merge, review needed.",
        ),
      );
    } else {
      bullets.push(
        formatPatchBullet(
          `${labelOf(item.id, item)} (left out)`,
          detail ? `Not included in this build. ${ensurePeriod(detail)}` : "Not included in this build.",
        ),
      );
    }
  }

  for (const id of newlyClosed) {
    if (handledClosed.has(id)) continue;
    const meta = mergeMeta(currentMeta.get(id), noticeMeta.get(id), prevMeta.get(id));
    if (!hasServerPart(meta.parts)) continue;
    bullets.push(
      formatPatchBullet(
        `${labelOf(id, meta)} (closed upstream)`,
        "Upstream PR closed without merge, review needed.",
      ),
    );
  }

  if (report.desktop === "failed") {
    bullets.push(
      formatPatchBullet("Store build failed", "Desktop build failed, check the release details."),
    );
  }

  return bullets;
}

function storeSummary(report: Report): string {
  const line = (applied: Applied) => `- ${applied.id} (${applied.parts.join(", ") || "docs"})`;
  const arm64Summary = report.serverArm64 === undefined ? "" : ` Server arm64 archive: ${report.serverArm64}.`;
  return [
    `Upstream ${report.upstreamTag} plus the patches below.`,
    "",
    `Server archive: ${report.server}.${arm64Summary} Android APK: ${report.android}. Desktop AppImage: ${report.desktop}${
      report.desktopFrom === null ? "" : `, files of ${report.desktopFrom}`
    }.`,
    "",
    "Applied:",
    ...(report.applied.length > 0 ? report.applied.map(line) : ["- none"]),
    "",
    "Left out:",
    ...(report.skipped.length > 0
      ? report.skipped.map((skipped) => `- ${skipped.id}: ${skipped.reason}`)
      : ["- none"]),
    ...(report.notices.length > 0
      ? ["", "Notices:", ...report.notices.map((notice) => `- ${JSON.stringify(notice)}`)]
      : []),
    "",
    "PATCHES.json holds the same data.",
  ].join("\n");
}

function insertSummaryBullets(upstreamNotes: string, bullets: ReadonlyArray<string>): string {
  const block = bullets.join("\n");
  const detailsIdx = upstreamNotes.search(FULL_CHANGELOG_MARKER);
  const head = detailsIdx >= 0 ? upstreamNotes.slice(0, detailsIdx) : upstreamNotes;
  const tail = detailsIdx >= 0 ? upstreamNotes.slice(detailsIdx) : "";
  const plusMatch = /\n+### Plus \d+ more /m.exec(head);
  if (plusMatch !== null) {
    const before = head.slice(0, plusMatch.index);
    const sep = /(?:^|\n)[-*]\s+[^\n]*$/.test(before) ? "\n" : "\n\n";
    return `${before}${sep}${block}${head.slice(plusMatch.index)}${tail}`;
  }
  const before = head.trimEnd();
  const sep = /(?:^|\n)[-*]\s+[^\n]*$/.test(before) ? "\n" : "\n\n";
  if (detailsIdx >= 0) {
    return `${before}${sep}${block}\n\n${tail}`;
  }
  return `${before}${sep}${block}`;
}

export function releaseNotes(
  report: Report,
  options?: {
    readonly upstreamNotes?: string | undefined;
    readonly previousReport?: Report | PreviousContext | null | undefined;
  },
): string {
  const upstream = options?.upstreamNotes?.trim();
  if (!upstream) return storeSummary(report);
  const bullets = patchChangeLines(report, options?.previousReport);
  const body = bullets.length === 0 ? upstream : insertSummaryBullets(upstream, bullets);
  // T3 Desktop parses only text before `<details><summary>Full changelog</summary>`, so a second
  // collapsed block after it keeps full patch status on GitHub without polluting the update popup.
  if (FULL_CHANGELOG_MARKER.test(body)) {
    return `${body}\n\n<details>\n<summary>Store patches</summary>\n\n${storeSummary(report)}\n\n</details>`;
  }
  return body;
}

// ---------------------------------------------------------------------------------------------
// Side effects. Each uses git, gh or tar.

const run = (command: string, args: ReadonlyArray<string>, cwd?: string): string =>
  execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function applyPatch(src: string, patchFile: string, patch: string): string | undefined {
  const git = (...flags: string[]) => spawnSync("git", ["apply", ...flags, "--whitespace=nowarn", patchFile], {
    cwd: src,
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
  });
  const failure = (result: ReturnType<typeof git>) => {
    const lines = (result.stderr || String(result.error)).trim().split("\n");
    const errors = lines.filter((line) => !/^(Checking patch |Hunk #\d+ succeeded )/.test(line));
    return `does not apply: ${errors.slice(-3).join(" ")}`;
  };
  const check = git("--check", "--verbose");
  if (check.status !== 0) return failure(check);
  try {
    const reasons: string[] = [];
    let file: string | undefined;
    let original = "";
    for (const hunk of movedHunks(patch, check.stderr)) {
      if (file !== hunk.file) {
        file = hunk.file;
        original = readFileSync(join(src, file), "latin1");
      }
      const reason = ambiguousHunk(hunk, original);
      if (reason) reasons.push(reason);
    }
    if (reasons.length) return reasons.join("; ");
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  const result = git();
  return result.status === 0 ? undefined : failure(result);
}

const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8")) as T;
const writeJson = (file: string, value: unknown) =>
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

const LIST_FILE = "patches.json";
const loadList = (): PatchList => readJson<PatchList>(LIST_FILE);

function storeRepo(): string {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) throw new Error("GITHUB_REPOSITORY is not set");
  return repo;
}

const RELEASE_FIELDS = "{tagName: .tag_name, publishedAt: .published_at, isDraft: .draft, commit: .target_commitish}";

function listReleases(repo: string): ReadonlyArray<Release> {
  const out = run("gh", [
    "api",
    "--paginate",
    `repos/${repo}/releases?per_page=100`,
    "--jq",
    `.[] | ${RELEASE_FIELDS}`,
  ]);
  return out
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Release)
    .filter((release) => release.publishedAt !== null);
}

function listReleaseAssets(repo: string): ReadonlyArray<ReleaseAssets> {
  const out = run("gh", [
    "api",
    "--paginate",
    `repos/${repo}/releases?per_page=100`,
    "--jq",
    ".[] | select(.draft | not) | {tagName: .tag_name, assets: [.assets[].name]}",
  ]);
  return out
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as ReleaseAssets);
}

/** The sha512 in base64 and the size of a file, as electron-builder writes them. */
function fileDigest(file: string): { readonly sha512: string; readonly size: number } {
  return { sha512: createHash("sha512").update(readFileSync(file)).digest("base64"), size: statSync(file).size };
}

const readRelease = (path: string): Release =>
  JSON.parse(run("gh", ["api", `repos/${UPSTREAM}/releases/${path}`, "--jq", RELEASE_FIELDS])) as Release;

/** The newest 500 upstream releases. Upstream has more, so an empty page is a failed read, not the end. */
function upstreamReleases(): ReadonlyArray<Release> {
  return Array.from({ length: UPSTREAM_PAGES }, (_, index) => {
    const path = `repos/${UPSTREAM}/releases?per_page=100&page=${index + 1}`;
    const page = JSON.parse(run("gh", ["api", path, "--jq", `[.[] | ${RELEASE_FIELDS}]`])) as Release[];
    if (page.length === 0) throw new Error(`read of ${path} gave no release`);
    return page;
  }).flat();
}

function prState(pr: number): PrState {
  const raw = JSON.parse(
    run("gh", ["pr", "view", String(pr), "--repo", UPSTREAM, "--json", "state,headRefOid,mergeCommit"]),
  ) as { state: PrState["state"]; headRefOid: string; mergeCommit: { oid: string } | null };
  return { state: raw.state, headRefOid: raw.headRefOid, mergeCommit: raw.mergeCommit?.oid ?? null };
}

/** True when `tag` holds `commit`. GitHub's compare reads "behind" or "identical" then. */
function tagHolds(tag: string, commit: string): boolean {
  const status = run("gh", [
    "api",
    `repos/${UPSTREAM}/compare/${tag}...${commit}`,
    "--jq",
    ".status",
  ]).trim();
  return status === "behind" || status === "identical";
}

export function parseSkipInput(raw?: string): ReadonlySet<string> {
  return new Set(
    (raw ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter((id) => id !== ""),
  );
}

function checkSkip(list: PatchList, skip: ReadonlySet<string>, notices: readonly Notice[] = []) {
  const known = new Set(applyOrder(list).map(entryId));
  // Sync can retire a PR between the manual request and the first apply.
  for (const notice of notices) if (notice.kind === "merged") known.add(`pr-${notice.pr}`);
  const unknown = [...skip].filter((id) => id !== "all" && !known.has(id));
  if (unknown.length) {
    throw new Error(`Unknown --skip patch IDs: ${unknown.join(", ")}. Use IDs from patches.json or "all".`);
  }
}

export function formatApplyFailureSummary(failed: ReadonlyArray<Skipped>): string {
  const noun = failed.length === 1 ? "patch" : "patches";
  return [
    `### Patch apply failed closed (${failed.length} active ${noun})`,
    "",
    "No build or release will proceed while an active patch fails to apply. Rebase the failing patch(es) or pass an explicit manual `--skip` override on `workflow_dispatch`.",
    "",
    ...failed.map((item) => `- \`${item.id}\`: ${item.reason}`),
  ].join("\n");
}

// A skipped or retired patch may have a header we cannot classify. Its parts are optional.
function optionalParts(file: string) {
  if (!existsSync(file)) return undefined;
  const patch = readFileSync(file, "utf8");
  try {
    return partsOf(patchPaths(patch));
  } catch {
    return undefined;
  }
}

function applyList(list: PatchList, src: string, skip: ReadonlySet<string>): ApplyResult {
  const applied: Applied[] = [];
  const skipped: Skipped[] = [];
  const failed: Skipped[] = [];
  for (const entry of applyOrder(list)) {
    const id = entryId(entry);
    const patchFile = join(process.cwd(), entry.file);
    const meta = { title: entry.title.trim(), summary: entry.summary.trim() };
    if (skip.has(id) || skip.has("all")) {
      const parts = optionalParts(patchFile);
      skipped.push({ id, reason: "left out by the run input", ...(parts !== undefined ? { parts } : {}), ...meta });
      continue;
    }
    if (!existsSync(patchFile)) {
      failed.push({ id, reason: `patch file is missing: ${entry.file}`, ...meta });
      continue;
    }
    const content = readFileSync(patchFile);
    let paths: ReadonlyArray<string>;
    try {
      paths = patchPaths(content.toString("utf8"));
    } catch (error) {
      failed.push({ id, reason: error instanceof Error ? error.message : String(error), ...meta });
      continue;
    }
    const parts = partsOf(paths);
    const refusal = refusalOf(paths);
    if (refusal !== undefined) {
      failed.push({ id, reason: refusal, parts, ...meta });
      continue;
    }
    // Latin-1 maps each byte to one character, preserving exact hunk text.
    const reason = applyPatch(src, patchFile, content.toString("latin1"));
    if (!reason) {
      const sha256 = createHash("sha256").update(content).digest("hex").slice(0, 12);
      applied.push({ id, parts, sha256, ...meta });
    } else {
      failed.push({ id, reason, parts, ...meta });
    }
  }
  return {
    applied,
    skipped,
    failed,
    server: failed.length === 0 && applied.some((item) => item.parts.includes("server")),
    mobile: failed.length === 0 && applied.some((item) => item.parts.includes("mobile")),
  };
}

/** Adds PATCHES.json to the top folder of a built .tar.gz. Upstream copies are never touched. */
function addMarker(archive: string, reportFile: string) {
  const work = mkdtempSync(join(tmpdir(), "t3-marker-"));
  run("tar", ["-xzf", archive, "-C", work]);
  const top = readdirSync(work);
  if (top.length !== 1) throw new Error(`archive has ${top.length} top entries, expected 1`);
  writeFileSync(join(work, top[0]!, "PATCHES.json"), readFileSync(reportFile));
  unlinkSync(archive);
  run("tar", ["-czf", archive, "-C", work, top[0]!]);
}

function argValue(args: ReadonlyArray<string>, name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

function required(args: ReadonlyArray<string>, name: string): string {
  const value = argValue(args, name);
  if (value === undefined || value === "") throw new Error(`${name} is required`);
  return value;
}

function main(argv: ReadonlyArray<string>) {
  const [command, ...args] = argv;
  switch (command) {
    case "validate": {
      const errors = validateList(loadList());
      for (const entry of applyOrder(loadList())) {
        if (!existsSync(entry.file)) (errors as string[]).push(`${entryId(entry)}: ${entry.file} is missing`);
      }
      console.log(JSON.stringify({ ok: errors.length === 0, errors }));
      if (errors.length > 0) process.exitCode = 1;
      return;
    }
    case "plan": {
      const list = loadList();
      const errors = validateList(list);
      if (errors.length > 0) throw new Error(errors.join("; "));
      checkSkip(list, parseSkipInput(argValue(args, "--skip")));
      const tag = argValue(args, "--tag");
      const fix = args.includes("--fix");
      const plan = selectTarget({
        upstream: upstreamReleases(),
        ...(tag?.trim() ? {} : { stable: readRelease("latest") }),
        lookup: (name) => readRelease(`tags/${name}`),
        store: listReleases(storeRepo()),
        tag,
        replace: args.includes("--replace"),
        fix,
      });
      writeJson(required(args, "--out"), plan);
      console.log(JSON.stringify(plan));
      return;
    }
    case "sync": {
      const tag = required(args, "--tag");
      const list = loadList();
      const states = new Map(list.upstream.map((entry) => [entry.pr, prState(entry.pr)] as const));
      const { keep, notices } = syncEntries({
        entries: list.upstream,
        states,
        inTag: (commit) => tagHolds(tag, commit),
        tag,
        partsOfEntry: (entry) => optionalParts(entry.file),
      });
      for (const entry of list.upstream) {
        if (!keep.includes(entry) && existsSync(entry.file)) unlinkSync(entry.file);
      }
      writeJson(LIST_FILE, { ...list, upstream: keep });
      writeJson(required(args, "--notices"), notices);
      console.log(JSON.stringify({ notices }));
      return;
    }
    case "apply": {
      const skip = parseSkipInput(argValue(args, "--skip"));
      const list = loadList();
      const notices = argValue(args, "--notices");
      checkSkip(list, skip, notices ? readJson<Notice[]>(notices) : []);
      const result = applyList(list, required(args, "--src"), skip);
      writeJson(required(args, "--out"), result);
      console.log(JSON.stringify(result));
      const failed = result.failed ?? [];
      if (failed.length > 0) {
        for (const item of failed) {
          console.error(`::error::Patch ${item.id} failed to apply: ${item.reason}`);
        }
        const summary = formatApplyFailureSummary(failed);
        console.error(summary);
        const stepSummary = process.env.GITHUB_STEP_SUMMARY;
        if (stepSummary) {
          appendFileSync(stepSummary, `${summary}\n`);
        }
        process.exitCode = 1;
      }
      return;
    }
    case "marker": {
      addMarker(required(args, "--archive"), required(args, "--report"));
      console.log(JSON.stringify({ ok: true }));
      return;
    }
    case "desktop-state": {
      console.log(desktopState(required(args, "--server") as JobResult, required(args, "--desktop") as JobResult));
      return;
    }
    case "desktop-source": {
      const from = lastDesktopRelease(listReleaseAssets(storeRepo()), required(args, "--tag")) ?? null;
      console.log(JSON.stringify({ from }));
      return;
    }
    case "desktop-check": {
      const dir = required(args, "--dir");
      const errors = [
        ...checkDesktopManifest(
          parseUpdateManifest(readFileSync(join(dir, DESKTOP_MANIFEST), "utf8")),
          required(args, "--version"),
          fileDigest(join(dir, DESKTOP_APPIMAGE)),
        ),
        ...checkAppUpdateYml(readFileSync(required(args, "--app-update"), "utf8"), storeRepo()),
      ];
      console.log(JSON.stringify({ ok: errors.length === 0, errors }));
      if (errors.length > 0) process.exitCode = 1;
      return;
    }
    case "previous-report": {
      const repo = storeRepo();
      const tag = required(args, "--tag");
      const out = required(args, "--out");
      const releases = listReleaseAssets(repo);
      const downloadReport = (releaseTag: string): Report => {
        const tmp = `${out}.tmp`;
        try {
          run("gh", ["release", "download", releaseTag, "--repo", repo, "--pattern", "PATCHES.json", "--output", tmp, "--clobber"]);
          const parsed = readJson<Report>(tmp);
          unlinkSync(tmp);
          return parsed;
        } catch (error) {
          if (existsSync(tmp)) unlinkSync(tmp);
          throw error;
        }
      };
      const hasSameTag = releases.some(
        (release) => release.tagName === tag && release.assets.includes("PATCHES.json"),
      );
      const sameTagReport = hasSameTag ? downloadReport(tag) : null;
      const candidates = previousReportTags(releases, tag);
      const visited: Report[] = [];
      let chosen: string | null = null;
      let context = selectPreviousBaseline(visited, sameTagReport);
      for (const prevTag of candidates) {
        visited.push(downloadReport(prevTag));
        context = selectPreviousBaseline(visited, sameTagReport);
        if (context.baseline !== null) {
          chosen = prevTag;
          break;
        }
      }
      if (context.baseline !== null || context.carriedMergedNotices.length > 0) {
        const tmp = `${out}.tmp`;
        try {
          writeJson(tmp, context);
          renameSync(tmp, out);
        } catch (error) {
          if (existsSync(tmp)) unlinkSync(tmp);
          throw error;
        }
      }
      console.log(JSON.stringify({ from: chosen }));
      return;
    }
    case "report": {
      const plan = readJson<Plan>(required(args, "--plan"));
      const prevReportFile = argValue(args, "--prev-report");
      let previousReport: Report | PreviousContext | null = null;
      if (prevReportFile && existsSync(prevReportFile) && statSync(prevReportFile).size > 0) {
        previousReport = readJson<Report | PreviousContext>(prevReportFile);
      }
      const notices = preserveSameTagMergedNotices(
        readJson<ReadonlyArray<Notice>>(required(args, "--notices")),
        previousReport,
        plan.tag,
      );
      const apply = readJson<ApplyResult>(required(args, "--apply"));
      if ((apply.failed?.length ?? 0) > 0) {
        throw new Error(
          `refusing to build release report with failed patches: ${apply.failed!.map((item) => item.id).join(", ")}`,
        );
      }
      const serverArm64 = argValue(args, "--server-arm64") as BuildState | undefined;
      const report = buildReport({
        plan,
        apply,
        notices,
        server: required(args, "--server") as BuildState,
        serverArm64: serverArm64 || undefined,
        android: required(args, "--android") as BuildState,
        desktop: required(args, "--desktop") as BuildState,
        desktopFrom: argValue(args, "--desktop-from") || undefined,
      });
      const upstreamNotesFile = argValue(args, "--upstream-notes");
      const upstreamNotes =
        upstreamNotesFile && existsSync(upstreamNotesFile) ? readFileSync(upstreamNotesFile, "utf8") : undefined;
      const out = required(args, "--out");
      writeJson(join(out, "PATCHES.json"), report);
      writeFileSync(join(out, "notes.md"), `${releaseNotes(report, { upstreamNotes, previousReport })}\n`);
      console.log(JSON.stringify(report));
      return;
    }
    case "version-code": {
      console.log(androidVersionCode(required(args, "--version")));
      return;
    }
    case "prune": {
      const repo = storeRepo();
      const keepDays = Number(argValue(args, "--keep-days") ?? loadList().keepDays);
      const tags = releasesToPrune(listReleases(repo), new Date(), keepDays, upstreamReleases());
      for (const tag of tags) run("gh", ["release", "delete", tag, "--repo", repo, "--yes", "--cleanup-tag"]);
      console.log(JSON.stringify({ deleted: tags }));
      return;
    }
    default:
      throw new Error(`unknown command ${command ?? "(none)"}`);
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
