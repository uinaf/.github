import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "./inspect-release.ts";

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
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "bloodletter.ts"), ...args], {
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

  mkdirSync(join(cwd, "payload"));
  writeFileSync(join(cwd, "payload/package.tgz"), "changed");
  check(["inspect-npm"], {
    ...source,
    GITHUB_REPOSITORY: "uinaf/oxlint-config",
    GITHUB_SHA: "0f6fc2aa83cecd4b1d1a6c3ce3db5698236fd1dc",
    SIGNER_SHA: "ccaee61801d221d986b444e560c872f435d8fe83",
    PREVIOUS: "v2.0.0",
    VERSION: "3.0.0",
    DIGEST: "1cde23a3cadcbe561cfed8e5b607d4629210f95442b0856ef2e0fd50a8b3ded623b8f18f035610ca2a86a7378333f36630206d1632cc5cc37a02eecc2885babd",
  }, false);
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
