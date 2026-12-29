#!/usr/bin/env bash
set -euo pipefail

app=uinaf-homebrew
case "$TAP_REPOSITORY" in
  uinaf/homebrew-tap) tap_id=1162945096 ;;
  uinaf/homebrew-wax-canary) tap_id=1514157212 ;;
  *)
    [[ ${GITHUB_REPOSITORY_OWNER:-} =~ ^[a-zA-Z0-9-]+$ && ${GITHUB_REPOSITORY_OWNER:-} != uinaf ]] || exit 1
    [[ "$TAP_REPOSITORY" == "$GITHUB_REPOSITORY_OWNER/homebrew-tap" && ${TAP_ID:-} =~ ^[1-9][0-9]*$ ]] || exit 1
    [[ ${TAP_APP:-} =~ ^[a-z0-9-]+$ ]] || exit 1
    app=$TAP_APP
    tap_id=$TAP_ID ;;
esac
repo="repos/$TAP_REPOSITORY"
branch="homebrew-candidate/$GITHUB_REPOSITORY_ID-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
[[ $BASE =~ ^[a-f0-9]{40}$ && $BASE == "$(git -C homebrew-tap rev-parse HEAD)" ]]

if [[ $1 == create ]]; then
  git -C homebrew-tap write-tree > "$RUNNER_TEMP/tap-tree"
  gh api "$repo/git/refs" -f ref="refs/heads/$branch" -f sha="$BASE" --silent
  echo "branch=$branch" >> "$GITHUB_OUTPUT"
  exit 0
fi

ref() {
  gh api "$repo/git/ref/heads/$1" --jq '.object.sha'
}
if [[ $1 == cleanup ]]; then
  # A failed push may leave the original base or an unacknowledged commit.
  # Only delete a ref we can identify from the action's own outputs.
  if [[ $(ref "$branch") == "${TAP_OID:-$BASE}" ]]; then
    # Cleanup must not suppress installation tests after a successful promotion.
    gh api -X DELETE "$repo/git/refs/heads/$branch" --silent ||
      echo "::warning::Could not remove $branch; inspect the ref before retrying"
  else
    echo "::warning::Preserving changed or unknown branch $branch"
  fi
  exit 0
fi
[[ $1 == promote && $TAP_OID =~ ^[a-f0-9]{40}$ ]]
gh api "$repo/commits/$TAP_OID" | jq -e --arg base "$BASE" --arg tree "$(<"$RUNNER_TEMP/tap-tree")" --arg bot "${app}[bot]" '
  .commit.verification.verified and .author.login == $bot and
  [.parents[].sha] == [$base] and .commit.tree.sha == $tree and (.files | length == 1)
' >/dev/null

# Read public CI with the caller token. The App only needs Contents write.
deadline=$((SECONDS + 1800))
verification() {
  local response attempt
  for attempt in 1 2 3 4; do
    if response=$(GH_TOKEN="$READ_TOKEN" gh api \
      "$repo/actions/workflows/verify.yml/runs?event=push&branch=$branch&head_sha=$TAP_OID" 2>"$RUNNER_TEMP/verify-error"); then
      printf '%s\n' "$response"
      return 0
    fi
    cat "$RUNNER_TEMP/verify-error" >&2
    grep -Eq 'HTTP 5[0-9]{2}' "$RUNNER_TEMP/verify-error" || return 1
    (( attempt < 4 && SECONDS + 2 ** attempt < deadline )) || return 1
    sleep "$((2 ** attempt))"
  done
}
while (( SECONDS < deadline )); do
  run=$(verification |
    jq -r --arg sha "$TAP_OID" --arg branch "$branch" --argjson id "$tap_id" '
      [.workflow_runs[] | select(.head_sha == $sha and .head_branch == $branch and
        .head_repository.id == $id and .event == "push" and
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
