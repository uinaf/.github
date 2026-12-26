import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { smoke } from "./package.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { plan } from "./plan.ts";
import { checkStatement, digest, publication, verifyArchive } from "./publish.ts";

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "release-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const repo = "example/library";
const name = "@example/library";
const candidate = { PREVIOUS: "v1.0.0", VERSION: "1.0.1", DIGEST: "ab".repeat(64) };

test("plan from protected history even when main advances", async (t) => {
  const dir = scratch(t);
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.org",
        "-c",
        "commit.gpgSign=false",
        "-c",
        "tag.gpgSign=false",
        ...args,
      ],
      { cwd: dir, encoding: "utf8" },
    ).trim();
  function commit(message: string) {
    git("commit", "--allow-empty", "-m", message);
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    return git("rev-parse", "HEAD");
  }
  git("init", "-b", "main");
  commit("feat: first release");
  git("tag", "v1.0.0");
  const docs = commit("docs: explain setup");
  const fix = commit("fix: correct behavior");
  const feature = commit("feat: add function");
  const breaking = commit("feat!: remove function\n\nBREAKING CHANGE: removed function");
  const next = (sha: string) => plan(dir, repo, "v1.0.0", sha);
  assert.equal(await next(docs), undefined);
  const patch = await next(fix);
  assert.equal(patch?.version, "1.0.1");
  assert.match(patch.notes, /correct behavior/);
  assert.equal((await next(feature))?.version, "1.1.0");
  assert.equal((await next(breaking))?.version, "2.0.0");
  git("tag", "v2.0.0");
  await assert.rejects(next(fix), /Reconcile/);
  assert.equal(await plan(dir, repo, "v2.0.0", fix), undefined);
  await assert.rejects(plan(dir, repo, "main", fix), /stable tag/);
});

test("only publish missing versions from the expected baseline", () => {
  const registry = (latest: string, versions = {}) => ({ "dist-tags": { latest }, versions });
  const integrity = "sha512-" + Buffer.from(candidate.DIGEST, "hex").toString("base64");
  const versions = { "1.0.1": { dist: { integrity } } };
  assert.equal(publication(registry("1.0.0"), candidate), "publish");
  assert.equal(publication(registry("1.0.1", versions), candidate), "complete");
  assert.throws(() => publication(registry("1.0.2"), candidate), /baseline/);
  assert.throws(() => publication(registry("1.0.2", versions), candidate), /latest/);
  assert.throws(() => publication(registry("1.0.1", versions), { ...candidate, DIGEST: "ff" }), /mismatch/);
  assert.throws(() => publication({}, candidate));
  for (const VERSION of ["1.0.0", "0.99.99", "01.2.3", "1.0.1-beta", "9007199254740992.0.0"]) {
    assert.throws(() => publication(registry("1.0.0"), { ...candidate, VERSION }));
  }
  assert.equal(
    publication(registry("1.9.9"), { ...candidate, PREVIOUS: "v1.9.9", VERSION: "1.10.0" }),
    "publish",
  );
});

test("writers load without installed dependencies", (t) => {
  const dir = scratch(t);
  const script = new URL("./publish.ts", import.meta.url);
  copyFileSync(script, join(dir, "publish.ts"));
  execFileSync(process.execPath, ["--input-type=module", "-e", "await import('./publish.ts')"], { cwd: dir });
});

test("check the tested bytes, package identity and registry before publishing", (t) => {
  const dir = scratch(t);
  const archive = join(dir, "package.tgz");
  const publishConfig = { access: "public" };
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version: "1.0.1", publishConfig }));
  execFileSync("npm", ["pack", "--ignore-scripts", "--silent"], { cwd: dir });
  const path = join(dir, "example-library-1.0.1.tgz");
  const release = { ...candidate, DIGEST: digest(path) };
  verifyArchive(path, name, release);
  assert.throws(() => verifyArchive(path, "@example/other", release));
  assert.throws(() => verifyArchive(path, name, { ...release, VERSION: "2.0.0" }));
  writeFileSync(archive, "changed");
  assert.throws(() => verifyArchive(archive, name, release), /Artifact changed/);
});

test("import the installed ESM root and explicit subpaths from the consumer", async (t) => {
  for (const exports of [
    "./index.mjs",
    { import: "./index.mjs" },
    { ".": { import: "./index.mjs" }, "./package.json": "./package.json" },
  ]) {
    const dir = scratch(t);
    const root = join(dir, "node_modules", name);
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ name, exports }));
    await assert.rejects(smoke(dir, name, exports), /Cannot find module/);
    writeFileSync(join(root, "index.mjs"), "export default true;");
    await smoke(dir, name, exports);
  }
});

test("bind npm provenance to the caller workflow, commit and archive", () => {
  const workflow = {
    repository: `https://github.com/${repo}`,
    ref: "refs/heads/main",
    path: ".github/workflows/release.yml",
  };
  const buildDefinition = {
    externalParameters: { workflow },
    resolvedDependencies: [{ digest: { gitCommit: "source" } }],
  };
  const subject = [{ digest: { sha512: candidate.DIGEST } }];
  const data = { subject, predicate: { buildDefinition } };
  checkStatement(data, repo, "source", candidate.DIGEST);
  assert.throws(() => checkStatement(data, repo, "different", candidate.DIGEST));
  assert.throws(() => checkStatement(data, "example/other", "source", candidate.DIGEST));
  assert.throws(() => checkStatement(data, repo, "source", "other"));
});
