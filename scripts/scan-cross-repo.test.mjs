import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";

const root = mkdtempSync(join(tmpdir(), "scan-cross-repo-"));
after(() => rmSync(root, { recursive: true, force: true }));
const check = join(import.meta.dirname, "../.github/actions/scan/cross-repo.py");

function scan(files) {
  const cwd = mkdtempSync(join(root, "repo-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  }
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync("git", ["add", "-A"], { cwd });
  const { status, stdout, stderr } = spawnSync("/usr/bin/python3", ["-I", check], { cwd, encoding: "utf8", env: { PATH: process.env.PATH, GITHUB_REPOSITORY: "uinaf/deploy" } });
  assert.equal(stderr, "");
  return { status, hits: [...stdout.matchAll(/^::error file=(.+?),line=(\d+)::(.+?)\. That/gm)].map(([, path, line, what]) => `${path}:${line} ${what}`), stdout };
}

const sync = {
  ".github/workflows/sync.yml": "on:\n  schedule:\n    - cron: '*/5 * * * *'\njobs:\n  sync:\n    steps:\n      - run: bash .github/scripts/sync.sh\n",
  ".github/scripts/sync.sh": 'fork=uinaf/server\nrepo=$fork\ngh api "repos/$repo/commits/main"\ngh api "repos/$fork/commits/main"\ngit fetch -q \\\n  "https://github.com/$fork.git" main\n',
};

test("fails on another repository's work", () => {
  const { status, hits } = scan({
    ...sync,
    ".github/workflows/verify.yml": [
      "      - uses: actions/checkout@v7",
      "        with:",
      "          repository: putdotio/app",
      "      - run: gh workflow run release.yml --ref main -R altaywtf/dotfiles",
      "      - run: git clone https://x:$TOKEN@github.com/${{ github.repository_owner }}/wax",
      "      - run: curl https://raw.githubusercontent.com/uinaf/zone/main/mise.toml",
      "      - run: bash cli/trial/history.sh",
      "          repository: ${{ inputs.peer && 'uinaf/one' || 'uinaf/two' }}",
    ].join("\n"),
    ".github/workflows/unlock.yml": [
      "      - run: >-",
      "          git clone",
      "          https://github.com/uinaf/folded",
      "      - run: GH_REPO=uinaf/env gh workflow run release.yml",
      "      - run: curl https://codeload.github.com/uinaf/load/tar.gz/refs/heads/main",
      '      - run: gh api "repos/${GITHUB_REPOSITORY_OWNER:-}/owner/commits/main"',
      "        with: { ref: main, repository: uinaf/flow }",
    ].join("\n"),
    ".gitmodules": '[submodule "x"]\n\turl = https://github.com/uinaf/module.git\n',
    "trial/history.sh": "gh api repos/uinaf/logs/compare/a...b\n",
  });
  assert.equal(status, 1);
  assert.deepEqual(hits, [
    ".github/scripts/sync.sh:4 reads or dispatches uinaf/server",
    ".github/scripts/sync.sh:5 clones or fetches uinaf/server",
    ".github/workflows/unlock.yml:4 reads or dispatches uinaf/env",
    ".github/workflows/unlock.yml:7 checks out uinaf/flow",
    ".github/workflows/unlock.yml:1 clones or fetches uinaf/folded",
    ".github/workflows/unlock.yml:5 downloads source of uinaf/load",
    ".github/workflows/unlock.yml:6 reads or dispatches uinaf/owner",
    ".github/workflows/verify.yml:4 reads or dispatches altaywtf/dotfiles",
    ".github/workflows/verify.yml:3 checks out putdotio/app",
    ".github/workflows/verify.yml:8 checks out uinaf/one",
    ".github/workflows/verify.yml:8 checks out uinaf/two",
    ".github/workflows/verify.yml:5 clones or fetches uinaf/wax",
    ".github/workflows/verify.yml:6 downloads source of uinaf/zone",
    ".gitmodules:2 has a submodule from uinaf/module",
    "trial/history.sh:1 reads or dispatches uinaf/logs",
  ]);
});

test("passes this repository's work, pinned actions, packages, images and releases", () => {
  const { status, stdout } = scan({
    ".github/workflows/verify.yml": [
      "      - uses: uinaf/.github/.github/actions/scan@673c908af2bb38ca2a43758b70be756719116003 # v4.16.0",
      "          repository: uinaf/deploy",
      "      - run: gh api repos/uinaf/deploy/commits/main",
      "      - run: gh release download v1 -R uinaf/wax",
      "      - run: gh api repos/uinaf/wax/releases/latest",
      "      - run: curl -L https://github.com/uinaf/wax/archive/refs/tags/v1.tar.gz",
      "      - run: bash scripts/install.sh",
      "      - run: docker pull ghcr.io/uinaf/server@sha256:0",
      "      - run: git clone https://github.com/actions/checkout",
      "      # git clone https://github.com/uinaf/server",
      "      - run: echo 'repository: uinaf/wax'",
      "      # repo=uinaf/old",
      "      - run: repo=uinaf/deploy; gh api repos/$repo/commits/main",
    ].join("\n"),
    "scripts/install.sh": 'url=https://github.com/uinaf/wax/releases/download/v1/wax.tar.gz\ncurl -L "$url"\n',
    "scripts/local.sh": "git clone https://github.com/uinaf/server\n",
  });
  assert.equal(stdout, "cross-repo: ok\n");
  assert.equal(status, 0);
});

test("an exception needs a reason and a match", () => {
  const allow = (lines) => scan({ ...sync, ".github/cross-repo.txt": lines });
  const passed = allow("  # path repository reason\n.github/scripts/sync.sh uinaf/server The key is here\n");
  assert.equal(passed.status, 0);
  assert.match(passed.stdout, /allowed .+sync\.sh:4 .+ uinaf\/server: The key is here/);
  assert.match(allow(".github/scripts/sync.sh uinaf/server\n").stdout, /cross-repo\.txt,line=1::Write/);
  const stale = allow(".github/scripts/sync.sh uinaf/server Key\n.github/scripts/sync.sh uinaf/wax Key\n");
  assert.equal(stale.status, 1);
  assert.match(stale.stdout, /cross-repo\.txt,line=2::Matches nothing/);
});
