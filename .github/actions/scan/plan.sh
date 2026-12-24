#!/usr/bin/env bash
set -euo pipefail

out() { printf '%s=%s\n' "$1" "$2" >> "$GITHUB_OUTPUT"; }

case "$EVENT" in
  push | workflow_dispatch) ;;
  pull_request)
    BEFORE="$BASE"
    ;;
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
  git merge-base --is-ancestor "$BEFORE" HEAD 2>/dev/null || return 1
  shallow || return 0
  roots="$(git rev-list --max-parents=0 "$BEFORE..HEAD")" && [ -z "$roots" ]
}

range=""
if [ "$EVENT" != workflow_dispatch ] && [[ "$BEFORE" =~ ^[0-9a-f]{40}$ ]] && [ "$BEFORE" != 0000000000000000000000000000000000000000 ]; then
  for step in --deepen={100,100,100,100,100} --unshallow; do
    if complete || ! shallow; then break; fi
    git_auth fetch --quiet --no-tags "$step" origin "$(git rev-parse HEAD)"
  done
  if complete; then range="$BEFORE..HEAD"; fi
fi

if [ -z "$range" ] && shallow; then
  git_auth fetch --quiet --no-tags --unshallow origin "$(git rev-parse HEAD)"
fi

if [ "$GITLEAKS" = true ] || { [ "$GITLEAKS" = auto ] && [ "$PRIVATE" = true ]; }; then
  out gitleaks true
else
  out gitleaks false
fi

if [ -z "$range" ]; then
  echo "scan: full history"
  out log-opts HEAD
  out workflows true
  exit 0
fi

echo "scan: $range"
out log-opts "$range"
changed="$(git diff --name-only --no-renames "$range")"
if printf '%s\n' "$changed" | grep -Eq '^\.github/|(^|/)(action\.ya?ml|\.?zizmor\.ya?ml|\.shellcheckrc)$'; then
  out workflows true
else
  out workflows false
fi
