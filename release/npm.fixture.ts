#!/usr/bin/env node
import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, readFileSync } from "node:fs";
import { basename } from "node:path";

const { SCENARIO: scenario, GITHUB_SHA: sha, GITHUB_REPOSITORY: repo, DIGEST: digest } = process.env;
const args = process.argv.slice(2);
if (basename(process.argv[1]) === "gh" && args.includes("uinaf/wax")) {
  assert(process.env.INSTALL_FIXTURE);
  await import(process.env.INSTALL_FIXTURE);
  process.exit(0);
}
const events = readFileSync("events", "utf8").split("\n");
const elapsed = Number(events.filter(e => e.startsWith("wait ")).at(-1)?.split(" ")[1] ?? 0);
const log = (event = "") => appendFileSync("events", `${event}\n`);
const operation = process.env.OPERATION;
const legacy = repo === "uinaf/react-json-logic";
const name = legacy ? "react-json-logic" : "@example/library";
const path = name.replace("/", "%2f");
const tarball = `https://registry.npmjs.org/${name}/-/${legacy ? name : "library"}-2.0.0.tgz`;
const notes = "## Changes\n\nReleased ✓\n";

function github() {
  if (args[0] === "api") {
    assert.deepEqual(args.slice(1, 5), ["--hostname", "github.com", "--method", "GET"]);
    if (args[5] === "--paginate") {
      assert.deepEqual(args.slice(5), ["--paginate", "--slurp", `repos/${repo}/releases?per_page=100`]);
      return scenario === "draft" ? [[{ id: 77, tag_name: "v2.0.0" }]] : [[]];
    }
    switch (args[5]) {
      case `repos/${repo}/commits/${sha}`:
        return { sha, commit: { verification: { verified: scenario !== "tag-unsigned" } } };
      case `repos/${repo}/git/matching-refs/tags/v2.0.0`:
        return [{ ref: scenario === "tag-existing" ? "refs/tags/v2.0.0" : "refs/tags/v2.0.01" }];
      case `repos/${repo}/git/ref/heads/main`:
        if (scenario === "tag-race") log("main advanced");
        return { object: { sha: scenario === "tag-moved" ? "c".repeat(40) : sha } };
      case `repos/${repo}/commits/tags/v2.0.0`: return { sha };
      case `repos/${repo}/git/ref/tags/v2.0.0`: return { object: { sha } };
      case `repos/${repo}/releases/latest`: {
        const changed = scenario === "notes" || scenario === "notes-retry" || (scenario === "notes-delayed" && events.includes("verify"));
        const created = scenario === "complete" || scenario === "notes-retry" || events.includes("create");
        return {
          id: 1, immutable: scenario !== "mutable" && !(created && scenario === "locking" && !elapsed),
          draft: false, prerelease: false, assets: [],
          target_commitish: sha, author: { login: "github-actions[bot]" },
          tag_name: created && (scenario !== "latest" || elapsed > 0) ? "v2.0.0" : "v1.0.7",
          body: changed ? notes.trimEnd() : notes,
        };
      }
    }
  }
  if (args[0] === "attestation") {
    assert(args.includes("uinaf/.github/.github/workflows/publish-npm.yml") && args.includes("b".repeat(40)));
    if (scenario === "signer") throw Error("Wrong signer");
    const workflow = { repository: `https://github.com/${repo}`, ref: "refs/heads/main",
      path: legacy ? ".github/workflows/ci.yml" : ".github/workflows/release.yml" };
    const buildDefinition = { externalParameters: { workflow }, resolvedDependencies: [{ digest: { gitCommit: sha } }] };
    const statement = { subject: [{ digest: { sha512: digest } }], predicate: { buildDefinition } };
    if (scenario === "wrong-source") buildDefinition.resolvedDependencies[0].digest.gitCommit = "other";
    if (scenario === "wrong-repo") workflow.repository = "https://github.com/example/other";
    if (scenario === "wrong-path") workflow.path = legacy ? ".github/workflows/release.yml" : ".github/workflows/ci.yml";
    if (scenario === "wrong-archive") statement.subject[0].digest.sha512 = "other";
    return [{ verificationResult: { statement } }];
  }
  assert.deepEqual(args, ["release", "verify", "v2.0.0", "-R", `github.com/${repo}`, "--format", "json"]);
  log("verify");
  if (scenario === "signature") throw Error("Invalid release signature");
  if (scenario === "missing" || (!events.includes("verify") && (scenario === "github" || scenario === "notes-delayed"))) {
    console.error(scenario === "missing" ? "no attestations found for release v2.0.0 in library" :
      `no attestations for tag v2.0.0 (sha1:${sha})`);
    process.exit(1);
  }
  return { verificationResult: { statement: { subject: [{ uri: `pkg:github/${repo}@v2.0.0`, digest: { sha1: sha } }] } } };
}
function read(url = "") {
  if (url.startsWith("https://api.github.com/")) {
    const n = Number(url.split("/attempts/")[1].split("/")[0]);
    assert.equal(url, `https://api.github.com/repos/${repo}/actions/runs/123/attempts/${n}/jobs?per_page=100`);
    if (scenario === "unknown") return "\n403";
    if (scenario === "skipped-call") {
      // GitHub lists only the calling job when it skips that job. The running attempt shows its full name.
      const job = String(n) === process.env.GITHUB_RUN_ATTEMPT
        ? { name: "release / npm", status: "in_progress", conclusion: null }
        : { name: "release", status: "completed", conclusion: "skipped" };
      return JSON.stringify({ total_count: 1, jobs: [{ ...job, run_id: 123, run_attempt: n, head_sha: sha, steps: [] }] }) + "\n200";
    }
    if (operation !== "npm") {
      return JSON.stringify({ total_count: 1, jobs: [{
        name: `release / ${operation}`, run_id: 123, run_attempt: n, head_sha: sha, status: "completed",
        conclusion: scenario === "lost-write" || scenario === "tag-lost" ? "failure" : "skipped", steps: [],
      }] }) + "\n200";
    }
    const skipped = scenario === "skipped-step" || (scenario === "mixed" && n === 1);
    return JSON.stringify({
      total_count: scenario === "partial" ? 2 : 1,
      jobs: [{
        name: "release / npm", run_id: 123, run_attempt: n, head_sha: sha, status: "completed",
        conclusion: scenario === "skipped-job" ? "skipped" : "failure",
        steps: scenario === "skipped-job" ? [] : [
          { name: "Publish tested npm archive", conclusion: skipped ? "skipped" : "failure" },
        ],
      }],
    }) + "\n200";
  }
  if (url === tarball) {
    assert(args.includes("registry.tgz"));
    copyFileSync("payload/package.tgz", "registry.tgz");
    return "\n200";
  }
  if (url === `https://registry.npmjs.org/-/npm/v1/attestations/${path}@2.0.0`) {
    return JSON.stringify({ attestations: [{ predicateType: "https://slsa.dev/provenance/v1", bundle: { test: true } }] }) + "\n200";
  }
  assert.equal(url, `https://registry.npmjs.org/${path}`);
  if (scenario === "offline" || (scenario === "transient" && elapsed === 0)) return "\n503";
  if (scenario === "tag-malformed") return "{}\n200";
  if (scenario === "tag-baseline") return '{"dist-tags":{"latest":"1.0.8"},"versions":{}}\n200';
  if ((operation === "tag" && scenario !== "tag-published") || scenario === "expired" || (scenario === "npm" && elapsed < 76000) ||
      (operation === "npm" && !["complete", "digest", "npm"].includes(scenario ?? ""))) {
    return '{"dist-tags":{"latest":"1.0.7"},"versions":{}}\n200';
  }
  assert(digest);
  const integrity = "sha512-" + Buffer.from(digest, "hex").toString("base64");
  return JSON.stringify({
    "dist-tags": { latest: "2.0.0" },
    versions: { "2.0.0": { dist: { integrity: scenario === "digest" ? "wrong" : integrity, tarball } } },
  }) + "\n200";
}

switch (basename(process.argv[1])) {
  case "gh":
    console.log(JSON.stringify(github()));
    break;
  case "curl":
    if (args.at(-1) === `https://api.github.com/repos/${repo}/git/ref/tags/v2.0.0`) {
      assert(!args.includes("-X"));
      assert(args.includes(":%{http_code}"));
      process.stdout.write(scenario === "tag-stale" && !elapsed ? ":404" : JSON.stringify({ object: { sha } }) + ":200");
      break;
    }
    if (args.includes("-X")) {
      assert(!args.includes("--retry"));
      assert.equal(args[args.indexOf("-X") + 1], "POST");
      const data = args[args.indexOf("--data-binary") + 1];
      if (operation === "tag") {
        assert.equal(args.at(-1), `https://api.github.com/repos/${repo}/git/refs`);
        assert.deepEqual(JSON.parse(data), { ref: "refs/tags/v2.0.0", sha });
        log("reserve");
      } else {
        assert.equal(args.at(-1), `https://api.github.com/repos/${repo}/releases`);
        assert.equal(data, "@publication.json");
        assert.deepEqual(JSON.parse(readFileSync("publication.json", "utf8")),
          { tag_name: "v2.0.0", name: "v2.0.0", target_commitish: sha, body: notes });
        log("create");
      }
      if (scenario === "lost-write" || scenario === "tag-lost") process.exit(28);
      process.stdout.write("201");
      break;
    }
    assert(!args.includes("--header") && !args.includes("-H"));
    process.stdout.write(read(args.at(-1)));
    break;
  case "sleep":
    appendFileSync("events", `wait ${elapsed + Number(args[0]) * 1000}\n`);
    break;
  case "npm":
    assert.equal(process.env.GH_TOKEN, undefined);
    appendFileSync("events", "publish\n");
    if (scenario === "lost") throw Error("Lost npm reply");
    break;
  default:
    throw Error("Unexpected command");
}
