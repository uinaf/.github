import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";

export function requiredReviewers(payload: unknown) {
  assert(payload && typeof payload === "object" && !Array.isArray(payload), "Malformed environment response");
  const rules = Reflect.get(payload, "protection_rules");
  if (rules === undefined) return 0;
  assert(Array.isArray(rules), "Malformed environment response");
  let count = 0;
  for (const rule of rules) {
    assert(rule && typeof rule === "object" && !Array.isArray(rule), "Malformed protection rule");
    if (Reflect.get(rule, "type") !== "required_reviewers") continue;
    const reviewers = Reflect.get(rule, "reviewers");
    assert(Array.isArray(reviewers), "Malformed required reviewers rule");
    for (const reviewer of reviewers) {
      assert(reviewer && typeof reviewer === "object" && !Array.isArray(reviewer), "Malformed required reviewer");
      const type = Reflect.get(reviewer, "type");
      const who = Reflect.get(reviewer, "reviewer");
      assert((type === "User" || type === "Team") && who && typeof who === "object" && !Array.isArray(who),
        "Malformed required reviewer");
      assert(typeof Reflect.get(who, type === "User" ? "login" : "slug") === "string", "Malformed required reviewer");
    }
    count += reviewers.length;
  }
  return count;
}

if (import.meta.main) {
  const {
    GITHUB_REPOSITORY: repo,
    GITHUB_SHA: commit,
    GITHUB_STEP_SUMMARY: summary,
    ENVIRONMENT: environment,
    VERSION: version,
    NOTES_ID: notesId,
  } = process.env;
  assert(repo && /^[\w-]+\/[\w.-]+$/.test(repo));
  assert(commit && /^[0-9a-f]{40}$/.test(commit));
  assert(environment, "Missing environment input");
  assert(version, "Missing version input");
  assert(summary, "Missing GITHUB_STEP_SUMMARY");
  const path = `repos/${repo}/environments/${encodeURIComponent(environment)}`;
  let payload: unknown;
  try {
    payload = JSON.parse(execFileSync("gh", ["api", "--hostname", "github.com", path], { encoding: "utf8" }));
  } catch (error) {
    const stderr = error && typeof error === "object" && "stderr" in error ? String(error.stderr).trim() : "";
    const detail = stderr || (error instanceof Error ? error.message : String(error));
    assert.fail(`Cannot read environment ${environment}${detail ? `: ${detail}` : ""}`);
  }
  const reviewers = requiredReviewers(payload);
  assert(reviewers > 0, `Environment ${environment} needs a required_reviewers protection rule with a reviewer`);
  let notes = "";
  if (notesId) {
    assert(existsSync("plan/notes.md"), "Release notes artifact is missing notes.md");
    notes = readFileSync("plan/notes.md", "utf8");
  }
  appendFileSync(summary, [
    `## Release ${version}`,
    "",
    `- Commit: ${commit}`,
    `- Environment: ${environment}`,
    "",
    "### Release notes",
    "",
    notes || "_No release notes artifact._",
    "",
  ].join("\n"));
  console.log(`Environment ${environment}: ${reviewers} required reviewer(s)`);
}
