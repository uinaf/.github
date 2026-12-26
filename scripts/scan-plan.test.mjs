import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";

const root = mkdtempSync(join(tmpdir(), "scan-plan-"));
after(() => rmSync(root, { recursive: true, force: true }));
const action = join(import.meta.dirname, "../.github/actions/scan");
const [planStep] = readFileSync(join(action, "action.yml"), "utf8").split(/^ +run: .*plan\.sh.*$/m);
const inputs = [...planStep.matchAll(/^ +(\w+): \$\{\{ (.+) \}\}$/gm)];
const planEnv = (context) => {
  const read = (path) => path.split(".").reduce((value, key) => value?.[key], context);
  return Object.fromEntries(inputs.map(([, name, expression]) => [name, String(expression.split(" || ").map(read).find((value) => value != null) ?? "")]));
};
const env = {
  PATH: process.env.PATH,
  HOME: root,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "scan",
  GIT_AUTHOR_EMAIL: "scan@example.com",
  GIT_COMMITTER_NAME: "scan",
  GIT_COMMITTER_EMAIL: "scan@example.com",
};
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8", maxBuffer: 1 << 26 }).trim();

let count = 0;
function history() {
  const dir = join(root, `origin-${count++}`);
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "uploadpack.allowAnySHA1InWant", "true");
  const commit = (path, text = `${count++}\n`) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", path);
    return git(dir, "rev-parse", "HEAD");
  };
  const commits = (prefix, length) => Array.from({ length }, (_, n) => commit(`${prefix}-${n}`)).at(-1);
  const merge = (ref) => {
    git(dir, "merge", "-q", "--no-ff", "-m", `merge ${ref}`, ref);
    return git(dir, "rev-parse", "HEAD");
  };
  commit("old", "OLD-SECRET\n");
  commits("main", 4);
  return { dir, commit, commits, merge, git: (...args) => git(dir, ...args) };
}

function pullRequest({ behind = 0, own = 1, workflow = false }) {
  const h = history();
  h.git("switch", "-q", "-c", "pr");
  h.commit(workflow ? ".github/workflows/new.yml" : "own", "NEW-SECRET\n");
  if (own > 1) h.commits("pr", own - 1);
  h.git("switch", "-q", "main");
  const base = behind ? h.commits("ahead", behind) : h.git("rev-parse", "HEAD");
  h.git("switch", "-q", "--detach");
  return { ...h, event: "pull_request", base, head: h.merge("pr") };
}

function push(change) {
  const h = history();
  const base = h.git("rev-parse", "HEAD");
  change(h);
  return { ...h, event: "push", base, head: h.git("rev-parse", "HEAD") };
}

function scan({ dir, event, base, head }, depth) {
  const clone = join(root, `clone-${count++}`);
  mkdirSync(clone);
  git(clone, "init", "-q");
  git(clone, "remote", "add", "origin", pathToFileURL(dir).href);
  git(clone, "fetch", "-q", "--no-tags", "--no-auto-maintenance", ...(depth ? [`--depth=${depth}`] : []), "origin", head);
  git(clone, "checkout", "-q", "--detach", "FETCH_HEAD");
  const output = `${clone}.output`;
  const trace = `${clone}.trace`;
  writeFileSync(output, "");
  const change = event === "pull_request" ? { before: "1".repeat(40), pull_request: { base: { sha: base } } } : { before: base };
  execFileSync("bash", [join(action, "plan.sh")], {
    cwd: clone,
    env: {
      ...env,
      ...planEnv({ github: { event_name: event, event: { ...change, repository: { private: true } } }, inputs: { gitleaks: "auto", token: "x" } }),
      GITHUB_OUTPUT: output,
      GIT_TRACE2_EVENT: trace,
    },
    stdio: "pipe",
  });
  assert.equal(readFileSync(trace, "utf8").includes('"maintenance","run","--auto"'), false, "fetch started automatic maintenance");
  const outputs = Object.fromEntries(readFileSync(output, "utf8").trim().split("\n").map((line) => line.split(/=(.*)/s)));
  return { ...outputs, patches: git(clone, "log", "-p", "--format=commit %H", outputs["log-opts"]) };
}

const cases = {
  "pull request, up to date": () => pullRequest({}),
  "pull request, behind its base": () => pullRequest({ behind: 3 }),
  "pull request, several commits": () => pullRequest({ own: 4 }),
  "pull request, several commits and behind its base": () => pullRequest({ behind: 3, own: 4 }),
  "pull request, more than one deepening behind its base": () => pullRequest({ behind: 130, own: 2 }),
  "pull request, workflow change in its first commit": () => pullRequest({ own: 3, workflow: true }),
  "push, one commit": () => push((h) => h.commit("own", "NEW-SECRET\n")),
  "push, several commits": () => push((h) => (h.commit("own", "NEW-SECRET\n"), h.commits("push", 3))),
  "push, merge commit": () =>
    push((h) => {
      h.git("switch", "-q", "-c", "side", "HEAD~2");
      h.commit("own", "NEW-SECRET\n");
      h.commits("side", 2);
      h.git("switch", "-q", "main");
      h.merge("side");
    }),
};

for (const [name, build] of Object.entries(cases)) {
  const origin = build();
  const range = `${origin.base}..${origin.head}`;
  const expected = origin.git("log", "-p", "--format=commit %H", range);
  const workflows = origin.git("diff", "--name-only", range).includes(".github/");
  for (const depth of [1, 2, 0]) {
    test(`${name}, fetch-depth ${depth}`, () => {
      const result = scan(origin, depth);
      assert.match(result.patches, /NEW-SECRET/);
      assert.doesNotMatch(result.patches, /OLD-SECRET/);
      assert.equal(result.patches, expected);
      assert.equal(result.workflows, String(workflows));
    });
  }
}

test("a secret removed later in the pull request is still scanned", () => {
  const h = history();
  h.git("switch", "-q", "-c", "pr");
  h.commit("own", "NEW-SECRET\n");
  h.commit("own", "clean\n");
  h.git("switch", "-q", "main");
  const base = h.git("rev-parse", "HEAD");
  const head = h.merge("pr");
  assert.match(scan({ ...h, event: "pull_request", base, head }, 2).patches, /NEW-SECRET/);
});

for (const [name, event, before] of [
  ["a rewritten push", "push"],
  ["a new branch", "push", "0".repeat(40)],
  ["a dispatch", "workflow_dispatch", null],
]) {
  test(`${name} scans full history`, () => {
    const h = history();
    const dropped = h.commit("dropped");
    h.git("reset", "-q", "--hard", "HEAD~1");
    const head = h.commit("own", "NEW-SECRET\n");
    const result = scan({ ...h, event, base: before === undefined ? dropped : before, head }, 1);
    assert.equal(result["log-opts"], "HEAD");
    assert.equal(result.workflows, "true");
    assert.equal(result.patches, h.git("log", "-p", "--format=commit %H", head));
  });
}

test("a workflow change is linted in a very large pull request", () => {
  const h = history();
  h.git("switch", "-q", "-c", "pr");
  for (let n = 0; n < 1500; n++) writeFileSync(join(h.dir, `${"long".repeat(40)}-${n}`), "");
  h.commit(".github/workflows/new.yml");
  h.git("switch", "-q", "main");
  const base = h.git("rev-parse", "HEAD");
  const head = h.merge("pr");
  assert.equal(scan({ ...h, event: "pull_request", base, head }, 0).workflows, "true");
});
