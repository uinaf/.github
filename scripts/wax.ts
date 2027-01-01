import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repo = "uinaf/wax";
const version = "1.5.0";
const commit = "de137f2f2a50afbaf97555a62086f4d6a35be068";
const archive = `wax-${version}-linux-x64.tar.gz`;
const digest = "f595c59148cf63b6b94a1e4d59364b562b2f324375d216693c379937adc0c469";
const reviewPolicy = "sha256:8c2553360ad27fe3036e54ff67e1184a173cd4ad5e6bc78fac9e3e0f6934246d";

export function formulaReviewArgs(mode: string, event: string | undefined) {
  assert.equal(event, "workflow_dispatch");
  return ["formula", mode === "reject-peer" ? "stage" : mode, reviewPolicy];
}

export function verifyArchive(bytes: Buffer) {
  assert.equal(createHash("sha256").update(bytes).digest("hex"), digest, "Unexpected wax archive");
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
  run("tar", "-xzf", archive, "wax");
}

export function containerArgs(env: NodeJS.ProcessEnv) {
  const { GITHUB_REPOSITORY_OWNER: owner, PACKAGE: name, DIGEST, TAGS, PLATFORM } = env;
  assert(owner && name && DIGEST && TAGS);
  if (env.ARTIFACT_TYPE) {
    assert(!PLATFORM, "Choose either a platform or an artifact type");
    assert.match(env.ARTIFACT_TYPE, /^application\/[a-z0-9][a-z0-9.+_-]*$/i);
  } else {
    assert.match(PLATFORM ?? "", /^linux\/(arm64|amd64)$/);
  }
  const tags = TAGS.replace(/\r?\n$/, "").split(/\r?\n/);
  assert(tags.every(tag => tag.length > 0), "Missing container tag");
  return ["inspect-ghcr", `${owner.toLowerCase()}/${name}`, DIGEST, ...tags];
}

function inspectImage(ref: string, field: "Image" | "Manifest") {
  return execFileSync("docker", ["buildx", "imagetools", "inspect", ref, "--format", `{{json .${field}}}`],
    { encoding: "utf8", timeout: 60_000 });
}

function rawManifest(ref: string) {
  return execFileSync("docker", ["buildx", "imagetools", "inspect", ref, "--raw"], { timeout: 60_000 });
}

export function verifyArtifactTags(args: string[], type: string, read = rawManifest) {
  const [, name, digest, ...tags] = args;
  assert(tags.length > 0, "Missing artifact tag");
  for (const tag of tags) {
    const ref = `ghcr.io/${name}:${tag}`;
    const raw = read(ref);
    assert.equal(`sha256:${createHash("sha256").update(raw).digest("hex")}`, digest, `Registry digest mismatch for ${ref}`);
    const manifest = JSON.parse(raw.toString("utf8"));
    assert.equal(manifest.schemaVersion, 2);
    assert.equal(manifest.mediaType, "application/vnd.oci.image.manifest.v1+json");
    assert.equal(manifest.artifactType, type, `Wrong artifact type for ${ref}`);
    const config = manifest.config;
    assert.equal(config?.mediaType, "application/vnd.oci.empty.v1+json", `Expected an empty OCI config for ${ref}`);
    assert.equal(config.size, 2);
    assert.equal(config.digest, `sha256:${createHash("sha256").update("{}").digest("hex")}`);
    if (config.data !== undefined) assert.equal(config.data, Buffer.from("{}").toString("base64"));
    assert(Array.isArray(manifest.layers) && manifest.layers.length > 0, `Missing artifact layers for ${ref}`);
  }
}

export function verifyTags(args: string[], read = inspectImage) {
  const [, name, digest, ...tags] = args;
  for (const tag of tags) {
    const ref = `ghcr.io/${name}:${tag}`;
    assert.equal(JSON.parse(read(ref, "Manifest")).digest, digest, `Registry digest mismatch for ${ref}`);
  }
}

export function verifyPlatform(image: string, platform: string, read = inspectImage) {
  const configs = JSON.parse(read(image, "Image"));
  const config = configs[platform] ?? (platform === "linux/arm64" ? configs["linux/arm64/v8"] : undefined) ?? configs;
  assert.equal(`${config.os}/${config.architecture}`, platform, "Wrong image platform");
}

// An older runner must fail rather than silently skip the command handlers.
assert.equal(typeof import.meta.main, "boolean", "Node must support import.meta.main");
if (import.meta.main && process.argv[2] === "install-preview") {
  assert(process.env.RUNNER_TEMP);
  const cwd = mkdtempSync(join(process.env.RUNNER_TEMP, "preview-"));
  try {
    install(cwd);
    renameSync(join(cwd, archive), join(process.env.RUNNER_TEMP, "wax-preview.tar.gz"));
    renameSync(join(cwd, "wax"), join(process.env.RUNNER_TEMP, "wax-preview"));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
} else if (import.meta.main) {
  const container = process.argv[2] === "inspect-ghcr" ? containerArgs(process.env) : undefined;
  const tap = process.argv[2] === "formula" || process.argv[2] === "cask";
  const cwd = mkdtempSync(join(tmpdir(), "wax-"));
  try {
    if (!tap) install(cwd);
    if (container) {
      execFileSync(join(cwd, "wax"), container, { stdio: "inherit", timeout: 360_000 });
      if (process.env.ARTIFACT_TYPE) {
        verifyArtifactTags(container, process.env.ARTIFACT_TYPE);
      } else {
        verifyPlatform(`ghcr.io/${container[1]}@${container[2]}`, process.env.PLATFORM ?? "");
        verifyTags(container);
      }
    } else if (tap) {
      assert.equal(process.argv.length, 4);
      const { POLICY, BINDING } = process.env;
      // Only an isolated tap review has no binding.
      assert(BINDING || (process.argv[2] === "formula" && process.env.GITHUB_WORKFLOW_REF?.includes("/formula.yml@")),
        "Pass the binding output of plan-track to this workflow");
      if (BINDING) {
        assert(POLICY);
        for (const file of ["notes.md", "binding.json"]) copyFileSync(join("payload", file), file);
        execFileSync("wax", [process.argv[2], process.argv[3], POLICY, BINDING], { stdio: "inherit", timeout: 480_000 });
      } else if (process.argv[3] === "reject-peer") {
        const remote = execFileSync("git", ["-C", "homebrew-tap", "remote", "get-url", "origin"], { encoding: "utf8" }).trim();
        assert.notEqual(remote.replace(/\.git$/, ""), `https://github.com/${process.env.GITHUB_REPOSITORY}`);
        const args = formulaReviewArgs(process.argv[3], process.env.GITHUB_EVENT_NAME);
        const result = spawnSync("wax", args, { encoding: "utf8", timeout: 480_000 });
        assert.equal(result.status, 1, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), { state: "conflict" });
        assert.equal(execFileSync("git", ["-C", "homebrew-tap", "status", "--porcelain"]).length, 0);
        console.log(`Wax rejected ${remote} without staging changes`);
      } else {
        const args = formulaReviewArgs(process.argv[3], process.env.GITHUB_EVENT_NAME);
        execFileSync("wax", args, { stdio: "inherit", timeout: 480_000 });
      }
    } else if (["inspect-npm", "decide-npm", "reserve-npm", "finalize-npm"].includes(process.argv[2])) {
      const [command, ...pins] = process.argv.slice(2);
      if (!pins.length && (command === "inspect-npm" || command === "decide-npm")) {
        // Historical checks have no reservation, including on older Wax releases.
        const env = { ...process.env };
        delete env.RESERVED_ATTEMPT;
        execFileSync(join(cwd, "wax"), [command], { stdio: "inherit", env });
      } else {
        assert.equal(pins.length, 2, "Expected npm policy and binding digests");
        execFileSync(join(cwd, "wax"), [command, ...pins], { stdio: "inherit" });
      }
    } else {
      assert.equal(process.argv.length, 2);
      const { GITHUB_REPOSITORY, GITHUB_SHA, TAG, CHECKSUMS, ARCHIVES, VERIFIED_PLAN } = process.env;
      assert(GITHUB_REPOSITORY && GITHUB_SHA && TAG && VERIFIED_PLAN);
      const run = (...args: string[]) => execFileSync("./wax", args,
        { cwd, timeout: 300_000, stdio: "inherit" });
      if (GITHUB_REPOSITORY === "uinaf/.github") {
        assert(!CHECKSUMS && !ARCHIVES && process.env.WORKFLOW_NOTES);
        copyFileSync(process.env.WORKFLOW_NOTES, join(cwd, "notes.md"));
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
