#!/usr/bin/env bash
# Fetches and checks one published release for deploy.yml, with the checks of deploy-checks.mjs
# beside it:
#
#   deploy-release.sh <version> <environment> <dir> [commit=<sha>] [sums=<sha256>] ...
#
# It resolves the tag vX.Y.Z to its commit, requires the version's published, immutable release,
# downloads SHA256SUMS, release-metadata.json and update-<environment>.json into <dir>/files and the
# package.json of the commit into <dir>, checks every asset against SHA256SUMS by GitHub's digest,
# the metadata against the commit, the manifest against the metadata, and any value pinned by an
# earlier check of the same run, then verifies that release.yml on main attested the three files.
# Prints the `name=value` lines of `deploy-checks.mjs assets` (commit, floor, sums, manifest,
# metadata). Needs GH_TOKEN (contents and attestations read) and GITHUB_REPOSITORY.
set -euo pipefail

version=$1
environment=$2
dir=$3
shift 3
checks=$(dirname "$0")/deploy-checks.mjs

# Before any other use: a release version (no prerelease) and staging or production.
node "$checks" inputs "$version" "$environment" >/dev/null
mkdir -p "$dir/files"

ref=$(gh api "repos/$GITHUB_REPOSITORY/git/ref/tags/v$version" --jq '.object.type + " " + .object.sha') || {
  echo "::error::tag v$version does not exist" >&2
  exit 1
}
read -r type commit <<<"$ref"
if [[ $type == tag ]]; then
  commit=$(gh api "repos/$GITHUB_REPOSITORY/git/tags/$commit" --jq .object.sha)
fi
[[ $commit =~ ^[0-9a-f]{40}$ ]] || {
  echo "::error::v$version resolves to no commit" >&2
  exit 1
}
# Only a published release answers here; the checks also refuse a draft, a prerelease and a release
# that is not immutable.
gh api "repos/$GITHUB_REPOSITORY/releases/tags/v$version" >"$dir/release.json" || {
  echo "::error::v$version is not a published release of $GITHUB_REPOSITORY" >&2
  exit 1
}
id=$(node "$checks" release "$version" "$commit" "$dir/release.json")
gh api --paginate "repos/$GITHUB_REPOSITORY/releases/$id/assets" \
  --jq '.[] | {id, name, state, digest}' >"$dir/assets.jsonl"
files=(SHA256SUMS release-metadata.json "update-$environment.json")
for name in "${files[@]}"; do
  asset=$(node "$checks" asset-id "$dir/assets.jsonl" "$name")
  gh api -H 'Accept: application/octet-stream' \
    "repos/$GITHUB_REPOSITORY/releases/assets/$asset" >"$dir/files/$name"
done
gh api -H 'Accept: application/vnd.github.raw' \
  "repos/$GITHUB_REPOSITORY/contents/package.json?ref=$commit" >"$dir/package.json"
result=$(node "$checks" assets "$version" "$environment" "$GITHUB_REPOSITORY" "$commit" \
  "$dir/assets.jsonl" "$dir/files" "$dir/package.json" "$@")
# The release workflow attests every asset it assembled: these bytes were built by release.yml on
# main, not uploaded by hand.
for name in "${files[@]}"; do
  gh attestation verify "$dir/files/$name" --repo "$GITHUB_REPOSITORY" \
    --signer-workflow "$GITHUB_REPOSITORY/.github/workflows/release.yml" \
    --source-ref refs/heads/main --deny-self-hosted-runners >/dev/null || {
    echo "::error::$name of v$version has no provenance attestation of release.yml on main" >&2
    exit 1
  }
done
printf '%s\n' "$result"
