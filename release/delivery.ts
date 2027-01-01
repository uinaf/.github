import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, readFileSync } from "node:fs";
import { stable, verifyArchive } from "./archive.ts";

const sha256 = (file: string) => `sha256:${createHash("sha256").update(readFileSync(file)).digest("hex")}`;

export function delivery(env: NodeJS.ProcessEnv, verify = verifyBuild) {
  const { VERSION, PREVIOUS, DIGEST, BINDING, NOTES_DIGEST } = env;
  assert(VERSION && PREVIOUS && PREVIOUS.startsWith("v") && DIGEST);
  stable(VERSION);
  stable(PREVIOUS.slice(1));
  assert.equal(sha256("plan/binding.json"), BINDING);
  assert.equal(sha256("plan/notes.md"), NOTES_DIGEST);
  const binding = JSON.parse(readFileSync("plan/binding.json", "utf8"));
  assert.equal(binding.repo, env.GITHUB_REPOSITORY);
  assert.equal(binding.sha, env.GITHUB_SHA);
  assert.equal(binding.tag, `v${VERSION}`);
  assert.equal(binding.track, "stable");
  assert.equal(binding.notes, NOTES_DIGEST);
  const { grants } = JSON.parse(readFileSync("authority.json", "utf8"));
  const matches = grants.filter((g: { operation: string; repo: string }) =>
    g.operation === "npm" && g.repo === binding.repo);
  assert.equal(matches.length, 1);
  assert(!Array.isArray(matches[0].packages) && matches[0].package,
    "delivery supports one npm package; use ready archives for a group");
  verifyArchive("tested/package.tgz", matches[0].package, { VERSION, PREVIOUS, DIGEST });
  verify(binding.repo, binding.sha, matches[0].workflow);
  copyFileSync("tested/package.tgz", "package.tgz");
  for (const name of ["notes.md", "binding.json"]) copyFileSync(`plan/${name}`, name);
  return `version=${VERSION}\nprevious=${PREVIOUS}\ndigest=${DIGEST}\nbinding=${BINDING}\nnotes_digest=${NOTES_DIGEST}\n`;
}

function verifyBuild(repo: string, sha: string, workflow: string) {
  execFileSync("gh", ["attestation", "verify", "tested/package.tgz", "--repo", repo,
    "--source-digest", sha, "--source-ref", "refs/heads/main",
    "--signer-workflow", `${repo}/.github/workflows/${workflow}`], { stdio: "inherit" });
}

if (import.meta.main) {
  assert(process.env.GITHUB_OUTPUT);
  appendFileSync(process.env.GITHUB_OUTPUT, delivery(process.env));
}
