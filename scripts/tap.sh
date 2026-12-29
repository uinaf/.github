#!/usr/bin/env bash
set -euo pipefail

repo=repos/uinaf/homebrew-tap
branch="homebrew-candidate/$GITHUB_REPOSITORY_ID-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
[[ $BASE =~ ^[a-f0-9]{40}$ && $BASE == "$(git -C homebrew-tap rev-parse HEAD)" ]]

if [[ $1 == create ]]; then
  git -C homebrew-tap write-tree > "$RUNNER_TEMP/tap-tree"
  gh api "$repo/git/refs" -f ref="refs/heads/$branch" -f sha="$BASE" --silent
  echo "branch=$branch" >> "$GITHUB_OUTPUT"
  exit 0
fi

[[ $1 == promote && $TAP_OID =~ ^[a-f0-9]{40}$ ]]
ref() {
  gh api "$repo/git/ref/heads/$1" --jq '.object.sha'
}
gh api "$repo/commits/$TAP_OID" | jq -e --arg base "$BASE" --arg tree "$(<"$RUNNER_TEMP/tap-tree")" '
  .commit.verification.verified and .author.login == "uinaf-homebrew[bot]" and
  [.parents[].sha] == [$base] and .commit.tree.sha == $tree and (.files | length == 1)
' >/dev/null
trap 'if [[ $(ref "$branch") == "$TAP_OID" ]]; then
  gh api -X DELETE "$repo/git/refs/heads/$branch" --silent ||
    echo "::warning::Could not remove $branch"
fi' EXIT

# Read public CI with the caller token. The App only needs Contents write.
deadline=$((SECONDS + 1800))
while (( SECONDS < deadline )); do
  run=$(GH_TOKEN="$READ_TOKEN" gh api \
    "$repo/actions/workflows/verify.yml/runs?event=push&branch=$branch&head_sha=$TAP_OID" |
    jq -r --arg sha "$TAP_OID" --arg branch "$branch" '
      [.workflow_runs[] | select(.head_sha == $sha and .head_branch == $branch and
        .head_repository.id == 1162945096 and .event == "push" and
        .path == ".github/workflows/verify.yml")] |
      if length == 0 then "waiting" elif length != 1 then error("ambiguous verification")
      else .[0] | if .status == "completed" then .conclusion else "waiting" end end')
  case "$run" in
    waiting) sleep 15 ;;
    success)
      [[ $(ref "$branch") == "$TAP_OID" && $(ref main) == "$BASE" ]]
      gh api -X PATCH "$repo/git/refs/heads/main" -f sha="$TAP_OID" -F force=false --silent
      exit 0 ;;
    *) echo "Tap verification: $run" >&2; exit 1 ;;
  esac
done
echo "Timed out waiting for tap verification of $TAP_OID" >&2
exit 1
