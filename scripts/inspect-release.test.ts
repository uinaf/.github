import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { inspect } from "./inspect-release.ts";
import { comparePlans, containerArgs, verifyArchive, verifyArtifactTags, verifyPlatform, verifyTags } from "./wax.ts";

test("a failed preview download leaves the runner ready for a retry", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "preview-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = spawnSync(process.execPath, [join(import.meta.dirname, "wax.ts"), "install-preview"], {
      env: { RUNNER_TEMP: dir, PATH: dir }, encoding: "utf8", timeout: 10_000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /gh ENOENT/);
    assert.deepEqual(readdirSync(dir), []);
  }
});

test("an OCI artifact requires the expected manifest bytes and type at every tag", () => {
  const type = "application/vnd.example.archive";
  const empty = {
    mediaType: "application/vnd.oci.empty.v1+json", size: 2,
    digest: `sha256:${createHash("sha256").update("{}").digest("hex")}`, data: "e30=",
  };
  const fixture = {
    schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json", artifactType: type,
    config: empty, layers: [empty],
  };
  const manifest = Buffer.from(JSON.stringify(fixture));
  const hash = (raw: Buffer) => `sha256:${createHash("sha256").update(raw).digest("hex")}`;
  const digest = hash(manifest);
  const env = { GITHUB_REPOSITORY_OWNER: "Example", PACKAGE: "tool", DIGEST: digest, TAGS: "v1\nbuild", ARTIFACT_TYPE: type };
  const args = containerArgs(env);
  for (const invalid of [{ ARTIFACT_TYPE: "" }, { PLATFORM: "linux/arm64" }, { ARTIFACT_TYPE: " " }]) {
    assert.throws(() => containerArgs({ ...env, ...invalid }), assert.AssertionError);
  }
  const reads: string[] = [];
  verifyArtifactTags(args, type, ref => { reads.push(ref); return manifest; });
  assert.deepEqual(reads, ["ghcr.io/example/tool:v1", "ghcr.io/example/tool:build"]);
  assert.throws(() => verifyArtifactTags(args, "application/vnd.example.other", () => manifest), /artifact type/);
  assert.throws(() => verifyArtifactTags(args.slice(0, 3), type, () => manifest), /tag/);
  for (const change of [
    { schemaVersion: 1 }, { mediaType: "application/vnd.oci.image.index.v1+json" },
    { mediaType: undefined }, { artifactType: undefined }, { config: undefined },
    { config: { ...empty, mediaType: "application/vnd.oci.image.config.v1+json" } },
    { config: { ...empty, digest } }, { config: { ...empty, size: 3 } }, { config: { ...empty, data: "AAAA" } },
    { layers: [] }, { layers: undefined },
  ]) {
    const raw = Buffer.from(JSON.stringify({ ...fixture, ...change }));
    assert.throws(() => verifyArtifactTags(args.with(2, hash(raw)), type, () => raw), assert.AssertionError);
  }
  const invalid = Buffer.from("{");
  assert.throws(() => verifyArtifactTags(args.with(2, hash(invalid)), type, () => invalid), SyntaxError);
  for (const moved of reads) {
    assert.throws(() => verifyArtifactTags(args, type, ref =>
      ref === moved ? Buffer.concat([manifest, Buffer.from("\n")]) : manifest), /digest mismatch/);
  }
});

test("a tag moving after the package read blocks the pin", () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const args = ["inspect-ghcr", "example/tool", digest, "1.2.3", "sha-abc"];
  const reads: string[] = [];
  verifyTags(args, (ref, field) => {
    assert.equal(field, "Manifest");
    reads.push(ref);
    return JSON.stringify({ digest });
  });
  assert.deepEqual(reads, ["ghcr.io/example/tool:1.2.3", "ghcr.io/example/tool:sha-abc"]);
  for (const moved of reads) {
    assert.throws(() => verifyTags(args, ref => JSON.stringify({ digest: ref === moved ? "other" : digest })),
      /Registry digest mismatch/);
  }
});

test("check the config for a single manifest or a platform in an image index", () => {
  const image = `ghcr.io/example/tool@sha256:${"a".repeat(64)}`;
  const arm = { os: "linux", architecture: "arm64" };
  for (const config of [arm, { "linux/arm64": arm }, { "linux/arm64/v8": arm }]) {
    verifyPlatform(image, "linux/arm64", ref => {
      assert.equal(ref, image);
      return JSON.stringify(config);
    });
  }
  for (const config of [{}, { "linux/amd64": arm }, { "linux/arm64/v9": arm }, { "linux/arm64": { ...arm, architecture: "amd64" } }]) {
    assert.throws(() => verifyPlatform(image, "linux/arm64", () => JSON.stringify(config)), /Wrong image platform/);
  }
});

test("container inspection preserves tag boundaries and requires every named tag", () => {
  const env = { GITHUB_REPOSITORY_OWNER: "Example", PACKAGE: "tool", PLATFORM: "linux/arm64",
    DIGEST: `sha256:${"a".repeat(64)}`, TAGS: "1.2.3\r\nsha-abc\r\n" };
  assert.throws(() => containerArgs({ ...env, PLATFORM: "darwin/arm64" }), assert.AssertionError);
  assert.deepEqual(containerArgs(env), ["inspect-ghcr", "example/tool", env.DIGEST, "1.2.3", "sha-abc"]);
  assert.deepEqual(containerArgs({ ...env, ARTIFACT_TYPE: "" }), containerArgs(env));
  for (const TAGS of ["", "\n", "1.2.3\n\n", "\nsha-abc"]) {
    assert.throws(() => containerArgs({ ...env, TAGS }), assert.AssertionError);
  }
  assert.throws(() => containerArgs({ ...env, DIGEST: "" }), assert.AssertionError);
});

test("independent plans may reorder assets but must agree on source, names and digests", () => {
  const assets = [{ name: "a", digest: "one" }, { name: "b", digest: "two" }];
  const expected = JSON.stringify({ sha: "source", assets });
  const reversed = JSON.stringify({ sha: "source", assets: assets.toReversed() });
  comparePlans(reversed, expected);
  for (const field of ["source", "one", "a"]) {
    assert.throws(() => comparePlans(reversed.replace(`"${field}"`, '"changed"'), expected), assert.AssertionError);
  }
  assert.throws(() => comparePlans(JSON.stringify({ sha: "source", assets: [...assets, assets[0]] }), expected), assert.AssertionError);
});

const sha = "a".repeat(40);
const env = {
  GITHUB_REPOSITORY: "demo/tool",
  GITHUB_SHA: sha,
  TAG: "v1.0.0",
  CHECKSUMS: "SHA256SUMS",
  ARCHIVES: "linux.tar.gz\nmac.tar.gz\n",
};
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

test("only the shared workflows release an empty set with the original notes and signed commit", (t) => {
  const repo = "uinaf/.github";
  const dir = mkdtempSync(join(tmpdir(), "workflow-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const notes = join(dir, "notes.md");
  const release = { immutable: true, assets: [] as { name: string }[], body: "Release notes\n" };
  writeFileSync(notes, release.body);
  const source = { uri: `pkg:github/${repo}@v1.0.0`, digest: { sha1: sha } };
  const subject = [source];
  const tag = { sha };
  const input = { GITHUB_REPOSITORY: repo, GITHUB_SHA: sha, TAG: env.TAG, WORKFLOW_NOTES: notes };
  function run(...args: string[]) {
    if (args[1] === `repos/${repo}/releases/tags/v1.0.0`) return JSON.stringify(release);
    if (args[1] === `repos/${repo}/commits/tags/v1.0.0`) return JSON.stringify(tag);
    if (args[1] === "verify") return JSON.stringify({ verificationResult: { statement: { subject } } });
    throw new Error("Unexpected request");
  }
  assert.equal(inspect(input, run).state, "complete");
  assert.equal(inspect({ ...input, GITHUB_REPOSITORY: "demo/tool" }, run).state, "conflict");
  assert.equal(inspect({ ...input, WORKFLOW_NOTES: "" }, run).state, "conflict");
  assert.equal(inspect({ ...input, CHECKSUMS: "SHA256SUMS", ARCHIVES: "app.zip" }, run).state, "conflict");
  release.immutable = false;
  assert.equal(inspect(input, run).state, "conflict");
  release.immutable = true;
  tag.sha = "b".repeat(40);
  assert.equal(inspect(input, run).state, "conflict");
  tag.sha = sha;
  subject.push(source);
  assert.equal(inspect(input, run).state, "conflict");
  subject.pop();
  source.digest.sha1 = "b".repeat(40);
  assert.equal(inspect(input, run).state, "conflict");
  source.digest.sha1 = sha;
  release.assets.push({ name: "extra" });
  assert.equal(inspect(input, run).state, "conflict");
  release.assets.pop();
  release.body += "changed";
  assert.equal(inspect(input, run).state, "conflict");
});

function fixture(checksums = `${hash("mac")}  mac.tar.gz\n${hash("linux")}  linux.tar.gz\n`) {
  const files: Record<string, string> = {
    "linux.tar.gz": "linux",
    "mac.tar.gz": "mac",
    SHA256SUMS: checksums,
  };
  const assets = Object.keys(files).map((name) => ({ name }));
  const release = { immutable: true, assets };
  const commit = { sha };
  const source = { uri: "pkg:github/demo/tool@v1.0.0", digest: { sha1: sha } };
  const subject = [source, ...assets.map(({ name }) => ({ name, digest: { sha256: hash(files[name]) } }))];
  const verified: string[][] = [];
  function run(...args: string[]) {
    switch (args.slice(0, 2).join(" ")) {
      case "api repos/demo/tool/releases/tags/v1.0.0":
        return JSON.stringify(release);
      case "api repos/demo/tool/commits/tags/v1.0.0":
        return JSON.stringify(commit);
      case "release verify":
        return JSON.stringify({ verificationResult: { statement: { subject } } });
      case "release download":
        for (const [name, bytes] of Object.entries(files))
          writeFileSync(join(args[args.length - 1], name), bytes);
        return "";
      case "attestation verify":
        verified.push(args.slice(2));
        return "";
      default:
        throw new Error("Unexpected gh operation");
    }
  }
  return { files, release, commit, source, verified, run };
}

test("checks every archive against the caller's workflow, ref and commit", () => {
  const f = fixture();
  assert.deepEqual(inspect(env, f.run), { state: "complete" });
  assert.deepEqual(
    f.verified.map(([path]) => path.split("/").at(-1)),
    ["linux.tar.gz", "mac.tar.gz"],
  );
  for (const [, ...args] of f.verified)
    assert.deepEqual(args, [
      "--repo",
      "demo/tool",
      "--signer-workflow",
      "demo/tool/.github/workflows/release.yml",
      "--source-ref",
      "refs/heads/main",
      "--source-digest",
      sha,
    ]);
});

test("passes only fully verified bytes to the second inspector", () => {
  const f = fixture();
  const plans: unknown[] = [];
  const record = (plan: unknown) => plans.push(plan);
  assert.equal(inspect(env, f.run, record).state, "complete");
  assert.deepEqual(plans, [{
    repo: env.GITHUB_REPOSITORY, tag: env.TAG, sha,
    assets: Object.keys(f.files).sort().map((name) => ({ name, digest: `sha256:${hash(f.files[name])}` })),
  }]);
  const failed = inspect(env, (...args) => {
    if (args[0] === "attestation") throw new Error("unavailable");
    return f.run(...args);
  }, record);
  assert.equal(failed.state, "unresolved");
  assert.equal(plans.length, 1);
  assert.throws(() => verifyArchive(Buffer.from("wrong download")), /Unexpected wax archive/);
});

const conflicts: Record<string, (f: ReturnType<typeof fixture>) => void> = {
  "mutable release": (f) => {
    f.release.immutable = false;
  },
  "missing archive": (f) => {
    f.release.assets.shift();
  },
  "extra asset": (f) => {
    f.release.assets.push({ name: "other" });
  },
  "wrong tag target": (f) => {
    f.commit.sha = "b".repeat(40);
  },
  "wrong signed source": (f) => {
    f.source.digest.sha1 = "b".repeat(40);
  },
  "changed download": (f) => {
    f.files["mac.tar.gz"] += "x";
  },
};
for (const [name, mutate] of Object.entries(conflicts))
  test(name, () => {
    const f = fixture();
    mutate(f);
    assert.equal(inspect(env, f.run).state, "conflict");
  });

test("rejects a signed checksum file that omits an archive", () => {
  assert.equal(inspect(env, fixture(`${hash("mac")}  mac.tar.gz\n`).run).state, "conflict");
});

test("rejects paths, duplicate names and flags before calling gh", () => {
  for (const ARCHIVES of ["../other", "one\none", "SHA256SUMS", "--help"]) {
    assert.equal(
      inspect({ ...env, ARCHIVES }, () => {
        throw new Error("gh called");
      }).state,
      "conflict",
    );
  }
});

const missingTag = `no attestations for tag v1.0.0 (sha1:${sha})`;
const missingRelease = "no attestations found for release v1.0.0 in tool";

function fakeTime(t: TestContext) {
  const waits: number[] = [];
  t.mock.method(Atomics, "wait", (_array: Int32Array, _index: number, _value: number, ms: number) => {
    waits.push(ms);
    if (waits.length > 5) throw new Error("Exceeded retry budget");
    return "timed-out";
  });
  return waits;
}

function rejected(stderr: string, status = 1) {
  return Object.assign(new Error("verification failed"), { status, stderr: `${stderr}\n` });
}

test("only release verification repeats while evidence appears", (t) => {
  const waits = fakeTime(t);
  const f = fixture();
  const calls: string[] = [];
  const errors = [rejected(missingTag), rejected(missingRelease)];
  const result = inspect(env, (...args) => {
    calls.push(args[0] === "api" ? "api" : args.slice(0, 2).join(" "));
    if (args[0] === "release" && args[1] === "verify" && errors.length) throw errors.shift();
    return f.run(...args);
  });
  assert.deepEqual(result, { state: "complete" });
  assert.deepEqual(waits, [2000, 4000]);
  assert.deepEqual(calls, [
    "api", "api", "release verify", "release verify", "release verify",
    "release download", "attestation verify", "attestation verify",
  ]);
});

test("missing release evidence stays unverified after 60 seconds of backoff", (t) => {
  const waits = fakeTime(t);
  const f = fixture();
  let attempts = 0;
  const result = inspect(env, (...args) => {
    if (args[0] === "release" && args[1] === "verify") {
      attempts++;
      throw rejected(missingRelease);
    }
    return f.run(...args);
  });
  assert.deepEqual(result, { state: "unverified", reason: "verification failed" });
  assert.deepEqual(waits, [2000, 4000, 8000, 16000, 30000]);
  assert.equal(attempts, 6);
});

test("permanent failures and archive verification never retry", (t) => {
  const waits = fakeTime(t);
  for (const [command, message] of [
    ["release", "invalid signature"],
    ["release", `${missingTag}\ninvalid signature`],
    ["release", missingTag.replace(sha, "b".repeat(40))],
    ["release", missingRelease.replace("tool", "other")],
    ["release", missingRelease.replace("v1", "v2")],
    ["attestation", missingTag],
  ]) {
    const f = fixture();
    const result = inspect(env, (...args) => {
      if (args[0] === command && args[1] === "verify") throw rejected(message);
      return f.run(...args);
    });
    assert.equal(result.state, "unverified");
    assert.deepEqual(waits, []);
  }
});

test("a different exit status ends a pending retry as unresolved", (t) => {
  const waits = fakeTime(t);
  const f = fixture();
  const result = inspect(env, (...args) => {
    if (args[0] === "release" && args[1] === "verify") throw rejected(missingTag, waits.length ? 2 : 1);
    return f.run(...args);
  });
  assert.equal(result.state, "unresolved");
  assert.deepEqual(waits, [2000]);
});

test("an attestation timeout leaves verification unresolved", () => {
  const f = fixture();
  assert.deepEqual(
    inspect(env, (...args) => {
      if (args[0] === "attestation") throw new Error("timeout");
      return f.run(...args);
    }),
    { state: "unresolved", reason: "timeout" },
  );
});

for (const command of ["release", "attestation"]) {
  test(`${command} verification failure requires investigation`, () => {
    const f = fixture();
    const result = inspect(env, (...args) => {
      if (args[0] === command && args[1] === "verify") {
        throw Object.assign(new Error("missing evidence"), { status: 1 });
      }
      return f.run(...args);
    });
    assert.deepEqual(result, { state: "unverified", reason: "missing evidence" });
  });
}
