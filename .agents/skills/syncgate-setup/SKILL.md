---
name: syncgate-setup
description: 'Prepares a fresh clone or worktree of Sync Gate and checks that it is ready. Use when starting work in a new checkout.'
source: https://github.com/joboyx/obsidian-sync-gate
---

# Set up Sync Gate

Run `scripts/setup.sh`. It is safe to run again.

Done when `scripts/setup.sh --check` prints `ok` on every line. Each failed check names its fix.

## Learned gotchas

When a step in this skill fails or misleads and you verify the fix in the same session, add one dated line here: the symptom, then the fix. When gotchas collect around one cause, fix the cause in the tool and delete them.
