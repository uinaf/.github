import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repo = "uinaf/bloodletter";
const version = "0.1.0";
const commit = "9091eb69bcd57d63350b3f841f5c081aadb8b223";
const archive = `bloodletter-${version}-linux-x64.tar.gz`;
const digest = "945c4d162dd70df7f4f9665fde43a42f1c7289d1e93d0af73ec0c24d69f7c6ac";

export function verifyArchive(bytes: Buffer) {
  assert.equal(createHash("sha256").update(bytes).digest("hex"), digest, "Unexpected bloodletter archive");
}

if (import.meta.main) {
  const cwd = mkdtempSync(join(tmpdir(), "bloodletter-"));
  function run(program: string, ...args: string[]) {
    execFileSync(program, args, { cwd, timeout: 90_000, stdio: "inherit" });
  }
  try {
    const plan = process.env.VERIFIED_PLAN;
    assert(plan, "Missing verified plan");
    writeFileSync(join(cwd, "verified.json"), plan);
    run("gh", "release", "download", `v${version}`, "-R", repo, "--pattern", archive);
    verifyArchive(readFileSync(join(cwd, archive)));
    run("gh", "release", "verify-asset", `v${version}`, archive, "-R", repo);
    run("gh", "attestation", "verify", archive, "-R", repo, "--source-digest", commit,
      "--source-ref", "refs/heads/main", "--signer-workflow", `${repo}/.github/workflows/release.yml`);
    run("tar", "-xzf", archive, "bloodletter");
    run("./bloodletter", "inspect");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
