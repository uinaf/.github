import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { inspect } from "./inspect-release.ts";
import { comparePlans, verifyArchive } from "./bloodletter.ts";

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

test("passes only fully verified bytes to the shadow inspector", () => {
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
  assert.throws(() => verifyArchive(Buffer.from("wrong download")), /Unexpected bloodletter archive/);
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
