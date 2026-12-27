# Contributing

Thank you for your help. Please read the [Code of Conduct](CODE_OF_CONDUCT.md) first.

## Set up

You need Node.js 22 (the version in `.nvmrc`; with nvm, run `nvm use`) and npm.

```bash
git clone https://github.com/joboyx/obsidian-sync-gate.git
cd obsidian-sync-gate
npm ci
```

## Scripts

| Command           | What it does                                                    |
| ----------------- | --------------------------------------------------------------- |
| `npm run dev`     | Builds `main.js` and rebuilds it when a source file changes.    |
| `npm run build`   | Type-checks the code and builds a minified `main.js`.           |
| `npm run lint`    | Runs ESLint with the Obsidian plugin rules.                     |
| `npm test`        | Runs the unit tests with Vitest.                                |
| `npm run verify:app` | Builds the plugin and checks the lock rules in a real, separate Obsidian app. |
| `npm version <x>` | Sets the version in `package.json`, `manifest.json` and `versions.json`. |

## Code layout

| File                 | Purpose                                                                 |
| -------------------- | ----------------------------------------------------------------------- |
| `src/main.ts`           | Plugin entry. Sends app, network and Sync events to the gate, and registers the commands. |
| `src/gate.ts`           | Lock rules as a state machine. No app API, no timers.                   |
| `src/gate-view.ts`      | Maps the gate state to the icons and text that the UI shows.            |
| `src/editor-lock.ts`    | Applies the gate state to open notes: Reading view, lock card, banner, state indicator. |
| `src/mode-memory.ts`    | Remembers the mode of each note before a lock, for the restore after it. |
| `src/resume-detector.ts` | Decides which window focus events count as a resume on mobile.        |
| `src/sync-status.ts`    | Reads the internal Sync state. Checks every member and never throws.    |
| `src/note-version.ts`   | Asks the Sync server if the open note is the latest version, and decides when to ask again. |
| `src/log-entry.ts`      | Classifies Sync log messages by direction and file path.                |
| `src/diagnostics.ts`    | Ring buffer of gate inputs and decisions for the diagnostic log.        |
| `src/settings-model.ts` | Settings data, defaults, validation and conversion to gate options.     |
| `src/settings.ts`       | The settings tab.                                                       |

Only `main.ts`, `editor-lock.ts` and `settings.ts` import `obsidian`. Keep all other modules free of it, so the tests can run in Node.

## Test

```bash
npm test
```

Add a test for each change to the lock rules. The gate tests are tables: one row per case, with literal expected states.

## Load the plugin in a dev vault

Use a test vault, not your real vault.

1. Run `npm run dev`.
2. Create the folder `<test vault>/.obsidian/plugins/sync-gate/`.
3. Link or copy `main.js`, `manifest.json` and `styles.css` into that folder.
4. Turn on **Sync Gate** in **Settings → Community plugins**.
5. After each rebuild, reload the app, or use the [Hot Reload](https://github.com/pjeby/hot-reload) plugin.

To see lock decisions, turn on **Debug logging** in the plugin settings and open the developer console.

## Pull requests

Every change goes to `main` through a pull request. Do not push to `main`.

- Make a branch from an up-to-date `main` with the name `<type>/<short-description>`, where the type is `feat`, `fix`, `docs`, `chore` or `ci`. For example: `fix/stale-status-lock`.
- Open the pull request into `main`. It merges with a merge commit after the `check` CI job passes. Squash merges are off, and the branch is deleted after the merge.
- Use [Conventional Commits](https://www.conventionalcommits.org/) with a scope, for example `fix(gate): keep the note lock on a stale status`.
- Run `npm run lint`, `npm test` and `npm run build` before you push.
- Describe what changed and how you tested it.

## Release process

A merge to `main` is a release. Nobody tags or publishes by hand.

1. CI runs the `check` job on the merge commit.
2. When `check` passes and the commit is still the tip of `main`, the `release` job of `ci.yml` calls `.github/workflows/release.yml`.
3. `scripts/tag-release.sh` picks the version: the version in `package.json` when its tag does not exist yet, else the next free patch. When the version moves, it runs `npm version` (which also updates `manifest.json` and `versions.json`) and commits `chore(release): vX.Y.Z`.
4. The workflow builds the plugin, checks the release files, pushes `main` and the annotated tag `X.Y.Z` in one atomic push, and publishes the GitHub Release with `main.js`, `manifest.json`, `styles.css` and generated notes. The tag has no `v` prefix: Obsidian requires the tag to equal the version in `manifest.json`.

For a minor or major version, run `npm version X.Y.0 --no-git-tag-version` in the pull request. The merge releases that version.

The release commit is pushed with a deploy key that is the only bypass actor of the `main` ruleset. Its private key is the secret `RELEASE_DEPLOY_KEY` of the environment `release`, which only `main` can read.
