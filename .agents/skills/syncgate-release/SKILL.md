---
name: syncgate-release
description: Explains and watches the release of Sync Gate. Every merge to main whose checks pass is released by CI; a pull request that raises the version releases that version. Picks the version bump for a pull request, checks minAppVersion, watches the CI run of a merge, and checks the GitHub Release and its three plugin files. Use when asked how a release works, how to ship a minor or major version, or why a release did not appear.
---

# syncgate-release

A merge to `main` is a release. Nobody tags or publishes by hand: do not push a tag, do not create, edit or publish a GitHub Release, and do not change the workflows to force a release.

Obsidian downloads a plugin by its release tag, and the tag must equal `version` in `manifest.json`. So the tag is the bare version (`0.2.0`, no `v` prefix).

## How the automation works

| Step | Where                                  | What happens                                                                                                                                                                                                                                       |
| ---- | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | Push to `main` (a merged pull request) | `ci.yml` runs the `check` job.                                                                                                                                                                                                                     |
| 2    | `ci.yml` job `release-gate`            | Runs only after every check passed, and only while the tested commit is still the tip of `main`. When a newer merge landed, it skips; the newer run releases.                                                                                      |
| 3    | `ci.yml` job `release` → `release.yml` | `scripts/tag-release.sh`: skip a `chore(release):` commit or a tagged `HEAD`; else start at the `package.json` version and bump the patch past every taken tag. When the version moves, `npm version` updates the four version files in one `chore(release): vX.Y.Z` commit. Then the annotated tag `X.Y.Z`. |
| 4    | `release.yml`                          | Builds, checks `main.js`, `styles.css`, `manifest.json` and `versions.json`, pushes `main` and the tag in one atomic push with the deploy key, then publishes the GitHub Release with `main.js`, `manifest.json`, `styles.css` and generated notes. |

`release.yml` has no trigger of its own (`workflow_call` only). `tests/release-workflows.test.ts` and `tests/tag-release.test.ts` guard the chain. The deploy key in the `release` environment secret `RELEASE_DEPLOY_KEY` is the only bypass actor of the `main` ruleset.

## Pick the version for a pull request

| Change since the last tag                       | Bump  | What to do                                     |
| ----------------------------------------------- | ----- | ---------------------------------------------- |
| Fixes only                                      | patch | Nothing. The merge releases the next patch.    |
| New behavior, old behavior kept                 | minor | Raise the version in the pull request (below). |
| Removed or changed command, setting or behavior | major | Raise the version in the pull request (below). |

For each Obsidian API that the change adds, check the `@since` tag in `node_modules/obsidian/obsidian.d.ts`. If an API is newer than `minAppVersion` in `manifest.json`, raise `minAppVersion` and the README requirements in the same pull request.

```sh
git fetch origin --tags
git describe --tags --abbrev=0 origin/main
npm version X.Y.0 --no-git-tag-version   # package.json, package-lock.json, manifest.json, versions.json
npm run check
git add package.json package-lock.json manifest.json versions.json
git commit -m "chore(release): vX.Y.0"
```

When the pull request merges, the release job finds no `X.Y.0` tag and releases `X.Y.0`. Merge only on the owner's yes, with a merge commit.

## Watch a release

```sh
gh run list --workflow ci.yml --branch main --limit 3
gh run watch <run id> --exit-status
gh release view --json tagName,isDraft,assets,url --jq '{tag: .tagName, draft: .isDraft, url: .url, assets: [.assets[].name]}'
```

Pass: the tag is the expected `X.Y.Z`, `draft` is `false`, and the assets are `main.js`, `manifest.json` and `styles.css`. The `chore(release)` commit starts one more CI run; its release job skips.

## When no release appears

| Symptom                                       | Cause and fix                                                                                                                                                                |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `release-gate` and `release` skipped          | A check failed, or a newer merge landed first (its run releases). Fix the check in a new pull request.                                                                       |
| `release` failed before `Push main and the tag` | No commit, tag or release reached GitHub. Fix the cause in a new pull request; its merge releases.                                                                         |
| Push refused with `GH013` or a permission error | The deploy key or its bypass is missing. Report it to the owner; do not push by hand.                                                                                      |
| The tag exists but the Release step failed    | The CI run of the `chore(release)` commit finds the tag with no Release and publishes it. If that run is done and still no Release, re-run that run (never the merge run: it picks the next version and its push is refused). If a newer merge cancelled that queued run, report to the owner. |

Never delete or move a published tag, and never force-push, without the owner's explicit yes.

## Learned gotchas

When a step in this skill fails or misleads and you verify the fix in the same session, add one dated line here: the symptom, then the fix. When gotchas collect around one cause, fix the cause in the tool and delete them.
