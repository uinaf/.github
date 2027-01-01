import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { annotate, trackPolicy } from "./track-policy.ts";

const bundled = "sha256:0d8b4da1b8290339a68442801f0634d7ac444abafd6ed23b9ce2dcc5b1ca398d";

export function npmPolicy(env: NodeJS.ProcessEnv, readOwner: (path: string) => Buffer) {
  if (env.TRACK_POLICY) {
    const result = trackPolicy({ ...env, EXPECTED_POLICY: env.TRACK_POLICY }, readOwner);
    if (env.EXPECTED_POLICY) assert.equal(result.pin, env.EXPECTED_POLICY);
    const { grants } = JSON.parse(result.bytes.toString());
    const matches = grants.filter((g: Record<string, unknown>) =>
      g.repo === env.GITHUB_REPOSITORY && String(g.repositoryId) === env.GITHUB_REPOSITORY_ID &&
      g.track === "stable" && g.operation === "npm");
    assert.equal(matches.length, 1, "Missing or ambiguous track npm grant");
    return result;
  }
  assert(env.GITHUB_EVENT_NAME !== "workflow_dispatch",
    "A manual run can publish to npm only after its GitHub release. Pass the policy output of plan-track as track-policy");
  const { GITHUB_REPOSITORY: repo, GITHUB_REPOSITORY_ID: id, GITHUB_WORKFLOW_REF: caller } = env;
  assert(repo && /^[\w-]+\/[\w.-]+$/.test(repo));
  assert(id && /^[1-9]\d*$/.test(id));
  const owner = repo.split("/")[0];
  const local = owner.toLowerCase() === "uinaf";
  assert(!repo.toLowerCase().endsWith("/.github"), "The package cannot own its own policy");
  const source = local ? readFileSync(new URL("./npm-authority.json", import.meta.url))
    : readOwner(`repos/${owner}/.github/contents/release/npm-authority.json?ref=main`);
  const policy = JSON.parse(source.toString("utf8"));
  assert(policy.version === 1 && Array.isArray(policy.grants));
  const matches = policy.grants.filter((g: Record<string, unknown>) =>
    g.repo === repo && g.operation === "npm" && g.track === "stable");
  assert.equal(matches.length, 1, "Missing or ambiguous npm grant");
  const [grant] = matches;
  assert(Number.isSafeInteger(grant.repositoryId) && String(grant.repositoryId) === id);
  assert.equal(grant.event, "push");
  assert.equal(caller, `${repo}/.github/workflows/${grant.workflow}@refs/heads/main`);
  assert.equal(grant.signer, "uinaf/.github/.github/workflows/publish-npm.yml");
  // Unrelated approvals can change while this package waits for npm provenance.
  const bytes = local ? source : Buffer.from(JSON.stringify({ version: 1, grants: [grant] }));
  const pin = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  if (local) assert.equal(pin, bundled);
  // Only the first job may have no planned policy. Later jobs always pin one.
  if (env.PLANNED_POLICY) assert.equal(pin, env.PLANNED_POLICY, "npm policy changed");
  if (env.EXPECTED_POLICY !== undefined) assert.equal(pin, env.EXPECTED_POLICY, "npm policy changed");
  return { bytes, pin };
}

if (import.meta.main) {
  const { bytes, pin } = annotate(() => npmPolicy(process.env, path =>
    execFileSync("gh", ["api", "--hostname", "github.com", "-H", "Accept: application/vnd.github.raw+json", path])));
  assert(process.env.GITHUB_OUTPUT);
  writeFileSync("authority.json", bytes, { flag: "wx" });
  console.log(`npm policy: ${pin}`);
  appendFileSync(process.env.GITHUB_OUTPUT, `pin=${pin}\n`);
}
