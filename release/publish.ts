import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Effect, Schedule, Schema } from "effect";
import semver from "semver";

const matches = (pattern: RegExp) => Schema.String.check(Schema.isPattern(pattern));
const environment = Schema.Struct({
  GITHUB_REPOSITORY: matches(/^[\w.-]+\/[\w.-]+$/),
  GITHUB_SHA: matches(/^[a-f0-9]{40}$/),
  GITHUB_REF: Schema.Literal("refs/heads/main"),
});

export function target() {
  const { GITHUB_REPOSITORY: repository, GITHUB_SHA: sha } = Schema.decodeUnknownSync(environment)(
    process.env,
  );
  return { repository, sha, name: `@${repository.toLowerCase()}` };
}

const candidate = Schema.Struct({
  PREVIOUS: matches(/^v\d+\.\d+\.\d+$/),
  VERSION: matches(/^\d+\.\d+\.\d+$/),
  DIGEST: matches(/^[a-f0-9]{128}$/),
});
const registry = Schema.Struct({
  "dist-tags": Schema.Struct({ latest: Schema.String }),
  versions: Schema.Record(Schema.String, Schema.Unknown),
});
const published = Schema.Struct({ dist: Schema.Struct({ integrity: Schema.String }) });

export function digest(path: string) {
  return createHash("sha512").update(readFileSync(path)).digest("hex");
}

export function publication(state: unknown, release: typeof candidate.Type) {
  const { PREVIOUS, VERSION, DIGEST } = release;
  assert(semver.gt(VERSION, PREVIOUS), "Release must advance the version");
  const {
    "dist-tags": { latest },
    versions,
  } = Schema.decodeUnknownSync(registry)(state);
  if (!Object.hasOwn(versions, VERSION)) {
    assert.equal(latest, PREVIOUS.slice(1), "Registry baseline changed");
    return "publish";
  }
  const { dist } = Schema.decodeUnknownSync(published)(versions[VERSION]);
  assert.equal(dist.integrity, `sha512-${Buffer.from(DIGEST, "hex").toString("base64")}`, "Archive mismatch");
  assert.equal(latest, VERSION, "Unexpected latest tag");
  return "complete";
}

export function verifyArchive(path: string, name: string, release: typeof candidate.Type) {
  assert.equal(digest(path), release.DIGEST, "Artifact changed");
  const manifest = execFileSync("tar", ["-xOzf", path, "package/package.json"], { encoding: "utf8" });
  const pkg = JSON.parse(manifest);
  assert.equal(pkg.name, name);
  assert.equal(pkg.version, release.VERSION);
  assert.deepEqual(
    { registry: "https://registry.npmjs.org/", ...pkg.publishConfig },
    { access: "public", registry: "https://registry.npmjs.org/" },
  );
  return pkg.exports;
}

async function read(url: string, signal?: AbortSignal) {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return response.json();
}

export function verifySource(data: unknown, repository: string, sha: string, hash: string) {
  const envelope = Schema.Struct({ payload: Schema.String });
  const { attestations } = Schema.decodeUnknownSync(
    Schema.Struct({
      attestations: Schema.Array(
        Schema.Struct({
          predicateType: Schema.String,
          bundle: Schema.Struct({ dsseEnvelope: envelope }),
        }),
      ),
    }),
  )(data);
  const provenance = attestations.find((a) => a.predicateType === "https://slsa.dev/provenance/v1");
  assert(provenance, "Missing npm provenance");
  const statement = JSON.parse(Buffer.from(provenance.bundle.dsseEnvelope.payload, "base64").toString());
  assert.equal(statement.subject[0].digest.sha512, hash);
  const build = statement.predicate.buildDefinition;
  assert.equal(build.resolvedDependencies[0].digest.gitCommit, sha);
  assert.deepEqual(build.externalParameters.workflow, {
    repository: `https://github.com/${repository}`,
    ref: "refs/heads/main",
    path: ".github/workflows/release.yml",
  });
}

async function run(operation: string) {
  const { repository, sha, name } = target();
  const release = Schema.decodeUnknownSync(candidate)(process.env);
  const { PREVIOUS, VERSION, DIGEST } = release;
  const tag = `v${VERSION}`;
  const gh = (...args: string[]) => execFileSync("gh", args, { encoding: "utf8" }).trim();
  const api = (path: string, query: string) => gh("api", `repos/${repository}/${path}`, "--jq", query);
  const latest = () => api("releases/latest", "select(.immutable).tag_name");
  const checkTag = () =>
    assert.equal(api(`git/ref/tags/${tag}`, ".object.sha"), sha, "Unexpected tag target");
  const path = name.replace("/", "%2f");
  const status = async (signal?: AbortSignal) =>
    publication(await read(`https://registry.npmjs.org/${path}`, signal), release);

  switch (operation) {
    case "tag": {
      assert.equal(latest(), PREVIOUS);
      assert.equal(api(`commits/${sha}`, ".commit.verification.verified"), "true");
      assert.equal(await status(), "publish");
      const ref = `refs/tags/${tag}`;
      if (!api(`git/matching-refs/tags/${tag}`, ".[].ref").split("\n").includes(ref)) {
        gh("api", `repos/${repository}/git/refs`, "-f", `ref=${ref}`, "-f", `sha=${sha}`);
      }
      checkTag();
      return;
    }
    case "npm": {
      checkTag();
      verifyArchive("payload/package.tgz", name, release);
      if ((await status()) === "publish") {
        execFileSync(
          "npm",
          ["publish", "./payload/package.tgz", "--ignore-scripts", "--access", "public", "--provenance"],
          { stdio: "inherit" },
        );
      }
      const receipt = Effect.tryPromise(async (signal) => {
        assert.equal(await status(signal), "complete");
        const proof = await read(
          `https://registry.npmjs.org/-/npm/v1/attestations/${path}@${VERSION}`,
          signal,
        );
        verifySource(proof, repository, sha, DIGEST);
      });
      await Effect.runPromise(
        receipt.pipe(Effect.retry({ schedule: Schedule.exponential("2 seconds"), times: 4 })),
      );
      return;
    }
    case "github": {
      checkTag();
      assert.equal(await status(), "complete");
      if (latest() === PREVIOUS) {
        gh(
          "release",
          "create",
          tag,
          "-R",
          repository,
          "--verify-tag",
          "--title",
          tag,
          "--notes-file",
          "payload/notes.md",
        );
      }
      assert.equal(latest(), tag);
      gh("release", "verify", tag, "-R", repository);
      return;
    }
    default:
      throw new Error(`Unknown operation ${operation}`);
  }
}

if (import.meta.main) await run(process.argv[2]);
