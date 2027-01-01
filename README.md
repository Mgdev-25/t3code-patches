# T3 Code patches

Morgan's T3 server, his T3 desktop app on Linux and his second T3 Android app
run each upstream T3 Code stable plus a short list of chosen fixes. Shell issue
[1411](https://github.com/Mgdev-25/shell/issues/1411) holds the plan and the
decisions. Shell issue [2605](https://github.com/Mgdev-25/shell/issues/2605)
holds the change from nightlies to stables.

## How it works

- `patches.json` is the list. Upstream PRs come first, each pinned to a head
  SHA with its saved diff in `patches/upstream/`. Own patches follow, each with
  its Shell bug, its check and a `dropWhen` line, in `patches/own/`. At most 30
  own patches, bug fixes only. Morgan allowed these exceptions:
  - `1448-form-free-text-mic`, the mic button in the free-text answer of a
    question form (and raw-audio form attachments on web and mobile), in Shell
    issue 1448 and extended on 2026-12-18.
  - `1456-notice-hold`, the child end notice hold, on 2026-11-16 in
    [Shell issue 1456](https://github.com/Mgdev-25/shell/issues/1456), extended
    on 2026-12-22 to wait for every child of the same parent turn for up to 10
    minutes, with an immediate notice when a child fails or needs the user, when
    the user writes, or for a single child, in
    [t3code-patches#122](https://github.com/Mgdev-25/t3code-patches/issues/122).
  - `1474-cleanup-fallback-model`, the fallback model of the voice cleanup,
    on 2026-11-17 in [Shell issue 1210](https://github.com/Mgdev-25/shell/issues/1210#issuecomment-6951291746).
  - `1652-github-commit-status`, the 30-second check for GitHub commit
    statuses that change without a check suite event, on 2026-11-24 in
    [Shell issue 1652](https://github.com/Mgdev-25/shell/issues/1652#issuecomment-7130382638).
  - `34-voice-retry`, keeping failed and backgrounded remote phone voice
    recordings with Send again and Discard, on 2026-11-24 in
    [Tasker issue 1273](https://github.com/Mgdev-25/Tasker/issues/1273#issuecomment-7132263804)
    and [t3code-patches issue 34](https://github.com/Mgdev-25/t3code-patches/issues/34).
  - `53-speech-cascade-hook`, optional loopback speech cascade hook in
    `SpeechService` forwarding recorded PCM audio and custom vocabulary to the
    local cascade daemon for `omarchy-cloud` Qwen3-ASR and Vertex AI
    `gemini-3.5-transcribe` with local Parakeet Ultra fallback, on 2026-11-26 in
    [t3code-patches issue 53](https://github.com/Mgdev-25/t3code-patches/issues/53)
    and [Shell issue 1743](https://github.com/Mgdev-25/shell/issues/1743).
    It also holds the bug fix of
    [t3code-patches issue 173](https://github.com/Mgdev-25/t3code-patches/issues/173),
    the second pass without the silence filter, because both change `SpeechService`
    and the list is at its cap of 30.
  - `80-composer-draft-sync`, syncing unsent composer draft text across
    desktop, web, and mobile clients with server revision conflict handling and
    atomic JSON persistence (without a database migration), on 2026-12-06 in
    [t3code-patches issue 80](https://github.com/Mgdev-25/t3code-patches/issues/80#issuecomment-7453324099).
  - `88-boot-fence`, holding automatic wakes for threads handed off to another
    server, approved on 2026-12-06 in
    [t3code-patches issue 88](https://github.com/Mgdev-25/t3code-patches/issues/88).
    It also holds the quiet move, an opt-in `quiet` option of the thread handoff
    that starts no turn at the destination, requested by Morgan on 2027-01-01 in
    [t3code-patches issue 181](https://github.com/Mgdev-25/t3code-patches/issues/181),
    because both serve threads that move to another server and the list is at its
    cap of 30.
  - `104-google-gemini-tts`, direct Google Gemini TTS (`gemini-3.8-flash-tts`,
    `gemini-3.8-flash-lite-tts`) as a hosted Read Aloud provider across server,
    web/desktop, and mobile (without a database migration), authorized by Morgan
    on 2026-12-18.
  - `114-form-unsent-composer-draft`, showing an unobtrusive unsent-draft strip
    inside open question forms on web/desktop, mobile, and mobile-nitro so
    unsent composer prose can be previewed, inserted/appended into the active
    answer box (clearing only transferred text while keeping attachments), or
    copied on radio-only forms, authorized by Morgan on 2026-12-20 in
    [t3code-patches issue 114](https://github.com/Mgdev-25/t3code-patches/issues/114).
  - `115-queued-message-fusion`, fusing consecutive compatible queued waiting
    messages (agent MCP messages or human messages, separated by actor class)
    into a single provider turn without a database migration, authorized by
    Morgan on 2026-12-20 in
    [t3code-patches issue 115](https://github.com/Mgdev-25/t3code-patches/issues/115).
  - `118-secret-card-autofill`, re-enabling Bitwarden and OS credential autofill
    on `SecretRequestCard` inputs on web and Android (keeping settings API-key
    inputs opt-out and preserving clear-on-submit), authorized by Morgan (along
    with raising the own-patch cap to 30) on 2026-12-21 in
    [t3code-patches issue 118](https://github.com/Mgdev-25/t3code-patches/issues/118).
  - `122-pr-watch-automerge-quiet`, no checks-passed wake for a watched pull
    request while auto-merge is on, authorized by Morgan on 2026-12-22 in
    [t3code-patches#122](https://github.com/Mgdev-25/t3code-patches/issues/122).
  - `82-html-render-insert-ref`, letting the element picker of an `html_render`
    mockup put its reference into the open question form's text box, or into the
    message box when no form is open, on web and desktop only and never sending
    it, requested by Morgan on 2026-12-06 in
    [t3code-patches issue 82](https://github.com/Mgdev-25/t3code-patches/issues/82).
  - `177-work-mode-mic`, refusing the phone's own microphone for dictation while
    TouchGuard reports Work mode, with a toast, requested by Morgan on
    2026-12-31 in
    [t3code-patches issue 177](https://github.com/Mgdev-25/t3code-patches/issues/177).
- `.github/workflows/nightly.yml` runs with no model. Its cron asks for a run
  every 30 minutes, but GitHub drops most of these runs. So the Shell timer
  `patch-store-gate` on Morgan's PC also starts it for each new stable with no
  release. For each new upstream stable it publishes the release `v<version>`
  of its base, as "Which build" below says:
  - the Linux x64 and arm64 server archives and `SHA256SUMS`. When a server patch applies,
    each is a native build with `PATCHES.json` in the top folder of the archive. Else it
    is a verified byte-for-byte copy of upstream's archive.
  - `T3-Code-Nightly-x86_64.AppImage` and its update manifest
    `nightly-linux.yml`, the Linux x64 desktop app built from the same patched
    tree as the server archive. Its update feed is this repo, so an installed
    store AppImage updates from the store. A release that builds no AppImage,
    because no server patch applies or the build failed, keeps the 2 files of
    the newest store release that has them. So the desktop never sees a new
    version that is not a store build. A failed desktop build sets
    `needsRepair`. [Shell issue 1474](https://github.com/Mgdev-25/shell/issues/1474)
    holds the decisions.
  - `t3code-preview-<version>.apk` when a phone patch applies. Package
    `com.t3tools.t3code.preview`, signed with the store key, with upstream's
    over-the-air updates off.
  - `PATCHES.json`: what was applied, what was left out and why, and notices.
- Any active patch that fails to apply (or is refused) fails closed in the
  `plan` job so no degraded release is built or published. Only an explicit
  manual `workflow_dispatch` `skip` input leaves a patch out (still recorded in
  `PATCHES.json`). When a base is blocked, `patch-store-gate` detects the
  missing release after the grace period and wakes one repair chat following
  `REPAIR.md`.
- A PR that upstream merged into the base leaves the list by itself. A PR
  with a new head keeps its pin. A closed PR stays until Morgan decides.
- Releases older than 10 days are deleted. The newest one stays, and so does
  each release of the last 2 stable bases with their fixes.

### Which build

- **Base.** Upstream cuts a stable from the commit of a published nightly. The
  store builds that nightly and keeps its version form, for example
  `0.1.18-nightly.20261226.6805` for stable 0.1.18. A new base is built only when
  it is higher than each version in the store, because an installed app never
  goes back. The version core compares first, then the date, then the build.
- **No twin.** A stable with no nightly of the same commit gets no build. The
  run ends green with "not needed", and `patch-store-gate` wakes one chat. A
  failed or empty read of a release list is an error, never "no twin".
- **Fix build.** The person or chat that merges a patch change between 2 stables
  starts it. It builds the base of the highest store version again, with the
  patches of `main`:

  ```bash
  gh workflow run nightly.yml --repo Mgdev-25/t3code-patches -f fix=true
  ```

  - It has 2 identities. The upstream tag `…7100` serves the source, upstream's
    archives and the merged-PR check. The store version `…710001`, then
    `…710002`, serves the release tag, the packages, our archives and the update
    manifest. `PATCHES.json` holds both, as `upstreamTag` and `version`.
  - It is refused when its base is not the nightly of a stable and upstream has
    no nightly with a later date yet. Its high build number would hide a stable
    that upstream still cuts from a nightly of the same date.
    It is also refused when it would hide a stable that is out and has no store
    build yet. Build that stable first.
  - It is published only when each of its jobs succeeds, and it is then the
    latest release. A base takes at most 99 fixes.
- **Manual base build.** The `tag` input builds one nightly that you name:

  ```bash
  gh workflow run nightly.yml --repo Mgdev-25/t3code-patches -f tag=v<version>
  ```

- **Android.** The `versionCode` is the base build x 100 plus the fix number:
  710000 for base 7100, 710001 for its first fix.

### Antigravity steer and ACP recovery (Shell issue 1578)

[Upstream #55295](https://github.com/pingdotgg/t3code/pull/55295) defers a
steer when a native ACP request is already open, and `#52085` blocks explicit
MCP agent steers during a live question. Own patch `1578-antigravity-prompt-cleanup`
closes the remaining three gaps.
1. Queues non-MCP automatic wakes (delegated completions, notifications,
   scheduled wakes) behind pending live questions, approvals, and secret
   requests in `Orchestrator`/`CommandPolicy`, with unread plain-notification
   redelivery and startup recovery.
2. Orders steers behind in-flight auto-approved permission answers and keeps
   the running turn and open question alive when Antigravity refuses a racing
   steer with its blocked-prompt `AcpRequestError`, leaving the steer pending
   for requeue while preserving exact-once outcome checks and silent-prompt
   verification.
3. Marks wedged Antigravity ACP runtimes for restart (`requireRuntimeRestart`
   with generation retirement on `spawnAcpRuntime`) on fatal blocked-prompt or
   open-prompt `AcpRequestError` failures so the next turn recovers cleanly via
   `session/resume`.

The two phone dictation fixes share a single patch under Shell issue 1409.

The store retired [#49346](https://github.com/pingdotgg/t3code/pull/49346)
after [#53053](https://github.com/pingdotgg/t3code/pull/53053) and
[#55404](https://github.com/pingdotgg/t3code/pull/55404) added account
matching and token checks. Patch 79 still labels separate accounts that
share a display name.

### Startup fence for handed-off threads

Leave `T3CODE_BOOT_FENCE_FILE` unset for normal operation. To prevent a second
server from resuming the same work, set it to the path of a local JSON file.
Atomically publish the file **before starting the server**. Supply every claimed
thread ID, including each child, for example `["parent-id", "child-id"]`.
Use `["*"]` to hold all automatic recovery and timed tasks until the list is
known. An unreadable, missing or invalid configured file also holds them all.

The server still reconciles interrupted runs and records child results so the
parent can archive. It holds restart continuations, retries, automatic queue
starts, child completion and linked question wakes, stored launch notices, PR
watch wakes, timed tasks and their retries, and replay of saved webhooks. Normal
API safeguards still apply.
A workflow step that continues a fenced thread fails at once with a reason that
names the fence, and its run stays paused until a person resumes it. A later
automatic try could start the thread on 2 machines. There are 2 exceptions. A
step that takes failure as an answer (`agent.try`) returns the failure and its
run goes on. When a parallel step of the same run failed first, the run keeps the
automatic resume of that failure, and the resume sends the step if the fence has
cleared by then. A step that had sent its message before the fence keeps that
turn. A step that starts a new thread still runs. A step sent to a linked server
is not checked against the fence of either server.
Resolve any pending human input or queued user messages
before settlement. Keep the affected IDs fenced if a command fails.
Settle and archive the claimed threads through T3, verify the results, then
atomically replace the file with the remaining IDs or `[]`. The server reads it
again at recovery and dispatch. A held one-time task remains due and can fire on
the next poll if its target is still active when cleared. Removing the file
does not clear the fence. Clearing does not replay a skipped restart continuation.

## Use

- Server: the systemd drop-in sets
  `T3CODE_RELEASE_BASE_URL=https://github.com/Mgdev-25/t3code-patches/releases/download`.
  Update from the T3 app as usual. T3 checks the SHA-256, runs its preflight and
  goes back to the old version when the new one fails to start.
- Desktop: install a store AppImage one time in place of the upstream one.
  After that, the Update button of the desktop app installs each new store
  build. To go back to plain upstream, install an upstream AppImage again.
- Phone: Obtainium watches this repo's releases and offers each new APK.

## Limits

- An update click in the 10 to 60 minutes after a new upstream release can fail
  with HTTP 404. The server keeps its version. A later click works.
- A `t3 update` from a shell without the variable installs the plain upstream
  build.
- A patch that changes the database is refused, because the next plain build
  could not open the database.

## Tests

```bash
node --test scripts/*.test.ts
python3 scripts/test_publish.py
```

`scripts/fixtures/releases-2026-12-31.json` holds the real release lists of that
day. The tests of `patch-store-gate` in Shell hold the same file, so the gate and
`store.ts` choose the same base from the same data.
