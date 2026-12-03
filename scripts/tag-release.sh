#!/usr/bin/env bash
# Tag the checked-out main commit with the next free X.Y.Z, in this clone
# only. The release workflow builds and checks the plugin, then pushes main
# and the tag.
#
# Usage: scripts/tag-release.sh   (from a full clone whose origin is the repository)
#
# The script prints the version on stdout and nothing else. It prints nothing
# when it skips. Progress and git output go to stderr.
#
# - Skip (exit 0) when HEAD's subject starts with `chore(release):`, or when
#   HEAD already has an `X.Y.Z` tag.
# - Start from the version in package.json and bump the patch until the tag
#   `<version>` is not taken, local or on origin. Obsidian needs the tag to be
#   the bare manifest version, with no `v` prefix.
# - When the version changes, `npm version` sets it in package.json and
#   package-lock.json, and the `version` script (version-bump.mjs) sets it in
#   manifest.json and versions.json. They go in one `chore(release): v<version>`
#   commit by github-actions[bot].
# - Make the annotated tag `<version>` by github-actions[bot].
set -euo pipefail

if (($#)); then
	echo 'usage: scripts/tag-release.sh' >&2
	exit 2
fi

# Keep stdout for the chosen version.
exec 3>&1 1>&2

cd "$(git rev-parse --show-toplevel)"
git fetch --tags origin

msg=$(git log -1 --pretty=%s)
if [[ "$msg" == "chore(release):"* ]]; then
	echo "skip: HEAD is already a chore(release): commit"
	exit 0
fi

head_tags=$(git tag --points-at HEAD --list '[0-9]*.[0-9]*.[0-9]*')
if [[ -n "$head_tags" ]]; then
	echo "skip: HEAD is already tagged ${head_tags//$'\n'/ }"
	exit 0
fi

current=$(node -p 'require(process.argv[1]).version' "$PWD/package.json")
if [[ ! "$current" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
	echo "package.json version is not X.Y.Z: $current" >&2
	exit 1
fi

version="$current"
while git rev-parse -q --verify "refs/tags/${version}" >/dev/null; do
	echo "tag ${version} is taken"
	IFS=. read -r major minor patch <<<"$version"
	version="${major}.${minor}.$((patch + 1))"
done

# The bot identity goes on each command, so the clone's config stays as it was.
bot=(-c "user.name=github-actions[bot]" -c "user.email=41898282+github-actions[bot]@users.noreply.github.com")

if [[ "$version" != "$current" ]]; then
	npm version "$version" --no-git-tag-version >/dev/null
	# Only the version files go in the commit; anything else staged stays staged.
	git "${bot[@]}" commit -m "chore(release): v${version}" -- \
		package.json package-lock.json manifest.json versions.json
fi

git "${bot[@]}" tag -a "$version" -m "Sync Gate ${version}"
echo "$version" >&3
