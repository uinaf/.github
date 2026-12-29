import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "./inspect-release.ts";
import { comparePlans, install } from "./wax.ts";

const cwd = mkdtempSync(join(tmpdir(), "release-check-"));
const source = {
  ...process.env,
  GITHUB_REF: "refs/heads/main",
  GITHUB_REPOSITORY: "uinaf/bloodletter",
  GITHUB_SHA: "3382944ec7d7a2f517eecbbcd9202e868f679803",
  TAG: "v0.4.1",
  CHECKSUMS: "SHA256SUMS",
  ARCHIVES: "bloodletter-0.4.1-linux-x64.tar.gz\nbloodletter-0.4.1-linux-arm64.tar.gz\n",
};

function check(args: string[], env: NodeJS.ProcessEnv, success: boolean) {
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "wax.ts"), ...args], {
    cwd, env, encoding: "utf8", timeout: 240_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, success ? 0 : 1, result.stderr);
  assert.equal(result.stdout.trim().split("\n").at(-1), JSON.stringify({ state: success ? "complete" : "conflict" }), result.stderr);
}

try {
  let verified: string | undefined;
  const result = inspect(source, undefined, (plan) => { verified = JSON.stringify(plan); });
  assert.deepEqual(result, { state: "complete" });
  assert(verified);
  check([], { ...source, VERIFIED_PLAN: verified }, true);

  const repo = "uinaf/.github";
  const sha = "be695ef95ce7c5ce23e6f9470c0fe7fd0dc1c2a6";
  const tag = "v4.14.0";
  const notes = join(cwd, "notes.md");
  const workflow = {
    ...process.env, GITHUB_REPOSITORY: repo, GITHUB_SHA: sha, TAG: tag,
    WORKFLOW_NOTES: notes,
    VERIFIED_PLAN: JSON.stringify({ repo, sha, tag, assets: [] }),
  };
  writeFileSync(notes, `## [4.14.0](https://github.com/uinaf/.github/compare/v4.13.1...v4.14.0) (2026-12-26)

### Features

* verify npm commands, CSS exports and workspace packages ([be695ef](https://github.com/uinaf/.github/commit/${sha}))
`);
  check([], workflow, true);
  writeFileSync(notes, "changed");
  check([], workflow, false);

  mkdirSync(join(cwd, "payload"));
  install(cwd);
  const payload = join(cwd, "payload");
  execFileSync("gh", ["release", "download", source.TAG, "-R", source.GITHUB_REPOSITORY, "--dir", "input"],
    { cwd: payload, timeout: 60_000 });
  execFileSync("../wax", ["prepare", source.GITHUB_REPOSITORY, source.TAG, source.GITHUB_SHA,
    source.CHECKSUMS, source.ARCHIVES], { cwd: payload, timeout: 30_000 });
  comparePlans(readFileSync(join(payload, "verified.json"), "utf8"), verified);

  const superseded = {
    ...source,
    GITHUB_EVENT_NAME: "push",
    GITHUB_OUTPUT: join(cwd, "decision"),
    GITHUB_REPOSITORY: "uinaf/oxlint-config",
    GITHUB_SHA: "0f6fc2aa83cecd4b1d1a6c3ce3db5698236fd1dc",
    SIGNER_SHA: "ccaee61801d221d986b444e560c872f435d8fe83",
    PREVIOUS: "v2.0.0",
    VERSION: "3.0.0",
    DIGEST: "1cde23a3cadcbe561cfed8e5b607d4629210f95442b0856ef2e0fd50a8b3ded623b8f18f035610ca2a86a7378333f36630206d1632cc5cc37a02eecc2885babd",
  };
  const archive = join(payload, "package.tgz");
  async function download(name: string, version: string, digest: string) {
    const response = await fetch(`https://registry.npmjs.org/@uinaf/${name}/-/${name}-${version}.tgz`,
      { signal: AbortSignal.timeout(60_000) });
    assert(response.ok, `npm archive: ${response.status}`);
    const bytes = await response.bytes();
    assert.equal(createHash("sha512").update(bytes).digest("hex"), digest);
    writeFileSync(archive, bytes);
  }
  await download("oxlint-config", superseded.VERSION, superseded.DIGEST);
  check(["decide-npm"], superseded, false);
  check(["inspect-npm"], superseded, false);

  // Wax requires the current npm dist-tag. Advance this fixture with the canary.
  const npm = {
    ...source,
    GITHUB_EVENT_NAME: "push",
    GITHUB_OUTPUT: join(cwd, "canary-decision"),
    GITHUB_REPOSITORY: "uinaf/wax-canary-npm",
    GITHUB_SHA: "b9338aa33d59f5e83b8a727c88a522c11c7bf82e",
    SIGNER_SHA: "1ee55dc7e11d73c58852c4b95429ba832fc471e7",
    PREVIOUS: "v0.2.0",
    VERSION: "0.3.0",
    DIGEST: "58da686258e2086d066789307ddda2b5a2b8298bc3149eed33423d2c870b76f726718aa59ca4ee7d05faaff5b3c923380ddf16ff2a935a4f4635d35cf3312136",
  };
  await download("wax-canary-npm", npm.VERSION, npm.DIGEST);
  check(["decide-npm"], npm, true);
  assert.equal(readFileSync(npm.GITHUB_OUTPUT, "utf8"), "state=complete\n");
  check(["inspect-npm"], npm, true);
  writeFileSync(archive, "changed");
  check(["inspect-npm"], npm, false);
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
