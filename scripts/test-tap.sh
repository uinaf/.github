#!/usr/bin/env bash
set -euo pipefail
script="$(cd "$(dirname "$0")" && pwd)/tap.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
git init -q homebrew-tap
git -C homebrew-tap -c user.name=fixture -c user.email=fixture@example.org commit -qm base --allow-empty
echo recipe >homebrew-tap/recipe
git -C homebrew-tap add recipe
BASE=$(git -C homebrew-tap rev-parse HEAD)
TAP_OID=$(git -C homebrew-tap rev-parse :recipe)
export BASE TAP_OID GITHUB_REPOSITORY_ID=42 GITHUB_RUN_ID=3 GITHUB_RUN_ATTEMPT=1
export RUNNER_TEMP=$tmp GITHUB_OUTPUT=$tmp/output GH_TOKEN=writer READ_TOKEN=reader
export TAP_REPOSITORY=uinaf/homebrew-tap EXPECTED_ID=1162945096
cat > gh <<'EOF'
#!/usr/bin/env bash
set -eu
branch=homebrew-candidate/42-3-1
[[ $* == *" repos/$TAP_REPOSITORY/"* ]]
case "$*" in
  *"api -X PATCH "*)
    [[ $GH_TOKEN == writer && $* == *"refs/heads/main -f sha=$TAP_OID -F force=false --silent" ]]
    touch promoted ;;
  *"api -X DELETE "*)
    if [[ $fault == delete_failed ]]; then echo 'gh: Unavailable (HTTP 503)' >&2; exit 1; fi
    touch deleted ;;
  *"/git/refs -f ref=refs/heads/$branch -f sha=$BASE "*) touch created ;;
  *"/commits/$TAP_OID")
    tree=$(cat tap-tree)
    if [[ $fault == tree ]]; then tree=other; fi
    echo "{\"commit\":{\"verification\":{\"verified\":true},\"tree\":{\"sha\":\"$tree\"}},\"author\":{\"login\":\"${AUTHOR:-uinaf-homebrew}[bot]\"},\"parents\":[{\"sha\":\"$BASE\"}],\"files\":[{}]}" ;;
  *"/actions/workflows/verify.yml/runs?"*)
    [[ $GH_TOKEN == reader ]]
    echo request >> requests
    if [[ $fault == transient && $(wc -l < requests) -eq 1 || $fault == outage ]]; then
      echo 'gh: Unavailable (HTTP 503)' >&2; exit 1
    fi
    if [[ $fault == denied ]]; then echo 'gh: Forbidden (HTTP 403)' >&2; exit 1; fi
    result=success
    if [[ $fault == failed ]]; then result=failure; fi
    echo "{\"workflow_runs\":[{\"head_sha\":\"$TAP_OID\",\"head_branch\":\"$branch\",\"head_repository\":{\"id\":$EXPECTED_ID},\"event\":\"push\",\"path\":\".github/workflows/verify.yml\",\"status\":\"completed\",\"conclusion\":\"$result\"}]}" ;;
  *"/git/ref/heads/main "*) [[ $fault == stale ]] && echo moved || echo "$BASE" ;;
  *"/git/ref/heads/$branch "*)
    case $fault in
      moved) echo moved ;;
      unpushed) echo "$BASE" ;;
      *) echo "$TAP_OID" ;;
    esac ;;
  *) exit 2 ;;
esac
EOF
cat > ./sleep <<'EOF'
#!/usr/bin/env bash
# Fail on an unexpected CI wait, but allow transient API retries.
[[ $1 != 15 ]]
EOF
chmod +x gh sleep
export PATH="$tmp:$PATH"
bash "$script" create
[[ -e created && $(cat output) == branch=homebrew-candidate/42-3-1 ]]
fault=unpushed TAP_OID='' bash "$script" cleanup
[[ -e deleted ]]
rm deleted
fault=delete_failed bash "$script" cleanup > cleanup.log
grep -q '^::warning::.*homebrew-candidate/42-3-1' cleanup.log
[[ ! -e deleted ]]
for fault in tree moved failed stale transient outage denied none; do
  rm -f promoted deleted requests
  if fault=$fault bash "$script" promote; then
    [[ ( $fault == none || $fault == transient ) && -e promoted ]]
  else
    [[ $fault != none && $fault != transient && ! -e promoted ]]
  fi
  fault=$fault bash "$script" cleanup
  if [[ $fault == moved ]]; then [[ ! -e deleted ]]; else [[ -e deleted ]]; fi
  case $fault in
    transient) [[ $(wc -l < requests) -eq 2 ]] ;;
    outage) [[ $(wc -l < requests) -eq 4 ]] ;;
    denied) [[ $(wc -l < requests) -eq 1 ]] ;;
  esac
done

rm -f promoted deleted created
if TAP_REPOSITORY=uinaf/homebrew-wax-canary-secondary bash "$script" create; then exit 1; fi
[[ ! -e created ]]
export TAP_REPOSITORY=uinaf/homebrew-wax-canary EXPECTED_ID=1514157212
bash "$script" create
if EXPECTED_ID=1162945096 fault=none bash "$script" promote; then exit 1; fi
[[ ! -e promoted ]]
fault=none bash "$script" promote
fault=none bash "$script" cleanup
[[ -e created && -e promoted && -e deleted ]]

rm -f promoted deleted created
export GITHUB_REPOSITORY_OWNER=orchard TAP_REPOSITORY=orchard/homebrew-tap
export TAP_APP=press-homebrew TAP_ID=123 EXPECTED_ID=123
if TAP_REPOSITORY=peer/homebrew-tap bash "$script" create; then exit 1; fi
[[ ! -e created ]]
bash "$script" create
if fault=none bash "$script" promote; then exit 1; fi
[[ ! -e promoted ]]
AUTHOR=press-homebrew fault=none bash "$script" promote
fault=none bash "$script" cleanup
[[ -e created && -e promoted && -e deleted ]]
