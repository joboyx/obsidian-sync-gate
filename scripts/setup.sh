#!/usr/bin/env bash
# Prepares a fresh clone or worktree. Safe to run again.
#   scripts/setup.sh          install what is missing, then check
#   scripts/setup.sh --check  check only, change nothing
# Exit code: 0 when the checkout is ready, 1 when it is not.
set -euo pipefail
cd "$(dirname "$0")/.."

ready=0
report() { # <ok: 0 or 1> <name> <fix>
	if [[ "$1" == 0 ]]; then echo "ok    $2"; else echo "FAIL  $2. Fix: $3"; ready=1; fi
}
node_ok() { [[ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null)" == "$(cat .nvmrc)" ]]; }
deps_ok() { npm ls >/dev/null 2>&1; }

if [[ "${1:-}" != "--check" ]] && node_ok && ! deps_ok; then
	npm ci
fi

code=0; node_ok || code=1
report "$code" "Node.js $(cat .nvmrc)" "nvm install && nvm use"
code=0; deps_ok || code=1
report "$code" "npm packages match package-lock.json" "scripts/setup.sh"
code=0; [[ -d .claude/skills/syncgate-verify ]] || code=1
report "$code" ".claude/skills points to .agents/skills" "git checkout -- .claude/skills (on Windows, turn on core.symlinks first)"
exit "$ready"
