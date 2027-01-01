import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { load } from "js-yaml";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { requiredReviewers } from "./approve-release.ts";

const user = { type: "User", reviewer: { login: "octocat", id: 1 } };
const team = { type: "Team", reviewer: { slug: "release", id: 2 } };

function environment(reviewers: unknown[]) {
  return { name: "release-approval", protection_rules: [{ id: 1, type: "required_reviewers", reviewers }] };
}

function run(t: TestContext, response: string, options: { status?: number; notes?: string; notesId?: string } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "approve-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const bin = join(cwd, "bin");
  mkdirSync(bin);
  writeFileSync(join(cwd, "response.json"), response);
  const gh = join(bin, "gh");
  writeFileSync(gh, options.status
    ? `#!/bin/sh\necho '{"message":"Not Found"}' >&2\nexit ${options.status}\n`
    : `#!/bin/sh\ncat "${join(cwd, "response.json")}"\n`);
  chmodSync(gh, 0o755);
  if (options.notes !== undefined) {
    mkdirSync(join(cwd, "plan"));
    writeFileSync(join(cwd, "plan/notes.md"), options.notes);
  }
  const summary = join(cwd, "summary.md");
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "approve-release.ts")], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      GITHUB_REPOSITORY: "example/library",
      GITHUB_SHA: "a".repeat(40),
      GITHUB_STEP_SUMMARY: summary,
      ENVIRONMENT: "release-approval",
      VERSION: "2.0.0",
      ...(options.notesId !== undefined && { NOTES_ID: options.notesId }),
    },
  });
  return { ...result, summary };
}

test("approval requires a required_reviewers rule with at least one reviewer", () => {
  assert.equal(requiredReviewers(environment([user])), 1);
  assert.equal(requiredReviewers(environment([user, team])), 2);
  assert.equal(requiredReviewers({ name: "release-approval", protection_rules: [] }), 0);
  assert.equal(requiredReviewers({ name: "release-approval" }), 0);
  assert.equal(requiredReviewers({
    protection_rules: [{ type: "wait_timer", wait_timer: 30 }],
    deployment_branch_policy: { protected_branches: true, custom_branch_policies: false },
  }), 0);
  assert.equal(requiredReviewers({ protection_rules: [{ type: "branch_policy" }] }), 0);
  assert.equal(requiredReviewers(environment([])), 0);
  for (const malformed of [
    null,
    [],
    "environment",
    { protection_rules: "required_reviewers" },
    { protection_rules: [null] },
    { protection_rules: [{ type: "required_reviewers" }] },
    { protection_rules: [{ type: "required_reviewers", reviewers: "octocat" }] },
    { protection_rules: [{ type: "required_reviewers", reviewers: [{}] }] },
    { protection_rules: [{ type: "required_reviewers", reviewers: [{ type: "User", reviewer: {} }] }] },
    { protection_rules: [{ type: "required_reviewers", reviewers: [{ type: "Bot", reviewer: {} }] }] },
  ]) {
    assert.throws(() => requiredReviewers(malformed), /Malformed/);
  }
});

test("approval check fails when the environment API fails", (t) => {
  const result = run(t, "", { status: 1 });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Cannot read environment release-approval/);
});

test("approval check writes version, commit and untrusted notes to the summary", (t) => {
  const notes = "## Changes\n\n- `$(echo unsafe)` and ${{ inputs.version }}\n";
  const result = run(t, JSON.stringify(environment([user])), { notes, notesId: "42" });
  assert.equal(result.status, 0, result.stderr);
  const summary = readFileSync(result.summary, "utf8");
  assert.match(summary, /## Release 2\.0\.0/);
  assert.match(summary, /- Commit: a{40}/);
  assert(summary.includes(notes));
});

test("approval check fails when the environment has no required reviewer", (t) => {
  const result = run(t, JSON.stringify(environment([])), { notes: "Notes\n", notesId: "42" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /needs a required_reviewers protection rule/);
});

test("approval waits in a job that writes nothing and cancels an older waiting run", () => {
  type Job = {
    needs?: string;
    permissions?: Record<string, string>;
    environment?: { name?: string; deployment?: boolean };
    concurrency?: { group?: string; "cancel-in-progress"?: boolean };
    "timeout-minutes"?: number;
    steps?: { uses?: string; run?: string; env?: Record<string, string> }[];
  };
  const source = readFileSync(join(import.meta.dirname, "../.github/workflows/approve-release.yml"), "utf8");
  const workflow = load(source) as { permissions: Record<string, string>; jobs: Record<string, Job> };
  assert.deepEqual(workflow.permissions, {});
  const { check, approve } = workflow.jobs;
  assert.deepEqual(check.permissions, { contents: "read", actions: "read" });
  assert.deepEqual(approve.needs, "check");
  assert.deepEqual(approve.permissions, {});
  assert.deepEqual(approve.environment, { name: "${{ inputs.environment }}", deployment: false });
  assert.deepEqual(approve.concurrency, {
    group: "approve-release-${{ github.repository }}",
    "cancel-in-progress": true,
  });
  assert(check["timeout-minutes"] && approve["timeout-minutes"]);
  assert((approve.steps ?? []).every(step => !step.uses));
  for (const step of [...(check.steps ?? []), ...(approve.steps ?? [])]) {
    assert(!step.run?.includes("${{"), step.run);
  }
});
