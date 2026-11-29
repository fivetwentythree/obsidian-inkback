#!/usr/bin/env bash
# Release VERSION: bump manifest, versions.json and package.json, run every check, build,
# commit, tag VERSION (no "v": Obsidian and BRAT match the tag to manifest.json) and publish a
# GitHub release with main.js, manifest.json and styles.css attached.
#
#   scripts/release.sh 0.1.1
#   NOTES="What changed." scripts/release.sh 0.1.1
set -euo pipefail
cd "$(dirname "$0")/.."
v=${1:?usage: scripts/release.sh VERSION}
[[ "$v" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "version must be x.y.z" >&2; exit 2; }
[ -z "$(git status --porcelain)" ] || { echo "working tree not clean" >&2; exit 1; }
if [ "$(node -p 'require("./manifest.json").version')" != "$v" ]; then
	npm version "$v" --no-git-tag-version >/dev/null
	npm_package_version="$v" node version-bump.mjs
fi
npm run build
npm run check
git add manifest.json versions.json package.json package-lock.json
git diff --cached --quiet || git commit -q -m "Release $v"
git tag -a "$v" -m "$v"
git push -q origin HEAD "$v"
gh release create "$v" main.js manifest.json styles.css --title "$v" --notes "${NOTES:-Release $v.}"
for f in main.js manifest.json styles.css; do
	url="$(gh repo view --json url -q .url)/releases/download/$v/$f"
	code=$(curl -s -o /dev/null -w '%{http_code}' -L "$url")
	echo "$code $url"
	[ "$code" = 200 ] || exit 1
done
