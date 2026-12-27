import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const commit = /^[a-f0-9]{40}$/;
type Candidate = { PREVIOUS: string; VERSION: string; DIGEST: string };

function record(value: unknown): asserts value is Record<string, unknown> {
  assert(value && typeof value === "object" && !Array.isArray(value), "Expected an object");
}

export function packageTarget(repository: string) {
  if (repository === "uinaf/react-json-logic") {
    return {
      name: "react-json-logic",
      directory: "packages/react-json-logic",
      workflow: ".github/workflows/ci.yml",
    };
  }
  return { name: `@${repository.toLowerCase()}`, directory: ".", workflow: ".github/workflows/release.yml" };
}

export function target(policy: "npm" | "cli" = "npm") {
  const { GITHUB_REPOSITORY: repository, GITHUB_SHA: sha } = process.env;
  assert.equal(process.env.GITHUB_REF, "refs/heads/main");
  assert(repository && (/^[\w-]+\/[\w-][\w.-]*$/.test(repository) ||
    (policy === "cli" && repository === "uinaf/.github")));
  assert(sha && commit.test(sha));
  return { repository, sha, ...packageTarget(repository) };
}

function stable(version: string) {
  assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
  const parts = version.split(".").map(Number);
  assert(parts.every(Number.isSafeInteger), "Unsafe version component");
  return parts;
}

export function digest(path: string) {
  return createHash("sha512").update(readFileSync(path)).digest("hex");
}

export function publication(state: unknown, release: Candidate) {
  const { PREVIOUS, VERSION, DIGEST } = release;
  assert(PREVIOUS.startsWith("v"));
  const base = stable(PREVIOUS.slice(1));
  const next = stable(VERSION);
  const index = next.findIndex((part, i) => part !== base[i]);
  assert(index >= 0 && next[index] > base[index], "Release must advance the version");
  record(state);
  const { "dist-tags": tags, versions } = state;
  record(tags);
  record(versions);
  const { latest } = tags;
  if (!Object.hasOwn(versions, VERSION)) {
    assert.equal(latest, PREVIOUS.slice(1), "Registry baseline changed");
    return "publish";
  }
  const published = versions[VERSION];
  record(published);
  const { dist } = published;
  record(dist);
  assert.equal(dist.integrity, `sha512-${Buffer.from(DIGEST, "hex").toString("base64")}`, "Archive mismatch");
  assert.equal(latest, VERSION, "Unexpected latest tag");
  return "complete";
}

export function verifyArchive(path: string, name: string, release: Candidate) {
  assert.equal(digest(path), release.DIGEST, "Artifact changed");
  const manifest = execFileSync("tar", ["-xOzf", path, "package/package.json"], { encoding: "utf8" });
  const pkg = JSON.parse(manifest);
  assert.equal(pkg.name, name, "Unexpected archive package name");
  assert.equal(pkg.version, release.VERSION);
  assert.deepEqual(
    { registry: "https://registry.npmjs.org/", ...pkg.publishConfig },
    { access: "public", registry: "https://registry.npmjs.org/" },
  );
  return { exports: pkg.exports, bin: pkg.bin };
}

class Pending extends Error {}

export function* backoffSeconds(seconds: number) {
  for (let backoff = 2; seconds > 0; backoff = Math.min(30, backoff * 2)) {
    const wait = Math.min(backoff, seconds);
    yield wait;
    seconds -= wait;
  }
}

async function waitForEvidence(seconds: number, check: () => Promise<void> | void) {
  for (const wait of backoffSeconds(seconds)) {
    try {
      return await check();
    } catch (error) {
      if (!(error instanceof Pending)) throw error;
      console.log(`${error.message}; checking again in ${wait}s`);
      await delay(wait * 1000);
    }
  }
  return check();
}

export function missingAttestation(error: unknown, tag: string, sha: string, repository: string) {
  if (!(error instanceof Error && "status" in error && error.status === 1 && "stderr" in error)) return false;
  const message = String(error.stderr).trim();
  return (
    message === `no attestations for tag ${tag} (sha1:${sha})` ||
    message === `no attestations found for release ${tag} in ${repository.split("/")[1]}`
  );
}

async function read(url: string): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (response.status === 404 || response.status === 429 || response.status >= 500)
    throw new Pending(`${url}: ${response.status}`);
  assert(response.ok, `${url}: ${response.status}`);
  return response.json();
}

export function verifySource(data: unknown, repository: string, sha: string, hash: string, signer: string) {
  assert.match(signer, commit);
  record(data);
  assert(Array.isArray(data.attestations));
  const provenance = data.attestations.find((a) => a?.predicateType === "https://slsa.dev/provenance/v1");
  if (!provenance) throw new Pending("Missing npm provenance");
  record(provenance.bundle);
  writeFileSync("provenance.json", JSON.stringify(provenance.bundle));
  const verified = execFileSync(
    "gh",
    [
      "attestation",
      "verify",
      "payload/package.tgz",
      "--repo",
      repository,
      "--bundle",
      "provenance.json",
      "--digest-alg",
      "sha512",
      "--source-ref",
      "refs/heads/main",
      "--source-digest",
      sha,
      "--signer-workflow",
      "uinaf/.github/.github/workflows/publish-npm.yml",
      "--signer-digest",
      signer,
      "--format",
      "json",
    ],
    { encoding: "utf8", timeout: 60000 },
  );
  const statement = JSON.parse(verified)[0].verificationResult.statement;
  checkStatement(statement, repository, sha, hash);
}

export function checkStatement(statement: unknown, repository: string, sha: string, hash: string) {
  record(statement);
  assert(Array.isArray(statement.subject) && statement.subject.length === 1);
  assert.equal(statement.subject[0].digest.sha512, hash);
  record(statement.predicate);
  const build = statement.predicate.buildDefinition;
  record(build);
  assert(Array.isArray(build.resolvedDependencies));
  record(build.externalParameters);
  assert.equal(build.resolvedDependencies[0].digest.gitCommit, sha);
  assert.deepEqual(build.externalParameters.workflow, {
    repository: `https://github.com/${repository}`,
    ref: "refs/heads/main",
    path: packageTarget(repository).workflow,
  });
}

function skippedPublisher(data: unknown, run: string, attempt: number, sha: string) {
  record(data);
  assert(Array.isArray(data.jobs) && data.jobs.length === data.total_count);
  const writers = data.jobs.filter(job => job.name === "release / npm" || job.name === "npm");
  if (writers.length !== 1) return false;
  const [job] = writers;
  if (String(job.run_id) !== run || job.run_attempt !== attempt || job.head_sha !== sha ||
    job.status !== "completed" || !Array.isArray(job.steps)) return false;
  if (job.conclusion === "skipped") return job.steps.length === 0;
  const steps = job.steps.filter((step: unknown) => {
    record(step);
    return step.name === "Publish tested npm archive";
  });
  return job.conclusion === "failure" && steps.length === 1 && steps[0].conclusion === "skipped";
}

async function mayPublish(repository: string, sha: string) {
  const { GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt, RESERVED_ATTEMPT: reserved } = process.env;
  if (!attempt || !/^[1-9]\d*$/.test(attempt)) return false;
  if (reserved === attempt) return true;
  if (!run || !/^[1-9]\d*$/.test(run) || !/^[2-9]$/.test(attempt)) return false;
  try {
    for (let n = 1; n < Number(attempt); n++) {
      const path = `repos/${repository}/actions/runs/${run}/attempts/${n}/jobs?per_page=100`;
      const response = await fetch(`https://api.github.com/${path}`, {
        redirect: "error", signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error(`Job history for attempt ${n}: HTTP ${response.status}`);
      if (!skippedPublisher(await response.json(), run, n, sha)) return false;
    }
    return true;
  } catch (error) {
    console.warn("Cannot confirm that npm publication was skipped:", error);
    return false;
  }
}

async function run(operation: string) {
  const { repository, sha, name } = target();
  const { PREVIOUS, VERSION, DIGEST } = process.env;
  assert(PREVIOUS && VERSION && DIGEST && /^[a-f0-9]{128}$/.test(DIGEST));
  stable(VERSION);
  const release = { PREVIOUS, VERSION, DIGEST };
  const tag = `v${VERSION}`;
  const gh = (...args: string[]) => execFileSync("gh", args, { encoding: "utf8", timeout: 60000 }).trim();
  const api = (path: string, query: string) => gh("api", `repos/${repository}/${path}`, "--jq", query);
  const latest = () => {
    const data: unknown = JSON.parse(gh("api", `repos/${repository}/releases/latest`));
    record(data);
    assert.equal(data.immutable, true, "Release is mutable");
    return data;
  };
  const checkTag = () => assert.equal(api(`commits/tags/${tag}`, ".sha"), sha, "Unexpected tag target");
  const path = name.replace("/", "%2f");
  const status = async () => publication(await read(`https://registry.npmjs.org/${path}`), release);

  switch (operation) {
    case "tag": {
      const output = process.env.GITHUB_OUTPUT;
      assert(output);
      const attempt = process.env.GITHUB_RUN_ATTEMPT;
      assert(attempt && /^[1-9]\d*$/.test(attempt));
      assert.equal(latest().tag_name, PREVIOUS);
      assert.equal(api(`commits/${sha}`, ".commit.verification.verified"), "true");
      assert.equal(await status(), "publish");
      const ref = `refs/tags/${tag}`;
      if (!api(`git/matching-refs/tags/${tag}`, ".[].ref").split("\n").includes(ref)) {
        const head = api("git/ref/heads/main", ".object.sha");
        assert.match(head, commit);
        if (head !== sha) {
          appendFileSync(output, "state=superseded\n");
          return;
        }
        gh("api", `repos/${repository}/git/refs`, "-f", `ref=${ref}`, "-f", `sha=${sha}`);
        appendFileSync(output, `attempt=${attempt}\n`);
      }
      checkTag();
      appendFileSync(output, "state=reserved\n");
      return;
    }
    case "npm": {
      checkTag();
      verifyArchive("payload/package.tgz", name, release);
      if (await status() === "complete") return;
      if (!await mayPublish(repository, sha)) {
        console.log("Checking the original npm publication without repeating it");
        await waitForEvidence(180, async () => {
          if (await status() !== "complete") throw new Pending(`Reconcile ${name}@${VERSION}: npm publication is unconfirmed`);
        });
        return;
      }
      const { GH_TOKEN, ...env } = process.env;
      execFileSync(
        "npm",
        ["publish", "./payload/package.tgz", "--ignore-scripts", "--access", "public", "--provenance"],
        { stdio: "inherit", env },
      );
      return;
    }
    case "github": {
      checkTag();
      verifyArchive("payload/package.tgz", name, release);
      const signer = process.env.SIGNER_SHA;
      assert(signer);
      await waitForEvidence(180, async () => {
        if ((await status()) !== "complete") throw new Pending("Waiting for npm publication");
        const proof = await read(`https://registry.npmjs.org/-/npm/v1/attestations/${path}@${VERSION}`);
        verifySource(proof, repository, sha, DIGEST, signer);
      });
      const notes = readFileSync("payload/notes.md");
      assert(notes.toString().trim(), "Missing release notes");
      if (latest().tag_name === PREVIOUS) {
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
      await waitForEvidence(60, () => {
        const current = latest();
        if (current.tag_name === PREVIOUS) throw new Pending(`Waiting for ${tag} to become latest`);
        assert.equal(current.tag_name, tag);
        assert(typeof current.body === "string" && notes.equals(Buffer.from(current.body)), "Release notes changed");
        try {
          gh("release", "verify", tag, "-R", repository);
        } catch (error) {
          if (missingAttestation(error, tag, sha, repository))
            throw new Pending(`Waiting for ${tag} release attestation`, { cause: error });
          throw error;
        }
      });
      return;
    }
    default:
      throw new Error(`Unknown operation ${operation}`);
  }
}

if (import.meta.main) await run(process.argv[2]);
