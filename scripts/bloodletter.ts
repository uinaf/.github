import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repo = "uinaf/bloodletter";
const version = "0.9.0";
const commit = "87a39825effe3026ea633a1139b3b59d42ddcc6d";
const archive = `bloodletter-${version}-linux-x64.tar.gz`;
const digest = "329bf62ec76caaf97520dc538c5180a3d9f4fe1a2e05ac66993b94d72b5d852a";

export function verifyArchive(bytes: Buffer) {
  assert.equal(createHash("sha256").update(bytes).digest("hex"), digest, "Unexpected bloodletter archive");
}

export function comparePlans(actual: string, expected: string) {
  function ordered(text: string) {
    const plan: unknown = JSON.parse(text);
    assert(plan && typeof plan === "object" && "assets" in plan && Array.isArray(plan.assets));
    for (const asset of plan.assets) assert(typeof asset?.name === "string");
    plan.assets.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return plan;
  }
  assert.deepEqual(ordered(actual), ordered(expected));
}

export function install(cwd: string) {
  function run(program: string, ...args: string[]) {
    execFileSync(program, args, { cwd, timeout: 90_000, stdio: "inherit" });
  }
  run("gh", "release", "download", `v${version}`, "-R", repo, "--pattern", archive);
  verifyArchive(readFileSync(join(cwd, archive)));
  run("gh", "release", "verify-asset", `v${version}`, archive, "-R", repo);
  run("gh", "attestation", "verify", archive, "-R", repo, "--source-digest", commit,
    "--source-ref", "refs/heads/main", "--signer-workflow", `${repo}/.github/workflows/release.yml`);
  run("tar", "-xzf", archive, "bloodletter");
}

export function containerArgs(env: NodeJS.ProcessEnv) {
  const { GITHUB_REPOSITORY_OWNER: owner, PACKAGE: name, DIGEST, TAGS } = env;
  assert(owner && name && DIGEST && TAGS);
  const tags = TAGS.replace(/\r?\n$/, "").split(/\r?\n/);
  assert(tags.every(tag => tag.length > 0), "Missing container tag");
  return ["inspect-ghcr", `${owner}/${name}`, DIGEST, ...tags];
}

export function verifyPlatform(image: string, platform: string, read = (ref: string) =>
  execFileSync("docker", ["buildx", "imagetools", "inspect", ref, "--format", "{{json .Image}}"],
    { encoding: "utf8", timeout: 90_000 })) {
  assert.match(platform, /^linux\/(arm64|amd64)$/);
  const configs = JSON.parse(read(image));
  const config = configs[platform] ?? configs;
  assert.equal(`${config.os}/${config.architecture}`, platform, "Wrong image platform");
}

if (import.meta.main) {
  const cwd = mkdtempSync(join(tmpdir(), "bloodletter-"));
  try {
    install(cwd);
    if (process.argv[2] === "inspect-ghcr") {
      const args = containerArgs(process.env);
      execFileSync(join(cwd, "bloodletter"), args, { stdio: "inherit", timeout: 360_000 });
      verifyPlatform(`ghcr.io/${args[1]}@${args[2]}`, process.env.PLATFORM ?? "");
    } else if (process.argv[2] === "inspect-npm") {
      execFileSync(join(cwd, "bloodletter"), ["inspect-npm"], { stdio: "inherit" });
    } else {
      assert.equal(process.argv.length, 2);
      const { GITHUB_REPOSITORY, GITHUB_SHA, TAG, CHECKSUMS, ARCHIVES, VERIFIED_PLAN } = process.env;
      assert(GITHUB_REPOSITORY && GITHUB_SHA && TAG && VERIFIED_PLAN);
      const run = (...args: string[]) => execFileSync("./bloodletter", args,
        { cwd, timeout: 300_000, stdio: "inherit" });
      if (GITHUB_REPOSITORY === "uinaf/.github") {
        assert(!CHECKSUMS && !ARCHIVES);
        run("prepare-workflow", GITHUB_REPOSITORY, TAG, GITHUB_SHA);
        run("inspect");
      } else {
        assert(CHECKSUMS && ARCHIVES);
        run("verify", GITHUB_REPOSITORY, TAG, GITHUB_SHA, CHECKSUMS, ARCHIVES);
      }
      comparePlans(readFileSync(join(cwd, "verified.json"), "utf8"), VERIFIED_PLAN);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
