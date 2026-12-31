# `Mgdev-25/t3code-patches` Agent Rules

Follow the global repository contract in `~/.agents/reference/repo-architecture.md` and [REPAIR.md](./REPAIR.md).

- **Role:** Standalone public Level-1 patch store for T3 Code stables, built from the nightly of the same commit (AppImage/APK releases, `patches.json`, `patches/{own,upstream}/`). Never copy private credentials or private-repo configs here.
- **Branch protection exception:** `main` intentionally uses `required_pull_request_reviews: null` (with force-push and deletion blocked) so `.github/workflows/nightly.yml` (`github-actions[bot]`) can auto-drop upstream-merged PRs and push directly to `main`. Do not re-enable PR-required protection without an explicit Actions bypass.
- **Changes:** Develop human/agent edits in isolated worktrees on PR branches (`t3/*`, `fix/*`, `chore/*`). Keep every patch entry documented in `patches.json` with a clear `dropWhen` condition and focused verification.
