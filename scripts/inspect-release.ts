import assert, { AssertionError } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backoffSeconds, missingAttestation } from "../release/evidence.ts";

function gh(...args: string[]) {
  return execFileSync("gh", args, { encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" });
}

function record(value: unknown): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected a GitHub object");
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("Expected a GitHub list");
  return value;
}

function verifyRelease(run: typeof gh, tag: string, sha: string, repo: string) {
  const verify = () => run("release", "verify", tag, "--repo", repo, "--format", "json");
  for (const wait of backoffSeconds(60)) {
    try {
      return verify();
    } catch (error) {
      if (!missingAttestation(error, tag, sha, repo)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait * 1000);
    }
  }
  return verify();
}

function check(env: NodeJS.ProcessEnv, run: typeof gh, dir: string) {
  const { GITHUB_REPOSITORY: repo, GITHUB_SHA: sha, TAG: tag, CHECKSUMS: checksums, ARCHIVES } = env;
  assert(repo && /^[\w-]+\/(?!\.{1,2}$)[\w.-]+$/.test(repo), "Invalid repository");
  assert(sha && /^[a-f0-9]{40}$/.test(sha), "Invalid source commit");
  assert(tag && /^v\d+\.\d+\.\d+$/.test(tag), "Expected a stable tag");
  const workflow = repo === "uinaf/.github";
  if (workflow) assert(env.WORKFLOW_NOTES && !checksums && !ARCHIVES, "Expected only workflow notes");
  else assert(checksums && ARCHIVES && !env.WORKFLOW_NOTES, "Missing release filenames");
  const archives = ARCHIVES ? ARCHIVES.trim().split(/\r?\n/) : [];
  const names = checksums ? [checksums, ...archives].sort() : [];
  assert(
    names.every((name) => /^[a-zA-Z0-9][\w.-]*$/.test(name)),
    "Invalid release filename",
  );
  assert.equal(new Set(names).size, names.length, "Duplicate filename");

  const api = (path: string): unknown => JSON.parse(run("api", `repos/${repo}/${path}`));
  const release = api(`releases/tags/${tag}`);
  record(release);
  assert.equal(release.immutable, true, "Release is mutable");
  assert.deepEqual(
    list(release.assets)
      .map((asset) => {
        record(asset);
        return asset.name;
      })
      .sort(),
    names,
    "Unexpected release assets",
  );
  const commit = api(`commits/tags/${tag}`);
  record(commit);
  assert.equal(commit.sha, sha, "Tag points to a different commit");

  const proof: unknown = JSON.parse(verifyRelease(run, tag, sha, repo));
  record(proof);
  record(proof.verificationResult);
  const { statement } = proof.verificationResult;
  record(statement);
  const subjects = list(statement.subject);
  assert.equal(subjects.length, names.length + 1, "Unexpected signed subjects");
  const source = { uri: `pkg:github/${repo}@${tag}`, digest: { sha1: sha } };
  if (workflow) {
    assert(env.WORKFLOW_NOTES);
    const notes = readFileSync(env.WORKFLOW_NOTES, "utf8");
    assert(notes.trim() && release.body === notes, "Workflow release notes changed");
    assert.deepEqual(subjects, [source], "Signed workflow source differs");
    return { repo, sha, tag, assets: [] };
  }
  assert(checksums);
  run("release", "download", tag, "--repo", repo, "--dir", dir);
  assert.deepEqual(readdirSync(dir).sort(), names, "Unexpected download contents");
  const assets = names.map((name) => ({
    name,
    digest: {
      sha256: createHash("sha256")
        .update(readFileSync(join(dir, name)))
        .digest("hex"),
    },
  }));
  assert.deepEqual(
    new Set(subjects),
    new Set([source, ...assets]),
    "Signed release differs from expected source or downloads",
  );
  const lines = readFileSync(join(dir, checksums), "utf8").trimEnd().split(/\r?\n/);
  const expected = assets
    .filter((asset) => asset.name !== checksums)
    .map(({ name, digest }) => `${digest.sha256}  ${name}`);
  assert.deepEqual(lines.sort(), expected.sort(), "Checksum mismatch");
  for (const name of archives) {
    run(
      "attestation",
      "verify",
      join(dir, name),
      "--repo",
      repo,
      "--signer-workflow",
      `${repo}/.github/workflows/release.yml`,
      "--source-ref",
      "refs/heads/main",
      "--source-digest",
      sha,
    );
  }
  return {
    repo, sha, tag,
    assets: assets.map(({ name, digest }) => ({ name, digest: `sha256:${digest.sha256}` })),
  };
}

type Result = { state: "complete" } | { state: "conflict" | "unverified" | "unresolved"; reason: string };

export function inspect(env: NodeJS.ProcessEnv, run = gh, verified?: (plan: ReturnType<typeof check>) => void): Result {
  const dir = mkdtempSync(join(tmpdir(), "inspect-release-"));
  let failure: "unverified" | "unresolved" = "unresolved";
  try {
    const plan = check(
      env,
      (...args) => {
        failure = "unresolved";
        try {
          return run(...args);
        } catch (error) {
          if (args[1] === "verify" && error instanceof Error && "status" in error && error.status === 1) {
            failure = "unverified";
          }
          throw error;
        }
      },
      dir,
    );
    verified?.(plan);
    return { state: "complete" };
  } catch (error) {
    return {
      state: error instanceof AssertionError ? "conflict" : failure,
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const output = process.env.GITHUB_OUTPUT;
  const result = inspect(process.env, gh, (plan) => {
    if (output) appendFileSync(output, `plan=${JSON.stringify(plan)}\n`);
  });
  console.log(JSON.stringify(result));
  if (result.state !== "complete") process.exitCode = 1;
}
