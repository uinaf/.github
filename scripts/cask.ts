import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { comparePlans } from "./wax.ts";
import { readOwner, trackPolicy } from "../release/track-policy.ts";

const oid = /^[a-f0-9]{40}$/;

function run(program: string, ...args: string[]) {
  return execFileSync(program, args, { encoding: "utf8", timeout: 60_000 }).trimEnd();
}

export function check(env: NodeJS.ProcessEnv) {
  caskRoute(env);
  assert.equal(env.GITHUB_REF, "refs/heads/main");
  assert.match(env.GITHUB_SHA ?? "", oid);
  assert.match(env.VERSION ?? "", /^\d+\.\d+\.\d+$/);
  assert.match(env.ARTIFACT_ID ?? "", /^[1-9]\d*$/);
}

export function signedZip(dir: string) {
  const zips = readdirSync(dir).filter(name => /^[\w][\w.-]*\.zip$/.test(name));
  assert.equal(zips.length, 1, "Expected one signed ZIP");
  return zips[0];
}

export function verifySigned(dir: string, plan: string, repo: string, sha: string, version: string) {
  const names = ["SHA256SUMS", signedZip(dir)].sort();
  assert.deepEqual(readdirSync(dir).sort(), names);
  const assets = names.map((name) => {
    const path = join(dir, name);
    assert(lstatSync(path).isFile());
    return { name, digest: `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}` };
  });
  comparePlans(plan, JSON.stringify({ repo, sha, tag: `v${version}`, assets }));
}

function tapGit(root: string) {
  return (...args: string[]) => execFileSync("git", ["-C", root, ...args], { timeout: 60_000 });
}

type Route = { repo: string; repositoryId: number; target: string; path: string; event: string; workflow: string };
function routes(operation: "formula" | "cask") {
  if (process.env.EXPECTED_POLICY && process.env.GITHUB_REPOSITORY_OWNER !== "uinaf" && process.env.GITHUB_EVENT_NAME === "push") {
    const { bytes } = trackPolicy(process.env, readOwner);
    return (JSON.parse(bytes.toString()).grants as (Route & { operation: string })[]).filter(g => g.operation === operation);
  }
  const { grants } = JSON.parse(readFileSync(new URL("../release/authority.json", import.meta.url), "utf8"));
  const reviews = JSON.parse(readFileSync(new URL("../release/formula-reviews.json", import.meta.url), "utf8"));
  const found: Route[] = grants.filter((g: { operation: string }) => g.operation === operation);
  if (operation === "cask") return found;
  for (const { target, targetId, path } of reviews) {
    found.push({ repo: target, repositoryId: targetId, target, path, event: "workflow_dispatch", workflow: "formula.yml" });
  }
  return found;
}

export function caskRoute(env: NodeJS.ProcessEnv) {
  const { GITHUB_REPOSITORY, GITHUB_REPOSITORY_ID, GITHUB_EVENT_NAME, GITHUB_WORKFLOW_REF } = env;
  const matches = routes("cask").filter(r => r.repo === GITHUB_REPOSITORY && String(r.repositoryId) === GITHUB_REPOSITORY_ID &&
    r.event === "push" && r.event === GITHUB_EVENT_NAME &&
    GITHUB_WORKFLOW_REF === `${r.repo}/.github/workflows/${r.workflow}@refs/heads/main` &&
    r.target === `${r.repo.split("/")[0]}/homebrew-tap` && r.path === `Casks/${r.repo.split("/")[1]}.rb`);
  assert.equal(matches.length, 1, "No cask grant for this caller");
  return { tap: matches[0].target.replace("/homebrew-", "/"), file: matches[0].path };
}

export function installedApp(cask: string) {
  const apps = [...cask.matchAll(/^  app "([^"\\#]+\.app)"$/gm)];
  assert.equal(apps.length, 1, "Expected one app in the cask");
  return `/Applications/${basename(apps[0][1])}`;
}

export function formulaPath(env: NodeJS.ProcessEnv) {
  const { TOOL, TAP, GITHUB_REPOSITORY, GITHUB_REPOSITORY_ID, GITHUB_EVENT_NAME, GITHUB_WORKFLOW_REF } = env;
  assert(TOOL && /^[a-z0-9][a-z0-9-]*$/.test(TOOL));
  assert(TAP && /^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-z0-9][a-z0-9-]*$/.test(TAP));
  const matches = routes("formula").filter(r => r.repo === GITHUB_REPOSITORY && String(r.repositoryId) === GITHUB_REPOSITORY_ID &&
    r.event === GITHUB_EVENT_NAME && GITHUB_WORKFLOW_REF === `${r.repo}/.github/workflows/${r.workflow}@refs/heads/main` &&
    r.target === TAP.replace("/", "/homebrew-") && r.path === `Formula/${TOOL}.rb`);
  assert.equal(matches.length, 1);
  return matches[0].path;
}

function checkFile(root: string, path: string) {
  assert(lstatSync(join(root, path.split("/")[0])).isDirectory() && lstatSync(join(root, path)).isFile());
}

export function verifyTap(root: string, file: string, bytes: Buffer, expected: string) {
  assert(oid.test(expected));
  const git = tapGit(root);
  checkFile(root, file);
  assert(readFileSync(join(root, file)).equals(bytes), "Cask changed since audit");
  git("switch", "--detach", expected);
  assert.equal(git("rev-parse", "HEAD").toString().trimEnd(), expected);
  checkFile(root, file);
  assert(readFileSync(join(root, file)).equals(bytes), "Unexpected cask at audited commit");
}

export function checkoutFormula(root: string, base: string, bytes: Buffer, path: string, mode: "audit-formula" | "smoke-formula") {
  assert(routes("formula").some(r => r.path === path) && oid.test(base));
  const git = tapGit(root);
  assert.equal(git("status", "--porcelain").length, 0, "Unexpected changes in the tap");
  if (git("rev-parse", "--is-shallow-repository").toString().trim() === "true") git("fetch", "--depth=1", "origin", base);
  git("switch", "--detach", base);
  assert.equal(git("rev-parse", "HEAD").toString().trim(), base);
  checkFile(root, path);
  if (mode === "audit-formula") writeFileSync(join(root, path), bytes);
  assert.deepEqual(readFileSync(join(root, path)), bytes);
}

export function apply(root: string, file: string, base: string, bytes: Buffer, git = tapGit(root)) {
  assert.equal(git("rev-parse", "HEAD").toString().trimEnd(), base, "Tap changed since preparation");
  checkFile(root, file);
  writeFileSync(join(root, file), bytes);
}

if (import.meta.main) {
  const mode = process.argv[2];
  const { VERSION, GITHUB_REPOSITORY, GITHUB_SHA, GITHUB_OUTPUT, BASE, PROPOSAL, TAP_OID } = process.env;
  if (mode === "check") check(process.env);
  else if (mode === "verify-signed") {
    assert(VERSION && GITHUB_REPOSITORY && GITHUB_SHA);
    const cwd = mkdtempSync(join(tmpdir(), "signed-"));
    try {
      execFileSync("wax", ["verify", GITHUB_REPOSITORY, `v${VERSION}`, GITHUB_SHA, "SHA256SUMS", signedZip("signed")],
        { cwd, stdio: "inherit", timeout: 300_000 });
      verifySigned("signed", readFileSync(join(cwd, "verified.json"), "utf8"), GITHUB_REPOSITORY, GITHUB_SHA, VERSION);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  } else {
    assert(BASE && oid.test(BASE) && PROPOSAL);
    const bytes = Buffer.from(PROPOSAL, "base64");
    assert.equal(bytes.toString("base64"), PROPOSAL);
    if (mode === "audit-formula" || mode === "smoke-formula") {
      const path = formulaPath(process.env);
      const { TAP } = process.env;
      assert(TAP);
      checkoutFormula(run("brew", "--repository", TAP), BASE, bytes, path, mode);
    } else {
      const { tap, file } = caskRoute(process.env);
      const root = run("brew", "--repository", tap);
      if (mode === "audit") apply(root, file, BASE, bytes);
      else {
        assert(mode === "smoke" && TAP_OID && GITHUB_OUTPUT);
        verifyTap(root, file, bytes, TAP_OID);
        appendFileSync(GITHUB_OUTPUT, `app=${installedApp(bytes.toString())}\n`);
      }
    }
  }
}
