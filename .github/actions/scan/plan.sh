#!/usr/bin/env bash
set -euo pipefail

out() { printf '%s=%s\n' "$1" "$2" >> "$GITHUB_OUTPUT"; }

case "$EVENT" in
  push | pull_request | workflow_dispatch) ;;
  *)
    echo "scan: nothing to do on $EVENT"
    out gitleaks false
    out workflows false
    exit 0
    ;;
esac

git_auth() {
  local basic
  basic="$(printf 'x-access-token:%s' "$TOKEN" | base64 | tr -d '\n')"
  git -c "http.https://github.com/.extraheader=AUTHORIZATION: basic $basic" "$@"
}

shallow() { [ "$(git rev-parse --is-shallow-repository)" = true ]; }

# A shallow clone lists a commit with missing parents as a root, and Gitleaks reads a root as its whole tree.
complete() {
  local roots
  git merge-base --is-ancestor "$BASE" HEAD 2>/dev/null || return 1
  shallow || return 0
  roots="$(git rev-list --max-parents=0 "$BASE..HEAD")" && [ -z "$roots" ]
}

for step in --deepen={100,100,100,100,100} --unshallow; do
  if complete || ! shallow; then break; fi
  [[ "$BASE" =~ [1-9a-f] ]] || step=--unshallow
  git_auth fetch --quiet --no-tags --no-auto-maintenance "$step" origin "$(git rev-parse HEAD)"
done

if [ "$GITLEAKS" = true ] || { [ "$GITLEAKS" = auto ] && [ "$PRIVATE" = true ]; }; then
  out gitleaks true
else
  out gitleaks false
fi

if ! complete; then
  echo "scan: full history"
  out log-opts HEAD
  out workflows true
  exit 0
fi

range="$BASE..HEAD"
echo "scan: $range"
out log-opts "$range"
changed="$(git diff --name-only --no-renames "$range")"
if grep -Eq '^\.github/|(^|/)(action\.ya?ml|\.?zizmor\.ya?ml|\.shellcheckrc)$' <<<"$changed"; then
  out workflows true
else
  out workflows false
fi
