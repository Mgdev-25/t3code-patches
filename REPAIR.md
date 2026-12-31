# Repair a store fault

A timer on Morgan's PC starts a chat with this file when the newest release
needs a repair, when the newest upstream stable has no store release one hour
after it came out, or when that stable has no nightly of the same commit. The
wake message names the release and the reason. "Which build" in `README.md` says
how the store chooses a base and what a fix build is.

A repair of a published release uses a fix build, not `replace`. `replace` keeps
the version, so no updater installs it again:

```bash
gh workflow run nightly.yml --repo Mgdev-25/t3code-patches -f fix=true
```

Read the release's `PATCHES.json` and the last run of the `Nightly` workflow
first. Then act on each fault:

- An active patch fails to apply (or is refused). The `Nightly` workflow fails
  closed in `plan` (`Try each patch`) and publishes no release for that base,
  so a degraded build never ships. Read the failing patch ID(s) and exact
  reasons from the `Nightly` run logs or step summary. Rebase each failing patch
  on the upstream tag of the base in a scratch copy of upstream. Keep its meaning, add no
  feature. The reason `ambiguous hunk` means that git moved a part of the patch
  and its old text is at more than one place in the file. Find the function that
  the part belongs in, put it there, and write the patch again with the right
  line numbers. Give that part more context lines until its old text is at one
  place only, or the next base that moves it is refused again. Write patches with
  `git diff --default-prefix`, because `apply` needs the `a/` and `b/` paths. For an
  upstream PR, check first if its author pushed a new head that
  applies, and move the pin to it. Run the tests of the touched package. Open a
  PR on this repo with the new patch file. After the merge, run the workflow with
  the tag when the store has no release of that base, or else with `fix`.
- A build failed. Read the failed step. Repair the workflow when upstream
  changed a build step. Never publish a release by hand. After a failed
  desktop build, the release keeps the desktop files of the release that
  `desktopFrom` in `PATCHES.json` names, so the desktop app stays on that
  build until a repaired run. A failed fix build publishes nothing: repair the
  cause and start `fix` again.
- A PR was closed unmerged. Ask Morgan: keep it as an own patch, or drop it.
- No release for the newest stable (`missing-release`). The gate started the workflow 60 minutes
  ago, or the reason gives its start error. Read the run of that start and the
  last runs. Check that the workflow is on (GitHub turns off a workflow after
  60 days with no repo activity). Turn it on and run it.
- The newest stable has no nightly of the same commit (`no-twin`). The store
  builds nothing for it, and the installed version stays. Check that the stable's
  commit is in no published nightly. Then ask Morgan: wait for the next stable, or
  build the first nightly that holds the stable's commit with the `tag` input.

Write nothing to pingdotgg/t3code. Own patches stay at most 30, bug fixes only,
each with its Shell issue, its check and a `dropWhen` line. The feature
exceptions that Morgan allowed are listed in `README.md`. Rebase them like a
bug fix, and add no other feature.

## Child notices and queued messages

When repairing 1456 or 115, run both story files in `apps/server` with
`vp test run stories/DelegatedTasks.story.ts stories/RestartAndRecovery.story.ts`.
Check failures by scenario, even when the count matches a prior run. The idle
parent stays asleep through second 599 and receives one wake at second 600
while a sibling runs. The background approval stays pending ahead of both
queued messages in one turn, then closes on restart.

## Interrupted nightly replacement

The publish step uploads and checks a private draft first. It stops on a tag
whose commit differs from the planned store commit. Never force-move that tag.
After verification it gives the old release a public `recovery-…` tag and
promotes the draft. The original Git tag stays in place. The normal nightly
picker and pruning job ignore recovery releases.

If promotion fails, the workflow tries to restore the prior release. A killed
runner may leave it under the recovery tag. Check the original release first.
If it is already published, leave it alone, even if the run reported failure.
Otherwise the complete previous files and notes are available at
`/releases/tag/<recovery-tag>` on this repo. The publish log records the
recovery tag, release ID and previous latest setting before the switch.

For an interrupted switch, pause competing runs and get Morgan's approval
before changing a release. Verify that the recovery release ID matches the log,
that the original Git tag still points to the planned store commit and that
the original release is still absent. To restore, edit the recovery release
back to the original tag, clear the prerelease flag and restore the logged
latest setting. Keep its title, notes and assets unchanged. Check the restored
downloads against `SHA256SUMS`. Never publish a leftover `stage-…` draft by hand.
