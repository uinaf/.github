import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { comparePlans, install } from "./wax.ts";
import { backoffSeconds } from "../release/evidence.ts";
import { readOwner, trackPolicy } from "../release/track-policy.ts";

const repo = "uinaf/slopwake";
const tap = "homebrew-tap";
const file = "Casks/slopwake.rb";
const oid = /^[a-f0-9]{40}$/;

function run(program: string, ...args: string[]) {
  return execFileSync(program, args, { encoding: "utf8", timeout: 60_000 }).trimEnd();
}

export function check(env: NodeJS.ProcessEnv) {
  assert.equal(env.GITHUB_REPOSITORY, repo);
  assert.equal(env.GITHUB_EVENT_NAME, "push");
  assert.equal(env.GITHUB_REF, "refs/heads/main");
  assert.equal(env.GITHUB_WORKFLOW_REF, `${repo}/.github/workflows/release.yml@refs/heads/main`);
  assert.match(env.GITHUB_SHA ?? "", oid);
  assert.match(env.VERSION ?? "", /^\d+\.\d+\.\d+$/);
  assert.match(env.ARTIFACT_ID ?? "", /^[1-9]\d*$/);
}

function latest() {
  return run("gh", "api", `repos/${repo}/releases/latest`, "--jq", "select(.immutable).tag_name");
}

export function isLatest(tag: string, read = latest,
  delay = (seconds: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, seconds * 1000); }) {
  const parts = (value: string) => {
    assert.match(value, /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
    return value.slice(1).split(".").map(BigInt);
  };
  const expected = parts(tag);
  for (const wait of [...backoffSeconds(60), 0]) {
    const current = parts(read());
    const i = current.findIndex((n, index) => n !== expected[index]);
    if (i < 0) return true;
    if (current[i] > expected[i]) return false;
    if (wait) delay(wait);
  }
  throw new Error(`GitHub has not reported ${tag} as latest`);
}

export function verifySigned(dir: string, plan: string, sha: string, version: string) {
  const names = ["SHA256SUMS", `slopwake-${version}-macos-universal.zip`];
  assert.deepEqual(readdirSync(dir).sort(), names);
  const assets = names.map((name) => {
    const path = join(dir, name);
    assert(lstatSync(path).isFile());
    return { name, digest: `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}` };
  });
  comparePlans(plan, JSON.stringify({ repo, sha, tag: `v${version}`, assets }));
}

function wax(cwd: string, ...args: string[]) {
  execFileSync("./wax", args, { cwd, stdio: "inherit", timeout: 300_000 });
}

export function prepare(version: string, sha: string, output: string,
  tools = { latest, install, wax, run }, workspace = process.cwd()) {
  const tag = `v${version}`;
  if (!isLatest(tag, tools.latest)) return appendFileSync(output, "state=stale\n");
  const cwd = mkdtempSync(join(tmpdir(), "cask-"));
  try {
    tools.install(cwd);
    tools.wax(cwd, "verify", repo, tag, sha, "SHA256SUMS", `slopwake-${version}-macos-universal.zip`);
    verifySigned(join(workspace, "signed"), readFileSync(join(cwd, "verified.json"), "utf8"), sha, version);
    tools.wax(cwd, "tap", resolve(workspace, tap, file));
    const proposal = join(cwd, "proposal", file);
    const changed = existsSync(proposal);
    const cask = readFileSync(changed ? proposal : join(workspace, tap, file));
    assert.equal(cask.toString().split("\n")[1], `  version "${version}"`, "Unexpected cask version");
    const bytes = cask.toString("base64");
    const base = tools.run("git", "-C", join(workspace, tap), "rev-parse", "HEAD");
    assert.match(base, oid);
    appendFileSync(output, `state=${changed ? "changed" : "current"}\nbase=${base}\nproposal=${bytes}\n`);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function tapGit(root: string) {
  return (...args: string[]) => execFileSync("git", ["-C", root, ...args], { timeout: 60_000 });
}

type Route = { repo: string; repositoryId: number; target: string; path: string; event: string; workflow: string };
function formulaRoutes() {
  if (process.env.EXPECTED_POLICY && process.env.GITHUB_REPOSITORY_OWNER !== "uinaf" && process.env.GITHUB_EVENT_NAME === "push") {
    const { bytes } = trackPolicy(process.env, readOwner);
    return (JSON.parse(bytes.toString()).grants as (Route & { operation: string })[]).filter(g => g.operation === "formula");
  }
  const { grants } = JSON.parse(readFileSync(new URL("../release/authority.json", import.meta.url), "utf8"));
  const reviews = JSON.parse(readFileSync(new URL("../release/formula-reviews.json", import.meta.url), "utf8"));
  const routes: Route[] = grants.filter((g: { operation: string }) => g.operation === "formula");
  for (const { target, targetId, path } of reviews) {
    routes.push({ repo: target, repositoryId: targetId, target, path, event: "workflow_dispatch", workflow: "formula.yml" });
  }
  return routes;
}

export function formulaPath(env: NodeJS.ProcessEnv) {
  const { TOOL, TAP, GITHUB_REPOSITORY, GITHUB_REPOSITORY_ID, GITHUB_EVENT_NAME, GITHUB_WORKFLOW_REF } = env;
  assert(TOOL && /^[a-z0-9][a-z0-9-]*$/.test(TOOL));
  assert(TAP && /^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-z0-9][a-z0-9-]*$/.test(TAP));
  const matches = formulaRoutes().filter(r => r.repo === GITHUB_REPOSITORY && String(r.repositoryId) === GITHUB_REPOSITORY_ID &&
    r.event === GITHUB_EVENT_NAME && GITHUB_WORKFLOW_REF === `${r.repo}/.github/workflows/${r.workflow}@refs/heads/main` &&
    r.target === TAP.replace("/", "/homebrew-") && r.path === `Formula/${TOOL}.rb`);
  assert.equal(matches.length, 1);
  return matches[0].path;
}

function checkFile(root: string, path = file) {
  assert(path === file || formulaRoutes().some(r => r.path === path));
  assert(lstatSync(join(root, path.split("/")[0])).isDirectory() && lstatSync(join(root, path)).isFile());
}

export function verifyTap(root: string, bytes: Buffer, expected: string) {
  assert(oid.test(expected));
  const git = tapGit(root);
  checkFile(root);
  assert(readFileSync(join(root, file)).equals(bytes), "Cask changed since audit");
  git("switch", "--detach", expected);
  assert.equal(git("rev-parse", "HEAD").toString().trimEnd(), expected);
  checkFile(root);
  assert(readFileSync(join(root, file)).equals(bytes), "Unexpected cask at audited commit");
}

export function checkoutFormula(root: string, base: string, bytes: Buffer, path: string, mode: "audit-formula" | "smoke-formula") {
  assert(path.startsWith("Formula/") && oid.test(base));
  const git = tapGit(root);
  assert.equal(git("status", "--porcelain").length, 0, "Unexpected changes in the tap");
  if (git("rev-parse", "--is-shallow-repository").toString().trim() === "true") git("fetch", "--depth=1", "origin", base);
  git("switch", "--detach", base);
  assert.equal(git("rev-parse", "HEAD").toString().trim(), base);
  checkFile(root, path);
  if (mode === "audit-formula") writeFileSync(join(root, path), bytes);
  assert.deepEqual(readFileSync(join(root, path)), bytes);
}

export function apply(root: string, base: string, bytes: Buffer, stage: boolean, git = tapGit(root)) {
  assert.equal(git("rev-parse", "HEAD").toString().trimEnd(), base, "Tap changed since preparation");
  checkFile(root);
  writeFileSync(join(root, file), bytes);
  if (stage) {
    git("add", "--", file);
    git("diff", "--cached", "--check");
    assert.equal(git("diff", "--cached", "--name-only").toString(), `${file}\n`);
    assert.deepEqual(git("show", `:${file}`), bytes);
  }
}

export function readback(commit: unknown, pushed: string, base: string, bytes: Buffer) {
  assert(commit && typeof commit === "object");
  assert("parents" in commit && Array.isArray(commit.parents) && commit.parents.length === 1);
  assert("files" in commit && Array.isArray(commit.files) && commit.files.length === 1);
  const blob = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  assert.partialDeepStrictEqual(commit, {
    sha: pushed,
    parents: [{ sha: base }],
    commit: { verification: { verified: true, reason: "valid" } },
    files: [{ filename: file, status: "modified", sha: blob }],
  });
}

if (import.meta.main) {
  const mode = process.argv[2];
  const { VERSION, GITHUB_SHA, GITHUB_OUTPUT, BASE, PROPOSAL, TAP_OID } = process.env;
  if (mode === "check") check(process.env);
  else if (mode === "verify-signed") {
    assert(VERSION && GITHUB_SHA);
    const cwd = mkdtempSync(join(tmpdir(), "signed-"));
    try {
      execFileSync("wax", ["verify", repo, `v${VERSION}`, GITHUB_SHA, "SHA256SUMS", `slopwake-${VERSION}-macos-universal.zip`],
        { cwd, stdio: "inherit", timeout: 300_000 });
      verifySigned("signed", readFileSync(join(cwd, "verified.json"), "utf8"), GITHUB_SHA, VERSION);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  } else if (mode === "prepare") {
    assert(VERSION && GITHUB_SHA && GITHUB_OUTPUT);
    prepare(VERSION, GITHUB_SHA, GITHUB_OUTPUT);
  } else {
    assert(BASE && oid.test(BASE) && PROPOSAL);
    const bytes = Buffer.from(PROPOSAL, "base64");
    assert.equal(bytes.toString("base64"), PROPOSAL);
    if (mode === "audit-formula" || mode === "smoke-formula") {
      const path = formulaPath(process.env);
      const { TAP } = process.env;
      assert(TAP);
      const root = run("brew", "--repository", TAP);
      checkoutFormula(root, BASE, bytes, path, mode);
    } else if (mode === "audit") apply(run("brew", "--repository", "uinaf/tap"), BASE, bytes, false);
    else if (mode === "smoke") {
      assert(TAP_OID);
      verifyTap(run("brew", "--repository", "uinaf/tap"), bytes, TAP_OID);
    } else if (mode === "stage") {
      assert(isLatest(`v${VERSION}`), "Release is no longer latest");
      apply(tap, BASE, bytes, true);
    } else {
      assert(mode === "readback" && TAP_OID && oid.test(TAP_OID));
      readback(JSON.parse(run("gh", "api", `repos/uinaf/${tap}/commits/${TAP_OID}`)), TAP_OID, BASE, bytes);
    }
  }
}
