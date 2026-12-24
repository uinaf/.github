#!/usr/bin/env bash
set -euo pipefail

finish() {
  printf 'jobs=%s\n' "$1" >> "$GITHUB_OUTPUT"
  exit 0
}
none() {
  echo "passed: $1"
  finish '[]'
}
api() { gh api "repos/$GITHUB_REPOSITORY/$1"; }
trap 'echo "::warning::Could not look up passed jobs, so every job runs"; finish "[]"' ERR

[[ "$TREE" =~ ^[0-9a-f]{40}$ && "$BEFORE" =~ ^[0-9a-f]{40}$ && ! "$BEFORE" =~ ^0+$ ]] || none "nothing to do on this event"

pulls="$(api "commits/$GITHUB_SHA/pulls")"
head="$(jq -r --arg sha "$GITHUB_SHA" --arg base "$GITHUB_REF_NAME" --arg repository "$GITHUB_REPOSITORY" '
  first(.[] | select(.merge_commit_sha == $sha and .base.ref == $base and .head.repo.full_name == $repository)) | .head.sha
' <<< "$pulls")"
[ -n "$head" ] || none "no pull request of this repository was merged as $GITHUB_SHA"

# GitHub tests a pull request merged into its base. Those files are the head's own only when the head contains the base.
comparison="$(api "compare/$BEFORE...$head")"
behind="$(jq -r .behind_by <<< "$comparison")"
[ "$behind" = 0 ] || none "the pull request did not contain $BEFORE"

workflow="${GITHUB_WORKFLOW_REF%%@*}"
runs="$(api "actions/workflows/${workflow##*/}/runs?event=pull_request&head_sha=$head&per_page=100")"
run="$(jq -c 'first(.workflow_runs | sort_by(.run_number) | reverse | .[]) | {id, html_url, tree: .head_commit.tree_id}' <<< "$runs")"
[ -n "$run" ] || none "the pull request has no run of this workflow"
[ "$(jq -r .tree <<< "$run")" = "$TREE" ] || none "the pull request had other files"

results="$(api "actions/runs/$(jq -r .id <<< "$run")/jobs?per_page=100")"
complete="$(jq '.total_count == (.jobs | length)' <<< "$results")"
[ "$complete" = true ] || none "the run has more jobs than one page lists"
jobs="$(jq -c '[.jobs | group_by(.name)[] | select(all(.conclusion == "success")) | .[0].name]' <<< "$results")"
url="$(jq -r .html_url <<< "$run")"
echo "passed: $jobs in $url"
[ "$jobs" = '[]' ] || jq -r --arg url "$url" '"Passed on the same files in [the pull request run](\($url)): " + join(", ")' <<< "$jobs" >> "$GITHUB_STEP_SUMMARY"
finish "$jobs"
