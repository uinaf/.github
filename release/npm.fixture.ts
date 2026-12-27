#!/usr/bin/env node
import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { basename } from "node:path";

const { SCENARIO: scenario, GITHUB_SHA: sha, GITHUB_REPOSITORY: repo, DIGEST: digest } = process.env;
const args = process.argv.slice(2);
const elapsed = Number(readFileSync("events", "utf8").trim().split(" ").at(-1));
function read(url = "") {
  if (url.startsWith("https://api.github.com/")) {
    const n = Number(url.split("/attempts/")[1].split("/")[0]);
    assert.equal(url, `https://api.github.com/repos/${repo}/actions/runs/123/attempts/${n}/jobs?per_page=100`);
    if (scenario === "unknown") return "\n403";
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
  assert.equal(url, "https://registry.npmjs.org/@example%2flibrary");
  if (scenario === "offline" || (scenario === "transient" && elapsed === 0)) return "\n503";
  if (scenario !== "complete" && scenario !== "digest" && !(scenario === "npm" && elapsed >= 76000)) {
    return '{"dist-tags":{"latest":"1.0.7"},"versions":{}}\n200';
  }
  assert(digest);
  const integrity = "sha512-" + Buffer.from(digest, "hex").toString("base64");
  const tarball = "https://registry.npmjs.org/@example/library/-/library-2.0.0.tgz";
  return JSON.stringify({
    "dist-tags": { latest: "2.0.0" },
    versions: { "2.0.0": { dist: { integrity: scenario === "digest" ? "wrong" : integrity, tarball } } },
  }) + "\n200";
}

switch (basename(process.argv[1])) {
  case "curl":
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
