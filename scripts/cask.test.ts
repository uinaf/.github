import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { apply, caskRoute, checkoutFormula, check, formulaPath, installedApp, signedZip, verifySigned, verifyTap } from "./cask.ts";

const sha = "a".repeat(40);
const version = "1.2.3";
const file = "Casks/slopwake.rb";
const bytes = Buffer.from('cask "slopwake" do\n  version "1.2.3"\nend\n');

// What a release passes. An isolated tap review passes neither.
const planned = {
  POLICY: `sha256:${createHash("sha256").update(readFileSync(new URL("../release/authority.json", import.meta.url))).digest("hex")}`,
  BINDING: "sha256:fixture",
};

function scratch(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "cask-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("only one signed artifact from the exact main release caller", () => {
  const env = {
    GITHUB_REPOSITORY: "uinaf/slopwake",
    GITHUB_REPOSITORY_ID: "1330848886",
    GITHUB_EVENT_NAME: "push",
    GITHUB_REF: "refs/heads/main",
    GITHUB_WORKFLOW_REF: "uinaf/slopwake/.github/workflows/release.yml@refs/heads/main",
    GITHUB_SHA: sha,
    VERSION: version,
    ARTIFACT_ID: "123",
    ...planned,
  };
  check(env);
  for (const change of [
    { GITHUB_REPOSITORY: "uinaf/fork" }, { GITHUB_REPOSITORY_ID: "1" }, { GITHUB_EVENT_NAME: "workflow_dispatch" },
    { GITHUB_REF: "refs/heads/Main" }, { GITHUB_WORKFLOW_REF: env.GITHUB_WORKFLOW_REF.replace("release", "ci") },
    { GITHUB_SHA: "main" }, { VERSION: "v1.2.3" }, { ARTIFACT_ID: "0" }, { ARTIFACT_ID: "1,2" },
    { BINDING: "" }, { POLICY: "sha256:other" },
  ]) assert.throws(() => check({ ...env, ...change }), assert.AssertionError);
  assert.deepEqual(caskRoute(env), { tap: "uinaf/tap", file });
});

test("the installed app comes from the cask's only app line", () => {
  const cask = (...lines: string[]) => ["cask \"desk\" do", ...lines.map(line => `  ${line}`), "end", ""].join("\n");
  assert.equal(installedApp(cask('app "slopwake.app"')), "/Applications/slopwake.app");
  assert.equal(installedApp(cask('app "Download/Desk.app"')), "/Applications/Desk.app");
  for (const lines of [[], ['app "a.app"', 'app "b.app"'], ['app "#{version}.app"'], ['app "\\x2e.app"'], ['app "a.app", target: "b.app"']])
    assert.throws(() => installedApp(cask(...lines)), assert.AssertionError);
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
  const verify = () => verifySigned(dir, plan, "uinaf/slopwake", sha, version);
  verify();
  assert.throws(() => verifySigned(dir, plan, "uinaf/slopwake", "b".repeat(40), version), assert.AssertionError);
  assert.throws(() => verifySigned(dir, plan, "uinaf/other", sha, version), assert.AssertionError);
  for (const name of ["slopwake-1.2.3-macos-universal.zip", "SHA256SUMS"]) {
    writeFileSync(join(dir, name), `${name}\n`);
    assert.throws(verify, assert.AssertionError);
    writeFileSync(join(dir, name), name);
  }
  writeFileSync(join(dir, "extra"), "");
  assert.throws(verify, assert.AssertionError);
  writeFileSync(join(dir, "peer.zip"), "");
  assert.throws(() => signedZip(dir), /one signed ZIP/);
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
  verifyTap(root, file, bytes, audited);
  assert.equal(git("rev-parse", "HEAD"), audited);
  assert.throws(() => verifyTap(root, file, bytes, "main"), assert.AssertionError);
  writeFileSync(path, bytes.toString().trimEnd());
  assert.throws(() => verifyTap(root, file, bytes, audited), /Cask changed/);
  rmSync(path);
  writeFileSync(join(root, "other.rb"), bytes);
  symlinkSync("../other.rb", path);
  assert.throws(() => verifyTap(root, file, bytes, audited), assert.AssertionError);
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
      ...(event === "push" && planned),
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

test("a manual release reads its formula and cask from the owner grants and passes the binding to Wax", (t) => {
  const root = scratch(t);
  const repo = "example/mill";
  const workflow = `${repo}/.github/workflows/release.yml`;
  const grant = (operation: string, event: string) => ({
    repo, repositoryId: 42, track: "stable", workflow: "release.yml", event, signer: workflow, operation,
    ...(operation !== "publish" && { target: "example/homebrew-tap", targetId: 24, path: operation === "cask" ? "Casks/mill.rb" : "Formula/mill.rb" }),
  });
  const grants = (event: string) => JSON.stringify({ version: 1, grants: ["publish", "formula", "cask"].map(operation => grant(operation, event)) });
  writeFileSync(join(root, "gh"), '#!/bin/sh\ncat "$OWNER"\n', { mode: 0o755 });
  writeFileSync(join(root, "wax"), '#!/bin/sh\necho "$@"\ncat binding.json notes.md\n', { mode: 0o755 });
  mkdirSync(join(root, "payload"));
  for (const name of ["binding.json", "notes.md"]) writeFileSync(join(root, "payload", name), `${name}\n`);
  const env = { PATH: `${root}:${process.env.PATH}`, OWNER: join(root, "owner.json"), GITHUB_REPOSITORY: repo,
    GITHUB_REPOSITORY_OWNER: "example", GITHUB_REPOSITORY_ID: "42", GITHUB_REF: "refs/heads/main", BINDING: "bound", GITHUB_WORKFLOW_REF: `${workflow}@refs/heads/main`,
    TOOL: "mill", TAP: "example/tap", GITHUB_EVENT_NAME: "workflow_dispatch" };
  const script = (name: string) => new URL(name, import.meta.url).href;
  function path(event: string) {
    writeFileSync(env.OWNER, grants(event));
    const pin = `sha256:${createHash("sha256").update(grants(event)).digest("hex")}`;
    return spawnSync(process.execPath, ["--input-type=module", "-e",
      `import { caskRoute, formulaPath } from ${JSON.stringify(script("cask.ts"))};
       console.log(formulaPath(process.env), caskRoute(process.env).file)`],
      { cwd: root, encoding: "utf8", env: { ...env, EXPECTED_POLICY: pin } });
  }
  assert.equal(path("workflow_dispatch").stdout, "Formula/mill.rb Casks/mill.rb\n");
  assert.notEqual(path("push").status, 0);
  for (const kind of ["formula", "cask"]) {
    const wax = (binding: string) => spawnSync(process.execPath, [join(import.meta.dirname, "wax.ts"), kind, "prepare"],
      { cwd: root, encoding: "utf8", env: { ...env, POLICY: "pin", BINDING: binding } });
    assert.equal(wax("bound").stdout, `${kind} prepare pin bound\nbinding.json\nnotes.md\n`, wax("bound").stderr);
    assert.match(wax("").stderr, /Pass the binding output of plan-track/);
  }
});

test("formula audit and installation use the reviewed bytes at the expected tap revision", (t) => {
  const root = scratch(t);
  const env = { ...planned, GITHUB_REPOSITORY: "uinaf/recall", GITHUB_REPOSITORY_ID: "1504695109" };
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
    assert.throws(() => checkoutFormula(root, "main", proposal, path, "audit-formula", env), assert.AssertionError);
    assert.throws(() => checkoutFormula(root, base, proposal, "Formula/other.rb", "audit-formula", env), assert.AssertionError);
    assert.equal(readFileSync(target, "utf8"), "original\n");
    checkoutFormula(root, base, proposal, path, "audit-formula", env);
    const pushed = commit();
    writeFileSync(target, "newer\n");
    commit();
    checkoutFormula(root, pushed, proposal, path, "smoke-formula", env);
    assert.equal(git("rev-parse", "HEAD"), pushed);
    assert.throws(() => checkoutFormula(root, base, proposal, path, "smoke-formula", env), assert.AssertionError);
    checkoutFormula(root, base, proposal, path, "audit-formula", env);
    git("restore", path);
    rmSync(target);
    symlinkSync("../other.rb", target);
    assert.throws(() => checkoutFormula(root, pushed, proposal, path, "audit-formula", env), /Unexpected changes/);
    git("restore", path);
  }
});

test("audit writes the exact proposal only on the prepared base", (t) => {
  const dir = scratch(t);
  mkdirSync(join(dir, "Casks"));
  const path = join(dir, file);
  writeFileSync(path, "original");
  const git = (...args: string[]) => {
    assert.deepEqual(args, ["rev-parse", "HEAD"]);
    return Buffer.from(`${sha}\n`);
  };
  assert.throws(() => apply(dir, file, "different", bytes, git), /Tap changed/);
  assert.equal(readFileSync(path, "utf8"), "original");
  apply(dir, file, sha, bytes, git);
  assert.deepEqual(readFileSync(path), bytes);
  rmSync(path);
  symlinkSync("other.rb", path);
  assert.throws(() => apply(dir, file, sha, bytes, git), assert.AssertionError);
});
