import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { after } from "node:test";

const root = mkdtempSync(join(tmpdir(), "passed-find-"));
after(() => rmSync(root, { recursive: true, force: true }));
const script = join(import.meta.dirname, "../.github/actions/passed/find.sh");
writeFileSync(
  join(root, "gh"),
  `#!/usr/bin/env node
const body = JSON.parse(process.env.FAKE_API)[process.argv[3]];
if (process.argv[2] !== "api" || body === undefined) process.exit(1);
process.stdout.write(typeof body === "string" ? body : JSON.stringify(body));
`,
  { mode: 0o755 },
);

const repository = "acme/widgets";
const [sha, tree, before, head] = ["a", "b", "c", "d"].map((digit) => digit.repeat(40));
const paths = {
  pulls: `repos/${repository}/commits/${sha}/pulls`,
  compare: `repos/${repository}/compare/${before}...${head}`,
  runs: `repos/${repository}/actions/workflows/verify.yml/runs?event=pull_request&head_sha=${head}&per_page=100`,
  jobs: `repos/${repository}/actions/runs/1/jobs?per_page=100`,
};
const pull = (change = {}) => ({ merge_commit_sha: sha, base: { ref: "main" }, head: { sha: head, repo: { full_name: repository } }, ...change });
const run = (change = {}) => ({ id: 1, run_number: 1, html_url: "https://example.com/runs/1", head_commit: { tree_id: tree }, ...change });
const jobs = (...results) => ({ total_count: results.length, jobs: results.map(([name, conclusion]) => ({ name, conclusion })) });
const merged = {
  [paths.pulls]: [pull()],
  [paths.compare]: { behind_by: 0 },
  [paths.runs]: { workflow_runs: [run()] },
  [paths.jobs]: jobs(["verify", "success"], ["test (1, 2)", "success"], ["build", "failure"], ["lint", "skipped"], ["docs", null]),
};

let count = 0;
function find(api = {}, env = {}) {
  const output = join(root, `output-${count++}`);
  const summary = `${output}.summary`;
  writeFileSync(output, "");
  writeFileSync(summary, "");
  const result = spawnSync("bash", [script], {
    encoding: "utf8",
    env: {
      PATH: `${root}${delimiter}${process.env.PATH}`,
      FAKE_API: JSON.stringify({ ...merged, ...api }),
      GITHUB_EVENT_NAME: "push",
      GITHUB_REPOSITORY: repository,
      GITHUB_REF_NAME: "main",
      GITHUB_SHA: sha,
      GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/verify.yml@refs/heads/main`,
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summary,
      TREE: tree,
      BEFORE: before,
      ...env,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const lines = readFileSync(output, "utf8").trim().split("\n");
  assert.equal(lines.length, 1, "one output");
  return { jobs: JSON.parse(lines[0].replace(/^jobs=/, "")), log: result.stdout, summary: readFileSync(summary, "utf8") };
}

test("lists only the jobs that passed on the same files", () => {
  const found = find();
  assert.deepEqual(found.jobs, ["test (1, 2)", "verify"]);
  assert.match(found.summary, /\(https:\/\/example\.com\/runs\/1\): test \(1, 2\), verify/);
});

test("lists a name only when every job with that name passed", () => {
  assert.deepEqual(find({ [paths.jobs]: jobs(["verify", "success"], ["verify", "failure"]) }).jobs, []);
});

test("reads only the newest run", () => {
  const newest = run({ id: 2, run_number: 2 });
  const path = paths.jobs.replace("/1/", "/2/");
  assert.deepEqual(find({ [paths.runs]: { workflow_runs: [run(), newest] }, [path]: jobs(["verify", "failure"]) }).jobs, []);
});

for (const [name, api, env] of [
  ["a pull request event", {}, { GITHUB_EVENT_NAME: "pull_request", TREE: "", BEFORE: "" }],
  ["a manual run", {}, { GITHUB_EVENT_NAME: "workflow_dispatch", TREE: "", BEFORE: "" }],
  ["a new branch", {}, { BEFORE: "0".repeat(40) }],
  ["a direct push", { [paths.pulls]: [] }],
  ["a commit that only belongs to a pull request", { [paths.pulls]: [pull({ merge_commit_sha: head })] }],
  ["a pull request into another branch", { [paths.pulls]: [pull({ base: { ref: "next" } })] }],
  ["a fork", { [paths.pulls]: [pull({ head: { sha: head, repo: { full_name: "fork/widgets" } } })] }],
  ["a deleted fork", { [paths.pulls]: [pull({ head: { sha: head, repo: null } })] }],
  ["a pull request behind its base", { [paths.compare]: { behind_by: 1 } }],
  ["a pull request without a run", { [paths.runs]: { workflow_runs: [] } }],
  ["a run with more jobs than one page", { [paths.jobs]: { ...jobs(["verify", "success"]), total_count: 101 } }],
  ["other files", { [paths.runs]: { workflow_runs: [run({ head_commit: { tree_id: "e".repeat(40) } })] } }],
]) {
  test(`lists nothing and does not warn for ${name}`, () => {
    const found = find(api, env);
    assert.deepEqual(found.jobs, []);
    assert.doesNotMatch(found.log, /::warning::/);
  });
}

for (const [name, path] of Object.entries(paths)) {
  test(`lists nothing and warns when the ${name} lookup fails`, () => {
    for (const body of [undefined, "<html>"]) {
      const found = find({ [path]: body });
      assert.deepEqual(found.jobs, []);
      assert.match(found.log, /::warning::/);
    }
  });
}
