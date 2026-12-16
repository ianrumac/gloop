#!/usr/bin/env bash
# Print one version's section of a Keep-a-Changelog file, without its
# "## [x.y.z]" heading and without leading or trailing blank lines.
#
#   changelog-section.sh <CHANGELOG.md> <version>
#
# Exits 1 (and prints nothing) when the file has no section for the version.
set -euo pipefail

file=$1
version=$2

awk -v heading="## [$version]" '
  /^## \[/ {
    if (found) exit
    # The heading may carry a date or note after the bracket: "## [1.2.0] — 2026-01-01".
    if (index($0, heading) == 1) { found = 1; next }
  }
  found {
    if ($0 ~ /^[[:space:]]*$/) { blank = blank $0 "\n"; next }   # hold blank lines…
    if (started) printf "%s", blank                                # …and keep only inner ones
    blank = ""; started = 1
    print
  }
  END { exit started ? 0 : 1 }
' "$file"
