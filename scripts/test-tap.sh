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
cat > gh <<'EOF'
#!/usr/bin/env bash
set -eu
branch=homebrew-candidate/42-3-1
case "$*" in
  *"api -X PATCH "*)
    [[ $GH_TOKEN == writer && $* == *"refs/heads/main -f sha=$TAP_OID -F force=false --silent" ]]
    touch promoted ;;
  *"api -X DELETE "*) touch deleted ;;
  *"/git/refs -f ref=refs/heads/$branch -f sha=$BASE "*) touch created ;;
  *"/commits/$TAP_OID")
    tree=$(cat tap-tree)
    if [[ $fault == tree ]]; then tree=other; fi
    echo "{\"commit\":{\"verification\":{\"verified\":true},\"tree\":{\"sha\":\"$tree\"}},\"author\":{\"login\":\"uinaf-homebrew[bot]\"},\"parents\":[{\"sha\":\"$BASE\"}],\"files\":[{}]}" ;;
  *"/actions/workflows/verify.yml/runs?"*)
    [[ $GH_TOKEN == reader ]]
    result=success
    if [[ $fault == failed ]]; then result=failure; fi
    echo "{\"workflow_runs\":[{\"head_sha\":\"$TAP_OID\",\"head_branch\":\"$branch\",\"head_repository\":{\"id\":1162945096},\"event\":\"push\",\"path\":\".github/workflows/verify.yml\",\"status\":\"completed\",\"conclusion\":\"$result\"}]}" ;;
  *"/git/ref/heads/main "*) [[ $fault == stale ]] && echo moved || echo "$BASE" ;;
  *"/git/ref/heads/$branch "*) [[ $fault == moved ]] && echo moved || echo "$TAP_OID" ;;
  *) exit 2 ;;
esac
EOF
chmod +x gh
export PATH="$tmp:$PATH"
bash "$script" create
[[ -e created && $(cat output) == branch=homebrew-candidate/42-3-1 ]]
for fault in tree moved failed stale none; do
  rm -f promoted deleted
  if fault=$fault bash "$script" promote; then
    [[ $fault == none && -e promoted && -e deleted ]]
  else
    [[ $fault != none && ! -e promoted ]]
    if [[ $fault == moved ]]; then [[ ! -e deleted ]]; fi
  fi
done
