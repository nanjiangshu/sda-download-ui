#!/usr/bin/env bash
# Create the PR labels used by .github/release.yml that do not exist yet.
#
# Idempotent: `gh label create --force` creates the label, or updates its
# colour and description if it already exists. Labels that already exist in
# the repository (bug, enhancement, security, ...) are not touched.
#
# Usage: .github/scripts/create-release-labels.sh [OWNER/REPO]
#   Defaults to NBISweden/sda-download-ui. Requires an authenticated `gh` with
#   permission to manage labels on the target repository.
set -euo pipefail

repo="${1:-NBISweden/sda-download-ui}"

# name|colour|description
labels=(
  "breaking|b60205|Breaking change, listed first in the release notes"
  "performance|fbca04|Performance improvement"
  "tests|0e8a16|Adds or updates tests"
  "ignore-for-release|ededed|Exclude this PR from the generated release notes"
)

for entry in "${labels[@]}"; do
  IFS='|' read -r name color description <<<"$entry"
  echo "Ensuring label '$name' on $repo"
  gh label create "$name" --repo "$repo" --color "$color" \
    --description "$description" --force
done
