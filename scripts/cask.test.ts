import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { apply, checkoutFormula, check, formulaPath, isLatest, prepare, readback, verifySigned, verifyTap } from "./cask.ts";

const sha = "a".repeat(40);
const version = "1.2.3";
const file = "Casks/slopwake.rb";
const bytes = Buffer.from('cask "slopwake" do\n  version "1.2.3"\nend\n');

function scratch(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "cask-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("only one signed artifact from the exact main release caller", () => {
  const env = {
    GITHUB_REPOSITORY: "uinaf/slopwake",
    GITHUB_EVENT_NAME: "push",
    GITHUB_REF: "refs/heads/main",
    GITHUB_WORKFLOW_REF: "uinaf/slopwake/.github/workflows/release.yml@refs/heads/main",
    GITHUB_SHA: sha,
    VERSION: version,
    ARTIFACT_ID: "123",
  };
  check(env);
  for (const change of [
    { GITHUB_REPOSITORY: "fork/slopwake" }, { GITHUB_EVENT_NAME: "workflow_dispatch" },
    { GITHUB_REF: "refs/heads/Main" }, { GITHUB_WORKFLOW_REF: env.GITHUB_WORKFLOW_REF.replace("release", "ci") },
    { GITHUB_SHA: "main" }, { VERSION: "v1.2.3" }, { ARTIFACT_ID: "0" }, { ARTIFACT_ID: "1,2" },
  ]) assert.throws(() => check({ ...env, ...change }), assert.AssertionError);
});

function fixture(dir: string) {
  const names = ["slopwake-1.2.3-macos-universal.zip", "SHA256SUMS"];
  const assets = names.map((name) => {
    writeFileSync(join(dir, name), name);
    return { name, digest: `sha256:${createHash("sha256").update(name).digest("hex")}` };
  });
  return JSON.stringify({ repo: "uinaf/slopwake", tag: "v1.2.3", sha, assets });
}

test("signed archive and checksum bytes must match the verified release plan", (t) => {
  const dir = scratch(t);
  const plan = fixture(dir);
  const verify = () => verifySigned(dir, plan, sha, version);
  verify();
  assert.throws(() => verifySigned(dir, plan, "b".repeat(40), version), assert.AssertionError);
  for (const name of ["slopwake-1.2.3-macos-universal.zip", "SHA256SUMS"]) {
    writeFileSync(join(dir, name), `${name}\n`);
    assert.throws(verify, assert.AssertionError);
    writeFileSync(join(dir, name), name);
  }
  writeFileSync(join(dir, "extra"), "");
  assert.throws(verify, assert.AssertionError);
});

test("a delayed latest pointer waits, a newer tag skips, and missing evidence fails", () => {
  const waits: number[] = [];
  const delay = (seconds: number) => { waits.push(seconds); };
  const tags = ["v1.2.9", "v1.2.10"];
  assert(isLatest("v1.2.10", () => tags.shift() ?? "", delay));
  assert.deepEqual(waits, [2]);
  assert(!isLatest("v1.2.9", () => "v1.2.10", delay));
  assert.throws(() => isLatest("v1.2.9", () => "unexpected", delay));
  waits.length = 0;
  assert.throws(() => isLatest("v1.2.10", () => "v1.2.9", delay), /latest/);
  assert.equal(waits.reduce((sum, n) => sum + n, 0), 60);
});

test("stale releases skip preparation; current and changed casks supply exact bytes for audit", (t) => {
  const root = scratch(t);
  mkdirSync(join(root, "homebrew-tap/Casks"), { recursive: true });
  const current = Buffer.from('cask "slopwake" do\n  version "1.2.3"\n  name "slopwake"\nend\n');
  writeFileSync(join(root, "homebrew-tap", file), current);
  mkdirSync(join(root, "signed"));
  const plan = fixture(join(root, "signed"));
  const dirs = new Set<string>();
  const newer = join(root, "homebrew-tap", file);
  writeFileSync(newer, current.toString().replace(version, "2.0.0"));
  assert.throws(() => prepare(version, sha, join(root, "newer"), {
    latest: () => `v${version}`,
    install() {},
    wax(cwd, ...args) {
      if (args[0] === "verify") writeFileSync(join(cwd, "verified.json"), plan);
    },
    run: () => sha,
  }, root), /Unexpected cask version/);
  writeFileSync(newer, current);
  for (const state of ["stale", "current", "changed"]) {
    let installed = "";
    const commands: string[] = [];
    const output = join(root, state);
    prepare(version, sha, output, {
      latest: () => state === "stale" ? "v9.0.0" : "v1.2.3",
      install(cwd) {
        assert(!dirs.has(cwd));
        dirs.add(cwd);
        installed = cwd;
      },
      wax(cwd, ...args) {
        assert.equal(cwd, installed);
        commands.push(args[0]);
        if (args[0] === "verify") {
          assert.deepEqual(args, ["verify", "uinaf/slopwake", "v1.2.3", sha, "SHA256SUMS", "slopwake-1.2.3-macos-universal.zip"]);
          writeFileSync(join(cwd, "verified.json"), plan);
        } else {
          assert.deepEqual(args, ["tap", join(root, "homebrew-tap", file)]);
          if (state === "changed") {
            mkdirSync(join(cwd, "proposal/Casks"), { recursive: true });
            writeFileSync(join(cwd, "proposal", file), bytes);
          }
        }
      },
      run: () => sha,
    }, root);
    assert.equal(Boolean(installed), state !== "stale");
    assert.deepEqual(commands, state === "stale" ? [] : ["verify", "tap"]);
    const expected = state === "changed" ? bytes : current;
    const proposal = state === "stale" ? "" : `base=${sha}\nproposal=${expected.toString("base64")}\n`;
    assert.equal(readFileSync(output, "utf8"), `state=${state}\n${proposal}`);
  }
});

test("smoke requires the audited cask bytes even when unrelated files change", (t) => {
  const root = scratch(t);
  mkdirSync(join(root, "Casks"));
  const path = join(root, file);
  writeFileSync(path, bytes);
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  function commit(name: string) {
    git("add", name);
    git("-c", "user.name=Fixture", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  }
  const audited = commit(file);
  writeFileSync(join(root, "other.rb"), bytes);
  commit("other.rb");
  verifyTap(root, bytes, audited);
  assert.equal(git("rev-parse", "HEAD"), audited);
  assert.throws(() => verifyTap(root, bytes, "main"), assert.AssertionError);
  writeFileSync(path, bytes.toString().trimEnd());
  assert.throws(() => verifyTap(root, bytes, audited), /Cask changed/);
  rmSync(path);
  writeFileSync(join(root, "other.rb"), bytes);
  symlinkSync("../other.rb", path);
  assert.throws(() => verifyTap(root, bytes, audited), assert.AssertionError);
});

test("formula checks bind each caller to its own tap and command", () => {
  for (const [repo, id, tap, tool, event, workflow] of [
    ["uinaf/git-ship", "1504674175", "uinaf/tap", "git-ship", "push", "release"],
    ["uinaf/recall", "1504695109", "uinaf/tap", "recall", "push", "release"],
    ["uinaf/wax-canary", "1514157219", "uinaf/wax-canary", "wax-canary", "push", "release"],
    ["uinaf/homebrew-wax-canary", "1514157212", "uinaf/wax-canary", "wax-canary", "workflow_dispatch", "formula"],
    ["uinaf/homebrew-wax-canary-secondary", "1514482893", "uinaf/wax-canary-secondary", "wax-canary", "workflow_dispatch", "formula"],
    ["altaywtf/homebrew-wax-canary", "1514727698", "altaywtf/wax-canary", "wax-canary", "workflow_dispatch", "formula"],
  ]) {
    const env = { GITHUB_REPOSITORY: repo, GITHUB_REPOSITORY_ID: id, TAP: tap, TOOL: tool,
      GITHUB_EVENT_NAME: event, GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/${workflow}.yml@refs/heads/main` };
    assert.equal(formulaPath(env), `Formula/${tool}.rb`);
    for (const swap of [{ GITHUB_REPOSITORY_ID: "1" }, { GITHUB_EVENT_NAME: "pull_request" },
      { GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/other.yml@refs/heads/main` },
      { TAP: tap === "uinaf/wax-canary" ? "altaywtf/wax-canary" : "uinaf/wax-canary" },
      { TOOL: tool === "recall" ? "git-ship" : "recall" }, { TOOL: "../other" }]) {
      assert.throws(() => formulaPath({ ...env, ...swap }), assert.AssertionError);
    }
  }
});

test("formula audit and installation use the reviewed bytes at the expected tap revision", (t) => {
  const root = scratch(t);
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  mkdirSync(join(root, "Formula"));
  for (const tool of ["recall", "git-ship", "wax-canary"]) {
    const path = `Formula/${tool}.rb`;
    const target = join(root, path);
    const proposal = Buffer.from(`updated ${tool}\n`);
    writeFileSync(target, "original\n");
    const commit = () => {
      git("add", path);
      git("-c", "user.name=Fixture", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
      return git("rev-parse", "HEAD");
    };
    const base = commit();
    assert.throws(() => checkoutFormula(root, "main", proposal, path, "audit-formula"), assert.AssertionError);
    assert.throws(() => checkoutFormula(root, base, proposal, "Formula/other.rb", "audit-formula"), assert.AssertionError);
    assert.equal(readFileSync(target, "utf8"), "original\n");
    checkoutFormula(root, base, proposal, path, "audit-formula");
    const pushed = commit();
    writeFileSync(target, "newer\n");
    commit();
    checkoutFormula(root, pushed, proposal, path, "smoke-formula");
    assert.equal(git("rev-parse", "HEAD"), pushed);
    assert.throws(() => checkoutFormula(root, base, proposal, path, "smoke-formula"), assert.AssertionError);
    checkoutFormula(root, base, proposal, path, "audit-formula");
    git("restore", path);
    rmSync(target);
    symlinkSync("../other.rb", target);
    assert.throws(() => checkoutFormula(root, pushed, proposal, path, "audit-formula"), /Unexpected changes/);
    git("restore", path);
  }
});

test("audit and stage require the same base and exact proposal", (t) => {
  const dir = scratch(t);
  mkdirSync(join(dir, "Casks"));
  const path = join(dir, file);
  writeFileSync(path, "original");
  function git(...args: string[]) {
    switch (args.join(" ")) {
      case "rev-parse HEAD": return Buffer.from(`${sha}\n`);
      case `add -- ${file}`:
      case "diff --cached --check": return Buffer.alloc(0);
      case "diff --cached --name-only": return Buffer.from(`${file}\n`);
      case `show :${file}`: return readFileSync(path);
      default: throw new Error(args.join(" "));
    }
  }
  assert.throws(() => apply(dir, "different", bytes, true, git), /Tap changed/);
  assert.equal(readFileSync(path, "utf8"), "original");
  apply(dir, sha, bytes, false, git);
  assert.deepEqual(readFileSync(path), bytes);
  apply(dir, sha, bytes, true, git);
  for (const command of ["show", "diff --cached --name-only"]) {
    assert.throws(() => apply(dir, sha, bytes, true, (...args) =>
      args.join(" ").startsWith(command) ? Buffer.from("unexpected") : git(...args)), assert.AssertionError);
  }
  rmSync(path);
  symlinkSync("other.rb", path);
  assert.throws(() => apply(dir, sha, bytes, true, git), assert.AssertionError);
});

test("readback requires a verified single-file commit on the audited base", () => {
  const pushed = "b".repeat(40);
  const blob = execFileSync("git", ["hash-object", "--stdin"], { input: bytes, encoding: "utf8" }).trim();
  const entry = { filename: file, status: "modified", sha: blob };
  const commit = {
    sha: pushed, parents: [{ sha }], files: [entry],
    commit: { verification: { verified: true, reason: "valid", signature: "fixture" } },
  };
  readback(commit, pushed, sha, bytes);
  for (const change of [
    { sha }, { parents: [{ sha: pushed }] }, { files: [entry, entry] },
    { files: [{ ...entry, sha }] }, { files: [{ ...entry, filename: "other" }] },
    { commit: { verification: { verified: false, reason: "valid" } } },
    { commit: { verification: { verified: true, reason: "unknown" } } },
  ]) assert.throws(() => readback({ ...commit, ...change }, pushed, sha, bytes), assert.AssertionError);
});
