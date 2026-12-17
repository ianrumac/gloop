#!/usr/bin/env bash
# Create a GitHub release for every package version in this checkout that
# does not have one yet.  Run by .github/workflows/release.yml on each push
# to main, so bumping a version (and its changelog) in a PR is all a
# release takes.
#
# One release per package and version, tagged <package>-v<version>
# (gloop-v0.5.0, gloop-loop-v0.6.0, gloop-effect-v0.2.2), pointing at the
# commit on main that introduced the version — not the commit being built,
# which may already carry later, unreleased changes.  The notes are that version's section
# of the package's CHANGELOG.md.  The gloop CLI's release is the one marked
# "Latest".
#
# Needs: gh (authenticated through GH_TOKEN), jq.  DRY_RUN=1 prints what
# would be created instead of creating it.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

if [ "$(git rev-parse --is-shallow-repository)" = "true" ]; then
  echo "::error::release.sh needs the full history to find the commit that introduced each version (checkout with fetch-depth: 0)"
  exit 1
fi

# The oldest commit on the first-parent line of HEAD since which
# <dir>/package.json has had <version>: walk the commits that touched the
# file, newest first, until the version is a different one.
introduced_at() {
  local file=${1#./}/package.json version=$2 found="" sha v
  file=${file#/}
  while read -r sha; do
    v=$(git show "$sha:$file" 2>/dev/null | jq -r .version 2>/dev/null || true)
    [ "$v" = "$version" ] || break
    found=$sha
  done < <(git log --first-parent --format=%H HEAD -- "$file")
  echo "${found:-$(git rev-parse HEAD)}"
}

release() {
  local dir=$1 tag_prefix=$2 title=$3 latest=$4
  local version tag notes target
  version=$(jq -r .version "$dir/package.json")
  tag="$tag_prefix-v$version"
  target=$(introduced_at "$dir" "$version")

  if [ -z "${DRY_RUN:-}" ] && gh release view "$tag" >/dev/null 2>&1; then
    echo "$tag: already released — skipping"
    return
  fi

  notes=$(mktemp)
  if ! "$here/changelog-section.sh" "$dir/CHANGELOG.md" "$version" > "$notes"; then
    echo "::warning::$dir/CHANGELOG.md has no section for $version — releasing $tag with a pointer to the changelog"
    echo "See [CHANGELOG.md]($dir/CHANGELOG.md)." > "$notes"
  fi

  if [ -n "${DRY_RUN:-}" ]; then
    echo "=== would create $tag — \"$title $version\" (latest=$latest) at ${target:0:7}"
    cat "$notes"
    echo
    return
  fi

  echo "$tag: creating release"
  gh release create "$tag" \
    --target "$target" \
    --title "$title $version" \
    --notes-file "$notes" \
    --latest="$latest"
}

# The CLI last, so its release is the newest and carries "Latest".
release packages/gloop-loop   gloop-loop   "@hypen-space/gloop-loop"   false
release packages/gloop-effect gloop-effect "@hypen-space/gloop-effect" false
release .                     gloop        "gloop"                     true
