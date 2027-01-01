import assert from "node:assert/strict";
import { data, Evaluator, Lexer, Parser } from "@actions/expressions";
import { load } from "js-yaml";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { smoke } from "./package.ts";
import { formulaReviewArgs } from "../scripts/wax.ts";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import test, { type TestContext } from "node:test";
import { gitEnv, plan as sharedPlan } from "./planner.fixture.ts";
import { digest, packageTarget, target, verifyArchive } from "./archive.ts";
import { npmPolicy } from "./npm-policy.ts";
import { trackPolicy } from "./track-policy.ts";
import { delivery } from "./delivery.ts";

const wax = process.env.WAX_PREVIEW;
const planner = process.env.WAX_PLANNER;
const previewEnabled = process.env.WAX_DIFFERENTIAL === "1" || process.env.GITHUB_ACTIONS === "true" || !!wax;
const differential = previewEnabled || !!planner;
const nativeTest = { skip: !previewEnabled && "Set WAX_PREVIEW" };
const plannerOnly = { skip: !differential && "Set WAX_PLANNER or WAX_PREVIEW" };
const headerDate = "2025-01-02";
let reportedPreview = false;

function preview() {
  assert(wax, "Set WAX_PREVIEW for the native planner comparison");
  assert(isAbsolute(wax), "WAX_PREVIEW must be an absolute path");
  if (!reportedPreview) {
    console.log(`Wax preview sha256:${createHash("sha256").update(readFileSync(wax)).digest("hex")}`);
    reportedPreview = true;
  }
  return wax;
}

function plannerTest(name: string, run: (t: TestContext) => Promise<void>) {
  test(name, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse(`${headerDate}T12:00:00Z`) });
    await run(t);
  });
}

test("only the workflow planner accepts uinaf/.github", (t) => {
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { GITHUB_REF: "refs/heads/main", GITHUB_REPOSITORY: "uinaf/.github", GITHUB_SHA: "a".repeat(40) };
  assert.throws(() => target());
  process.env = env;
  if (!differential) return;
  const dir = scratch(t);
  const { git, commit } = history(dir, "uinaf/.github", "cli");
  commit("chore: baseline");
  git("tag", "v1.0.0");
  const head = commit("fix: workflow");
  assert.equal(nativePlan([dir, "uinaf/.github", "v1.0.0", head, "cli"]).state, "planned");
  assert.equal(nativePlan([dir, "uinaf/.github", "v1.0.0", head, "cli"], "wrong-id").state, "conflict");
  assert.equal(nativePlan([dir, "another/.github", "v1.0.0", head, "cli"]).state, "conflict");
});

test("the pinned Wax plans an on-demand track from a manual run", plannerOnly, (t) => {
  const dir = scratch(t);
  const { git, commit } = history(dir, "uinaf/.github", "cli");
  commit("chore: baseline");
  git("tag", "v1.0.0");
  const pushed = commit("fix: workflow");
  const plan = (head: string, event: string) => nativePlan([dir, "uinaf/.github", "v1.0.0", head, "cli"], "", false, event);
  assert.equal(plan(pushed, "workflow_dispatch").state, "conflict");
  const config = JSON.parse(readFileSync(join(dir, "wax.json"), "utf8"));
  config.tracks[0].onDemand = true;
  writeFileSync(join(dir, "wax.json"), JSON.stringify(config));
  git("add", "wax.json");
  const head = commit("ci: release on demand");
  const { state, version } = plan(head, "workflow_dispatch");
  assert.deepEqual({ state, version }, { state: "planned", version: "1.0.1" });
});

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "release-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const repo = "example/library";
const name = "@example/library";
const candidate = { PREVIOUS: "v1.0.0", VERSION: "1.0.1", DIGEST: "ab".repeat(64) };

function sha256(bytes: Buffer) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function nativePlan(args: Parameters<typeof sharedPlan>, fault = "", wrapper = false, event = "push") {
  const [dir, repository, tag, head, , attempt = "1"] = args;
  const cwd = mkdtempSync(join(dir, "planner-"));
  const gh = join(cwd, "gh");
  copyFileSync(new URL("./planner-gh.fixture.ts", import.meta.url), gh);
  chmodSync(gh, 0o755);
  copyFileSync(gh, join(cwd, "date"));
  const base = execFileSync("git", ["rev-parse", `${tag}^{commit}`], { cwd: dir, env: gitEnv(dir), encoding: "utf8" }).trim();
  const output = join(cwd, "output");
  writeFileSync(output, "existing=1\n");
  const config = execFileSync("git", ["show", `${head}:wax.json`], { cwd: dir, env: gitEnv(dir) });
  symlinkSync(dir, join(cwd, "project"), "dir");
  const command = ["plan-track", "stable", "project"];
  if (repository.endsWith("/.github")) {
    const authority = join(cwd, "authority.json");
    writeFileSync(authority, readFileSync(join(import.meta.dirname, "authority.json"), "utf8").replaceAll('"push"', JSON.stringify(event)));
    command.push(sha256(readFileSync(authority)));
  }
  const env = {
    ...gitEnv(cwd), PATH: `${cwd}:${process.env.PATH}`, GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: event,
    HEADER_DATE: headerDate, CONFIG: config.toString(), GITHUB_ACTIONS: "true", GITHUB_REPOSITORY_ID: "1328675674",
    GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/release.yml@refs/heads/main`,
    GITHUB_REPOSITORY: repository, GITHUB_SHA: head, GITHUB_RUN_ATTEMPT: attempt, GITHUB_OUTPUT: output,
    BASE: tag, BASE_SHA: base, FAULT: fault,
  };
  if (wrapper) {
    execFileSync(process.execPath, [join(import.meta.dirname, "../scripts/wax.ts"), "install-preview"], {
      cwd, env: { ...env, RUNNER_TEMP: cwd, WAX_ARCHIVE: process.env.WAX_ARCHIVE },
    });
  }
  const binary = wrapper ? join(cwd, "wax-preview") : planner ?? preview();
  const result = spawnSync(binary, command, { cwd, encoding: "utf8", timeout: 10000, env });
  const notes = join(cwd, "notes.md");
  const binding = join(cwd, "binding.json");
  if (result.error) throw result.error;
  assert(result.stdout, result.stderr);
  const parsed = JSON.parse(result.stdout);
  if (parsed.state === "planned") {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(cwd, "verified"), "utf8"), tag);
    const hash = sha256(readFileSync(notes));
    const raw = readFileSync(binding);
    assert.deepEqual(JSON.parse(raw.toString()), {
      repo: repository, sha: head, tag: `v${parsed.version}`, track: "stable", configuration: sha256(config), notes: hash,
      ...(JSON.parse(config.toString()).tracks[0].onDemand && { previous: tag }),
    });
    assert.equal(readFileSync(output, "utf8"),
      `existing=1\nprevious=${tag}\nversion=${parsed.version}\nnotes_digest=${hash}\nbinding_digest=${sha256(raw)}\n`);
    return { ...parsed, notes: readFileSync(notes, "utf8") };
  }
  assert.equal(result.status, parsed.state === "skip" ? 0 : 1, result.stderr);
  assert(!existsSync(notes));
  assert(!existsSync(binding));
  assert.equal(readFileSync(output, "utf8"), "existing=1\n");
  return parsed;
}

async function plan(...args: Parameters<typeof sharedPlan>) {
  if (!differential) return sharedPlan(...args);
  const actual = nativePlan(args);
  const result = await sharedPlan(...args).catch((error) => {
    assert.equal(actual.state, "reconcile");
    throw error;
  });
  assert.deepEqual(actual, result ? { state: "planned", ...result } : { state: "skip" });
  return result;
}

function payload(t: TestContext, packageName: string) {
  const cwd = scratch(t);
  mkdirSync(join(cwd, "payload"));
  writeFileSync(join(cwd, "payload/notes.md"), "## Changes\n\nReleased ✓\n");
  mkdirSync(join(cwd, "package"));
  writeFileSync(
    join(cwd, "package/package.json"),
    JSON.stringify({ name: packageName, version: "2.0.0", publishConfig: { access: "public" } }),
  );
  execFileSync("tar", ["-czf", "payload/package.tgz", "package"], { cwd });
  return cwd;
}

function npmPin(text: string) {
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

test("registry delivery checks the signed tested tarball against the original plan", (t) => {
  const cwd = payload(t, name);
  const sha = "a".repeat(40);
  const notes = npmPin(readFileSync(join(cwd, "payload/notes.md"), "utf8"));
  const binding = JSON.stringify({ repo, sha, tag: "v2.0.0", track: "stable", notes });
  mkdirSync(join(cwd, "plan"));
  mkdirSync(join(cwd, "tested"));
  copyFileSync(join(cwd, "payload/package.tgz"), join(cwd, "tested/package.tgz"));
  copyFileSync(join(cwd, "payload/notes.md"), join(cwd, "plan/notes.md"));
  writeFileSync(join(cwd, "plan/binding.json"), binding);
  writeFileSync(join(cwd, "authority.json"), JSON.stringify({
    grants: [{ repo, operation: "npm", package: name, workflow: "ci.yml" }],
  }));
  const env = {
    GITHUB_REPOSITORY: repo, GITHUB_SHA: sha, VERSION: "2.0.0", PREVIOUS: "v1.0.0",
    BINDING: npmPin(binding), NOTES_DIGEST: notes, DIGEST: digest(join(cwd, "tested/package.tgz")),
  };
  const before = process.cwd();
  process.chdir(cwd);
  try {
    const verify = (source: string, commit: string, workflow: string) =>
      assert.deepEqual([source, commit, workflow], [repo, sha, "ci.yml"]);
    for (const change of [{ GITHUB_SHA: "b".repeat(40) }, { BINDING: notes }, { NOTES_DIGEST: env.BINDING },
      { DIGEST: "0".repeat(128) }, { VERSION: "2.0.1" }, { PREVIOUS: "v1.0.0\nextra=x" }]) {
      assert.throws(() => delivery({ ...env, ...change }, verify));
    }
    assert.throws(() => delivery(env, () => assert.fail("unsigned")), /unsigned/);
    assert(!existsSync("package.tgz"));
    assert.match(delivery(env, verify), /^version=2\.0\.0\nprevious=v1\.0\.0\n/);
    assert.equal(digest("package.tgz"), env.DIGEST);
  } finally {
    process.chdir(before);
  }
});

function finalize(t: TestContext, scenario: string, repository = repo, packageName = name, operation = "github",
  attempt = "1", reserved = "1", cwd = payload(t, packageName), archives = false) {
  writeFileSync(join(cwd, "events"), "");
  const workspace = repository === "uinaf/react-json-logic";
  const policy = JSON.parse(readFileSync(new URL("./npm-authority.json", import.meta.url), "utf8"));
  policy.grants.push({
    repo, repositoryId: 123, track: "stable", workflow: "release.yml", event: "push",
    signer: "uinaf/.github/.github/workflows/publish-npm.yml", operation: "npm", package: name,
    destination: "", target: "", targetId: 0, path: "",
  });
  if (archives) policy.grants.push({
    ...policy.grants.at(-1), operation: "publish", package: "", signer: `${repo}/.github/workflows/release.yml`,
  });
  const authority = JSON.stringify(policy);
  const config = JSON.stringify({ version: 1, tracks: [{
    name: "stable", prefix: "v", preset: "angular", patch: [], preOne: false, latest: true,
    title: "{tag}", notes: "commits", manifest: "", assets: [], destination: "",
    package: workspace ? "react-json-logic" : name,
    ...(archives && { manifest: "{archive}.sha256", assets: ["tool-{version}.zip"] }),
    ...(workspace && { packageDirectory: "packages/react-json-logic" }),
  }] });
  const notes = npmPin("## Changes\n\nReleased ✓\n");
  const sha = "a".repeat(40);
  const binding = JSON.stringify({
    repo: repository, sha, track: "stable", tag: "v2.0.0", configuration: npmPin(config), notes,
  });
  writeFileSync(join(cwd, "authority.json"), authority);
  writeFileSync(join(cwd, "wax.json"), config);
  writeFileSync(join(cwd, "payload/binding.json"), scenario === "changed-binding" ? `${binding}\n` : binding);
  const env = {
    PATH: process.env.PATH,
    HOME: cwd,
    SCENARIO: scenario,
    ARCHIVES: archives ? "yes" : "",
    OPERATION: operation,
    GITHUB_ACTIONS: "true",
    GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/${workspace ? "ci" : "release"}.yml@refs/heads/main`,
    GITHUB_REPOSITORY_ID: workspace ? "77840024" : "123",
    NOTES_DIGEST: notes,
    GITHUB_RUN_ID: "123",
    GH_TOKEN: "fixture",
    GITHUB_RUN_ATTEMPT: attempt,
    RESERVED_ATTEMPT: reserved,
    GITHUB_REPOSITORY: repository,
    GITHUB_SHA: sha,
    SIGNER_SHA: "b".repeat(40),
    GITHUB_REF: "refs/heads/main",
    GITHUB_EVENT_NAME: "push",
    GITHUB_OUTPUT: join(cwd, "events"),
    PREVIOUS: "v1.0.7",
    VERSION: "2.0.0",
    DIGEST: digest(join(cwd, "payload/package.tgz")),
  };
  const result = runNpm(cwd, env, npmPin(authority), npmPin(binding));
  const events = readFileSync(join(cwd, "events"), "utf8").split("\n").filter(Boolean);
  return { ...result, events };
}

const npmWax = process.env.WAX_NPM;
const npmTest = { skip: !npmWax && !previewEnabled && "Set WAX_NPM or WAX_PREVIEW" };

test("external tracks bind each delivery to the caller, policy, tap and formula", () => {
  const repo = "example/mill";
  const signer = `${repo}/.github/workflows/ci.yml`;
  const env = { GITHUB_REPOSITORY: repo, GITHUB_REPOSITORY_ID: "42", GITHUB_WORKFLOW_REF: `${signer}@refs/heads/main`,
    GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "push" };
  const publish = { repo, repositoryId: 42, track: "stable", workflow: "ci.yml", event: "push", operation: "publish", signer };
  const npm = { ...publish, operation: "npm", package: "@example/mill", signer: "uinaf/.github/.github/workflows/publish-npm.yml" };
  const formula = { ...publish, operation: "formula", target: "example/homebrew-tap", targetId: 24, path: "Formula/mill.rb" };
  const read = (...grants: object[]) => (path: string) => {
    assert.equal(path, "repos/example/.github/contents/release/authority.json?ref=main");
    return Buffer.from(JSON.stringify({ version: 1, grants }));
  };
  const result = trackPolicy(env, read(publish, npm, formula));
  assert.equal(result.targetId, "24");
  const writer = { ...env, EXPECTED_POLICY: result.pin };
  assert.deepEqual(npmPolicy({ ...writer, TRACK_POLICY: result.pin }, read(publish, npm, formula)), result);
  assert.deepEqual(trackPolicy(writer, read({ ...publish, repo: "example/other" }, publish, npm, formula)), result);
  assert.throws(() => trackPolicy(writer, read(publish, npm)));
  assert.throws(() => trackPolicy({ ...env, EXPECTED_POLICY: "" }, read(publish)));
  assert.throws(() => trackPolicy(env, read(publish, publish)));
  assert.throws(() => trackPolicy({ ...env, GITHUB_REPOSITORY: "example/.github" }, read(publish)));
  const cask = { ...formula, operation: "cask", path: "Casks/mill.rb" };
  assert.equal(trackPolicy(env, read(publish, cask)).targetId, "24");
  assert.equal(trackPolicy(env, read(publish, formula, cask)).targetId, "24");
  assert.throws(() => trackPolicy(env, read(publish, formula, { ...cask, targetId: 25 })));
  for (const grant of [formula, cask])
    for (const change of [{ repositoryId: 43 }, { signer: "other" }, { target: "peer/homebrew-tap" }, { path: "Formula/peer.rb" },
      { path: grant === cask ? formula.path : cask.path }, { targetId: 0 }])
      assert.throws(() => trackPolicy(env, read(publish, { ...grant, ...change })));
  const live = formulaPolicy(...(["update", "review"] as const).map(name =>
    readFileSync(join(import.meta.dirname, `../.github/workflows/${name}-formula.yml`), "utf8")) as [string, string]);
  const caller = { repository: repo, repository_id: "42", event_name: "push", ref: "refs/heads/main", workflow_ref: env.GITHUB_WORKFLOW_REF };
  const route = { destination: formula.target, tap: "example/tap", writer: "app", "target-id": "24" };
  assert.equal(live(caller, route)?.writer, formula.target);
  assert.equal(live(caller, { ...route, destination: "uinaf/homebrew-tap" }), null);
  assert.equal(live({ ...caller, event_name: "pull_request" }, route), null);
  const manual = { ...caller, event_name: "workflow_dispatch" };
  assert.equal(live(manual, route)?.writer, formula.target);
  assert.equal(live({ ...manual, repository: "uinaf/mill" }, route), null);

  const dispatched = [publish, npm, formula, cask].map(grant => ({ ...grant, event: "workflow_dispatch" }));
  const run = { ...env, GITHUB_EVENT_NAME: "workflow_dispatch" };
  const policy = trackPolicy(run, read(...dispatched));
  assert.equal(policy.targetId, "24");
  assert.deepEqual(npmPolicy({ ...run, TRACK_POLICY: policy.pin }, read(...dispatched)), policy);
  for (const index of dispatched.keys())
    for (const event of ["push", "schedule", "pull_request", ""])
      assert.throws(() => trackPolicy(run, read(...dispatched.with(index, { ...dispatched[index], event }))), /expects another event/);
  assert.throws(() => trackPolicy(env, read(...dispatched)), /expects another event/);
});

test("a manual run starts every release workflow and then fails on a mistake", () => {
  type Step = { if?: string; run?: string };
  function jobs(workflow: string) {
    const source = readFileSync(join(import.meta.dirname, `../.github/workflows/${workflow}.yml`), "utf8");
    return (load(source) as { jobs: Record<string, { if: string; steps: Step[] }> }).jobs;
  }
  function runs(expression: string, event_name: string, ref: string, version = "") {
    const context: data.Dictionary = JSON.parse(JSON.stringify({
      github: { event_name, ref, repository: "example/mill", repository_owner: "example" },
      inputs: { policy: "sha256:fixture" }, steps: { plan: { outputs: { version } } },
    }), data.reviver);
    const { tokens } = new Lexer(expression).lex();
    return new Evaluator(new Parser(tokens, ["github", "inputs", "steps"], []).parse(), context).evaluate().coerceString() === "true";
  }
  const main = "refs/heads/main";
  const others = ["refs/heads/topic", "refs/tags/v1.0.0", "refs/tags/main"];
  for (const [workflow, name] of [["plan-track", "plan"], ["publish-track", "prepare"], ["publish-npm", "package"],
    ["audit-formula", "prepare"], ["update-cask", "prepare"]]) {
    const { if: gate } = jobs(workflow)[name];
    for (const ref of [main, ...others]) {
      assert.equal(runs(gate, "push", ref), ref === main, workflow);
      // A skipped job would look like success.
      assert.equal(runs(gate, "workflow_dispatch", ref), true, workflow);
      for (const event of ["pull_request", "schedule"]) assert.equal(runs(gate, event, ref), false, workflow);
    }
  }
  const notice = jobs("plan-track").plan.steps.find(step => step.run?.includes("Nothing to release"))?.if ?? "";
  assert.equal(runs(notice, "workflow_dispatch", main), true);
  assert.equal(runs(notice, "workflow_dispatch", main, "1.2.3"), false);
  assert.equal(runs(notice, "push", main), false);
  // Signing reads secrets, so no other run starts that job. The second job fails those.
  const { sign, refuse } = jobs("sign-app");
  for (const event of ["push", "workflow_dispatch", "pull_request", "schedule"]) {
    for (const ref of [main, ...others]) {
      const allowed = ref === main && (event === "push" || event === "workflow_dispatch");
      assert.equal(runs(sign.if, event, ref), allowed);
      assert.equal(runs(refuse.if, event, ref), !allowed);
    }
  }
  const refused = spawnSync("bash", ["-e", "-c", refuse.steps[0].run ?? ""], { encoding: "utf8" });
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /^::error::Only a push to main or a manual run on main can sign an app/);
});

test("a manual run outside main or without the planner's policy is refused", (t) => {
  const bundled = readFileSync(join(import.meta.dirname, "authority.json"));
  const local = { GITHUB_REPOSITORY: "uinaf/recall", GITHUB_REPOSITORY_ID: "1504695109", POLICY: sha256(bundled),
    GITHUB_WORKFLOW_REF: "uinaf/recall/.github/workflows/release.yml@refs/heads/main", GITHUB_REF: "refs/heads/main" };
  const signer = "example/mill/.github/workflows/release.yml";
  const grant = { repo: "example/mill", repositoryId: 42, track: "stable", workflow: "release.yml", operation: "publish", signer };
  const external = { GITHUB_REPOSITORY: grant.repo, GITHUB_REPOSITORY_ID: "42", GITHUB_WORKFLOW_REF: `${signer}@refs/heads/main`,
    GITHUB_REF: "refs/heads/main" };
  for (const caller of [local, external]) {
    const read = (event: string) => () => Buffer.from(JSON.stringify({ version: 1, grants: [{ ...grant, event }] }));
    const manual = { ...caller, GITHUB_EVENT_NAME: "workflow_dispatch" };
    const { pin } = trackPolicy(manual, read("workflow_dispatch"));
    assert.equal(trackPolicy({ ...manual, EXPECTED_POLICY: pin }, read("workflow_dispatch")).pin, pin);
    assert.throws(() => trackPolicy({ ...manual, EXPECTED_POLICY: "" }, read("workflow_dispatch")), /Pass the policy output of plan-track/);
    for (const ref of ["refs/heads/topic", "refs/tags/v1.0.0", "refs/tags/main"])
      assert.throws(() => trackPolicy({ ...manual, GITHUB_REF: ref }, read("workflow_dispatch")), /Only main can release/);
    assert.throws(() => npmPolicy({ ...manual, TRACK_POLICY: "" }, read("workflow_dispatch")), /as track-policy/);
  }
  // A push from uinaf may still leave the policy out.
  assert.equal(trackPolicy({ ...local, GITHUB_EVENT_NAME: "push", EXPECTED_POLICY: "" }, () => assert.fail()).pin, local.POLICY);
  const cwd = scratch(t);
  const run = spawnSync(process.execPath, [join(import.meta.dirname, "track-policy.ts")],
    { cwd, encoding: "utf8", env: { ...local, GITHUB_EVENT_NAME: "workflow_dispatch", EXPECTED_POLICY: "" } });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /^::error::Pass the policy output of plan-track to this workflow$/m);
});

test("combined npm jobs pin the bundled grants independently of the caller", (t) => {
  const source = readFileSync(join(import.meta.dirname, "../.github/workflows/publish-npm.yml"), "utf8");
  type Step = { run?: string; env?: Record<string, string> };
  const { jobs } = load(source) as { jobs: Record<string, { steps: Step[] }> };
  const actual = readFileSync(join(import.meta.dirname, "authority.json"), "utf8");
  const pin = npmPin(actual);
  for (const key of ["package", "npm", "inspect"]) {
    const env = jobs[key].steps.find(step => step.run === "node tools/release/npm-policy.ts")?.env;
    assert.equal(env?.POLICY, pin, key);
    assert.equal(env?.TRACK_POLICY, "${{ inputs.track-policy }}");
  }
  const cwd = scratch(t);
  for (const file of ["npm-policy.ts", "track-policy.ts"]) copyFileSync(join(import.meta.dirname, file), join(cwd, file));
  const policy = JSON.parse(actual);
  const grant = policy.grants.find((g: {repo: string}) => g.repo === "uinaf/wax");
  policy.grants.push({ ...grant, operation: "npm", package: "@uinaf/sample",
    signer: "uinaf/.github/.github/workflows/publish-npm.yml" });
  const bytes = JSON.stringify(policy);
  const fixture = npmPin(bytes);
  writeFileSync(join(cwd, "authority.json"), bytes);
  const run = (expected: string, track: string, repo = grant.repo) => spawnSync(process.execPath,
    ["--input-type=module", "-e", `import { npmPolicy } from "./npm-policy.ts";
      npmPolicy(process.env, () => { throw Error("unexpected owner read"); });`],
    { cwd, encoding: "utf8", env: { GITHUB_REPOSITORY: repo, GITHUB_REPOSITORY_ID: String(grant.repositoryId),
      POLICY: expected, TRACK_POLICY: track, EXPECTED_POLICY: fixture } });
  assert.equal(run(fixture, fixture).status, 0);
  assert.notEqual(run(pin, fixture).status, 0);
  assert.notEqual(run(fixture, pin).status, 0);
  assert.notEqual(run(fixture, fixture, "uinaf/recall").status, 0);
});

test("planning and publication use the same independently pinned owner grants", () => {
  const pin = `sha256:${createHash("sha256").update(readFileSync(join(import.meta.dirname, "authority.json"))).digest("hex")}`;
  type Step = { uses?: string; run?: string; env?: Record<string, string> };
  function jobs(name: string) {
    const source = readFileSync(join(import.meta.dirname, `../.github/workflows/${name}.yml`), "utf8");
    return (load(source) as { jobs: Record<string, { steps: Step[]; env: Record<string, string> }> }).jobs;
  }
  const steps = jobs("plan-track").plan.steps;
  const copy = steps.findIndex(step => step.run === "node tools/release/track-policy.ts");
  const plan = steps.findIndex(step => step.run === 'wax plan-track stable project "$POLICY"');
  const setup = steps.findIndex(step => step.uses?.startsWith("uinaf/wax/setup/pinned@"));
  assert(setup >= 0 && setup < copy && copy < plan);
  assert(!steps.some(s => s.uses?.startsWith("actions/setup-node@") || s.run?.includes("install-preview")));
  assert.equal(steps[copy].env?.POLICY, pin);
  assert.equal(steps[plan].env?.POLICY, "${{ steps.authority.outputs.pin || steps.npm-authority.outputs.pin }}");
  const publisher = jobs("publish-track");
  for (const job of [publisher.prepare, jobs("verify").release]) {
    assert(job.steps.some(step => step.uses === steps[setup].uses));
  }
  for (const job of ["prepare", "publish", "inspect"]) assert.equal(publisher[job].env.POLICY, pin);
});

test("each publication job installs the same pinned Wax before reading payloads", () => {
  type Step = { uses?: string; run?: string; with?: { path?: string } };
  const source = readFileSync(join(import.meta.dirname, "../.github/workflows/publish-track.yml"), "utf8");
  const { jobs } = load(source) as { jobs: Record<string, { steps: Step[] }> };
  const pin = jobs.prepare.steps.find(s => s.uses?.startsWith("uinaf/wax/setup/pinned@"))?.uses;
  assert(pin && /^uinaf\/wax\/setup\/pinned@[a-f0-9]{40}$/.test(pin));
  for (const job of ["prepare", "publish", "inspect"]) {
    const { steps } = jobs[job];
    const install = steps.findIndex(s => s.uses === pin);
    const payload = steps.findIndex(s => s.with?.path === "payload");
    const authority = steps.findIndex(s => s.run === "node tools/release/track-policy.ts payload/authority.json");
    const args = job === "prepare" ? "" : ' "$PLAN"';
    const command = steps.findIndex(s => s.run === `wax ${job}-track "$POLICY" "$BINDING"${args}`);
    assert(install >= 0 && install < payload && payload < authority && authority < command, job);
    assert(!steps.some(s => s.uses?.startsWith("actions/setup-node@") || s.run?.includes("install-preview")));
  }
});

test("each Linux tap job installs the planner's Wax once before handling tap inputs", () => {
  type Step = { uses?: string; run?: string; with?: { path?: string } };
  function jobs(name: string) {
    const source = readFileSync(join(import.meta.dirname, `../.github/workflows/${name}.yml`), "utf8");
    return (load(source) as { jobs: Record<string, { steps: Step[]; "runs-on": string }> }).jobs;
  }
  const pin = jobs("plan-track").plan.steps.find(s => s.uses?.startsWith("uinaf/wax/setup/pinned@"));
  assert(pin);
  for (const name of ["audit-formula", "review-formula", "update-formula", "update-cask"]) {
    for (const [job, { steps, "runs-on": runner }] of Object.entries(jobs(name))) {
      if (!steps) continue;
      const installs = steps.filter(s => s.uses?.startsWith("uinaf/wax/"));
      if (runner.startsWith("macos-")) {
        assert.deepEqual(installs, []);
        continue;
      }
      assert.deepEqual(installs, [pin], `${name}/${job}`);
      assert(!steps.some(s => s.uses?.startsWith("actions/setup-node@")));
      const input = steps.findIndex(s => s.uses?.startsWith("actions/download-artifact@") ||
        s.with?.path === "homebrew-tap" || s.run?.startsWith("node scripts/"));
      assert(steps.indexOf(installs[0]) < input);
    }
  }
});

test("cask staging restores the planner and only pushes a changed, audited proposal", () => {
  type Step = { run: string; if: string; env: Record<string, string>; with: Record<string, string> };
  type Job = { if: string; env: Record<string, string>; steps: Step[] };
  const workflow = load(readFileSync(join(import.meta.dirname, "../.github/workflows/update-cask.yml"), "utf8")) as {
    jobs: { prepare: Job; write: Job };
  };
  const { prepare, write } = workflow.jobs;
  const pin = `sha256:${createHash("sha256").update(readFileSync(join(import.meta.dirname, "authority.json"))).digest("hex")}`;
  assert.match(prepare.if, /github.repository_id == '1330848886'/);
  assert.match(prepare.if, /github.repository_owner != 'uinaf' && inputs.policy != ''/);
  assert.match(write.if, /needs.prepare.outputs.destination == format\('\{0\}\/homebrew-tap', github.repository_owner\)/);
  assert.match(write.if, /github.repository_owner == 'uinaf' \|\| needs.prepare.outputs.target-id != ''/);
  for (const job of [prepare, write]) {
    assert.deepEqual(job.env, {
      POLICY: pin, BINDING: "${{ inputs.binding }}", VERSION: "${{ inputs.version }}",
      ...(job === write && { TAP_REPOSITORY: "${{ needs.prepare.outputs.destination }}", TAP_ID: "${{ needs.prepare.outputs.target-id }}" }),
    });
    const steps = job.steps;
    const notes = steps.findIndex(s => s.with?.path === "payload");
    assert(notes > 0 && notes < steps.findIndex(s => s.run?.startsWith("node scripts/wax.ts cask")));
    assert.deepEqual(steps[notes].with, { "artifact-ids": "${{ inputs.notes-id }}", path: "payload", "merge-multiple": true });
  }
  assert.deepEqual(prepare.steps.map(s => s.run).filter(cmd => cmd?.startsWith("node ")),
    ["node scripts/cask.ts check", "node release/track-policy.ts", "node scripts/wax.ts cask route", "node scripts/cask.ts verify-signed", "node scripts/wax.ts cask prepare"]);
  const [stage, , , push, , readback] = write.steps.slice(-7);
  assert.equal(stage.run, "node scripts/wax.ts cask stage");
  assert.equal(stage.env.ORIGINAL, "${{ needs.prepare.outputs.original }}");
  assert.equal(stage.env.PROPOSAL, "${{ needs.prepare.outputs.proposal }}");
  assert.equal(push.if, "steps.stage.outputs.state == 'changed'");
  assert.equal(push.with.repository, "${{ needs.prepare.outputs.destination }}");
  assert.equal(readback.if, push.if);
  assert.equal(readback.run, "node scripts/wax.ts cask readback");
  assert.equal(readback.env.BASE, "${{ steps.stage.outputs.base }}");
  assert.equal(readback.env.TAP_OID, "${{ steps.commit.outputs.pushed-oid }}");
});

function formulaPolicy(source: string, reviewSource: string) {
  function field(value: unknown, key: string): unknown {
    assert(value && typeof value === "object" && Object.hasOwn(value, key), key);
    return Reflect.get(value, key);
  }
  const workflow = load(source);
  const inputs = field(field(field(workflow, "on"), "workflow_call"), "inputs");
  assert(inputs && typeof inputs === "object");
  assert.deepEqual(Object.keys(inputs), ["policy", "version", "notes-id", "binding"]);
  assert.deepEqual(field(inputs, "policy"), { type: "string" });
  for (const key of ["version", "notes-id", "binding"]) assert.equal(field(field(inputs, key), "required"), true);
  const jobs = field(workflow, "jobs");
  const auditJobs = field(load(readFileSync(join(import.meta.dirname, "../.github/workflows/audit-formula.yml"), "utf8")), "jobs");
  const prepare = field(auditJobs, "prepare");
  const audit = field(auditJobs, "audit");
  const write = field(jobs, "write");
  const pin = `sha256:${createHash("sha256").update(readFileSync(join(import.meta.dirname, "authority.json"))).digest("hex")}`;
  for (const job of [prepare, write]) {
    assert.partialDeepStrictEqual(field(job, "env"), {
      POLICY: pin, BINDING: "${{ inputs.binding }}", VERSION: "${{ inputs.version }}",
    });
    const steps = field(job, "steps");
    assert(Array.isArray(steps));
    const notes = steps.findIndex(step => step.uses?.startsWith("actions/download-artifact@"));
    const authority = steps.findIndex(step => step.run === "node release/track-policy.ts");
    assert(authority > notes && authority < steps.findIndex(step => step.run?.startsWith("node scripts/wax.ts formula")));
    assert.equal(steps[authority].env.EXPECTED_POLICY, "${{ inputs.policy }}");
    assert(notes > 0 && notes < steps.findIndex(step => step.run?.startsWith("node scripts/wax.ts formula")));
    // Only an isolated tap review has no binding.
    for (const step of [steps[notes - 1], steps[notes], steps[authority]])
      assert.equal(step.if, job === prepare ? "inputs.binding != ''" : undefined);
    assert.deepEqual(steps[notes].with, { "artifact-ids": "${{ inputs.notes-id }}", path: "payload", "merge-multiple": true });
  }
  const reviewJobs = field(load(reviewSource), "jobs");
  const isolated = field(reviewJobs, "audit");
  assert(isolated && typeof isolated === "object" && !("secrets" in isolated));
  const review = field(reviewJobs, "review");
  assert.equal(field(isolated, "uses"), "$/.github/workflows/audit-formula.yml");
  assert.deepEqual(field(isolated, "with"), { version: "${{ inputs.version }}", "notes-id": "", binding: "" });
  assert.deepEqual(field(review, "needs"), ["audit", "isolation"]);
  assert.deepEqual(field(field(reviewJobs, "isolation"), "permissions"), { contents: "read", attestations: "read" });
  assert(!reviewSource.includes("secrets."));
  function repository(job: unknown, action: string, branch = "main") {
    const steps = field(job, "steps");
    assert(Array.isArray(steps));
    const matches = steps.filter(step => step.uses?.startsWith(action) && step.with?.path === "homebrew-tap");
    assert.equal(matches.length, 1);
    const options = field(matches[0], "with");
    assert.equal(field(options, action === "actions/checkout@" ? "ref" : "branch"), branch);
    if (branch === "wax-review") assert.equal(field(options, "github-token"), "${{ github.token }}");
    return field(options, "repository");
  }
  const checkout = repository(prepare, "actions/checkout@");
  const stage = repository(write, "actions/checkout@");
  const steps = field(write, "steps");
  assert(Array.isArray(steps));
  const token = steps.find(step => step.id === "token");
  const push = repository(write, "pgaskin/push-signed-commits@", "${{ steps.candidate.outputs.branch }}");
  const reviewCheckout = repository(review, "actions/checkout@");
  const reviewPush = repository(review, "pgaskin/push-signed-commits@", "wax-review");
  const peer = repository(field(reviewJobs, "isolation"), "actions/checkout@");
  return (github: Record<string, string>, route: Record<string, string>) => {
    const context: data.Dictionary = JSON.parse(JSON.stringify({
      github: { repository_owner: github.repository.split("/")[0], ...github },
      inputs: { policy: route["target-id"] ? "sha256:fixture" : "" }, steps: { route: { outputs: route } },
      needs: { prepare: { outputs: route }, audit: { outputs: { destination: route.destination, proposal: "bytes" } } },
    }), data.reviver);
    function evaluate(expression: unknown) {
      assert(typeof expression === "string");
      const tokens = new Lexer(expression.replace(/^\$\{\{|\}\}$/g, "")).lex().tokens;
      return new Evaluator(new Parser(tokens, ["github", "steps", "needs", "inputs"], []).parse(), context).evaluate().coerceString();
    }
    if (evaluate(field(prepare, "if")) !== "true") return null;
    const destination = evaluate(checkout);
    const tap = evaluate(field(field(audit, "env"), "TAP"));
    if (evaluate(field(isolated, "if")) === "true") {
      assert.equal(evaluate(field(write, "if")), "false");
      if (evaluate(field(review, "if")) !== "true") return null;
      assert.equal(evaluate(field(field(audit, "outputs"), "destination")), github.repository);
      assert.equal(evaluate(reviewCheckout), destination);
      assert.notEqual(evaluate(peer), destination);
      return { destination, tap, writer: evaluate(reviewPush) };
    }
    if (evaluate(field(write, "if")) !== "true") return null;
    assert.equal(evaluate(stage), destination);
    assert.equal(evaluate(field(field(write, "env"), "TAP_REPOSITORY")), destination);
    assert.equal(`${evaluate(token.with.owner)}/${evaluate(token.with.repositories)}`, destination);
    return { destination, tap, writer: evaluate(push) };
  };
}

test("manual formula commands pin the review policy and require dispatch", () => {
  const pin = sha256(readFileSync(join(import.meta.dirname, "formula-reviews.json")));
  for (const mode of ["route", "prepare", "stage", "readback", "reject-peer"]) {
    assert.deepEqual(formulaReviewArgs(mode, "workflow_dispatch"), ["formula", mode === "reject-peer" ? "stage" : mode, pin]);
    for (const event of [undefined, "push", "pull_request"]) assert.throws(() => formulaReviewArgs(mode, event));
  }
});

test("the canary release grant and App token select only the primary canary tap", () => {
  const source = readFileSync(join(import.meta.dirname, "../.github/workflows/update-formula.yml"), "utf8");
  const live = formulaPolicy(source, readFileSync(join(import.meta.dirname, "../.github/workflows/review-formula.yml"), "utf8"));
  const { grants } = JSON.parse(readFileSync(join(import.meta.dirname, "authority.json"), "utf8"));
  const repository = "uinaf/wax-canary";
  const signer = `${repository}/.github/workflows/release.yml`;
  const destination = "uinaf/homebrew-wax-canary";
  assert.deepEqual(grants.filter((g: Record<string, string>) => g.repo === repository && g.operation === "formula"), [{
    repo: repository, repositoryId: 1514157219, track: "stable", workflow: "release.yml", event: "push", signer,
    operation: "formula", package: "", destination: "tap", target: destination, targetId: 1514157212, path: "Formula/wax-canary.rb",
  }]);
  const caller = { repository, repository_id: "1514157219", event_name: "push", ref: "refs/heads/main", workflow_ref: `${signer}@refs/heads/main` };
  const route = { destination, tap: "uinaf/wax-canary", writer: "app" };
  assert.deepEqual(live(caller, route), { destination, tap: route.tap, writer: destination });
  for (const other of ["uinaf/homebrew-tap", "uinaf/homebrew-wax-canary-secondary", "altaywtf/homebrew-wax-canary"]) {
    assert.equal(live(caller, { ...route, destination: other }), null);
  }
});

const tapWax = process.env.WAX_TAP;
test("formula callers stay within their authorized checkout, audit and signed destination", {
  skip: !tapWax && !previewEnabled && "Set WAX_TAP or WAX_PREVIEW",
}, (t) => {
  const source = readFileSync(join(import.meta.dirname, "../.github/workflows/update-formula.yml"), "utf8");
  const live = formulaPolicy(source, readFileSync(join(import.meta.dirname, "../.github/workflows/review-formula.yml"), "utf8"));
  const cwd = scratch(t);
  const gh = join(cwd, "gh");
  copyFileSync(new URL("./planner-gh.fixture.ts", import.meta.url), gh);
  chmodSync(gh, 0o755);
  const output = join(cwd, "output");
  mkdirSync(join(cwd, "release"));
  copyFileSync(join(import.meta.dirname, "authority.json"), join(cwd, "authority.json"));
  copyFileSync(join(import.meta.dirname, "formula-reviews.json"), join(cwd, "release/formula-reviews.json"));
  for (const [repository, repository_id, destination, tapId] of [
    ["uinaf/recall", "1504695109", "uinaf/homebrew-tap", "1162945096"],
    ["uinaf/git-ship", "1504674175", "uinaf/homebrew-tap", "1162945096"],
    ["uinaf/wax-canary", "1514157219", "uinaf/homebrew-wax-canary", "1514157212"],
    ["uinaf/homebrew-wax-canary", "1514157212", "uinaf/homebrew-wax-canary", "1514157212"],
    ["uinaf/homebrew-wax-canary-secondary", "1514482893", "uinaf/homebrew-wax-canary-secondary", "1514482893"],
    ["altaywtf/homebrew-wax-canary", "1514727698", "altaywtf/homebrew-wax-canary", "1514727698"],
  ]) {
    const review = repository === destination;
    const caller = {
      repository, repository_id, event_name: review ? "workflow_dispatch" : "push", ref: "refs/heads/main",
      workflow_ref: `${repository}/.github/workflows/${review ? "formula" : "release"}.yml@refs/heads/main`,
    };
    const routeArgs = review ? formulaReviewArgs("route", caller.event_name)
      : ["formula", "route", sha256(readFileSync(join(cwd, "authority.json")))];
    const resolve = (id: string, fault = "") => {
      writeFileSync(output, "");
      const args = fault === "bare" ? ["formula", "route"] : routeArgs;
      const result = spawnSync(tapWax ?? preview(), args, { cwd, encoding: "utf8", env: {
        PATH: `${cwd}:${process.env.PATH}`, GITHUB_ACTIONS: "true", GITHUB_OUTPUT: output,
        GITHUB_REPOSITORY: repository, GITHUB_REPOSITORY_ID: repository_id, GITHUB_SHA: "a".repeat(40),
        GITHUB_REF: caller.ref, GITHUB_WORKFLOW_REF: caller.workflow_ref, GITHUB_EVENT_NAME: caller.event_name,
        EXPECTED_TAP: destination, TAP_ID: id, FAULT: fault,
      } });
      if (fault === "bare") {
        assert(result.status !== null && result.status !== 0, result.stderr);
      } else {
        const allowed = id === tapId && !fault;
        assert.equal(result.status, allowed ? 0 : 1, result.stderr);
        assert.equal(JSON.parse(result.stdout).state, allowed ? "complete" : "conflict");
      }
      return readFileSync(output, "utf8");
    };
    assert.equal(resolve("1"), "");
    assert.equal(resolve(tapId, "bare"), "");
    assert.equal(resolve(tapId, "tap-name"), "");
    if (review) {
      assert.equal(resolve(tapId, "source-name"), "");
      assert.equal(resolve(tapId, "source-id"), "");
    }
    const route = Object.fromEntries(resolve(tapId).trim().split("\n").map(line => line.split("=")));
    const tap = destination.replace("/homebrew-", "/");
    assert.deepEqual(route, { destination, tap, writer: review ? "review" : "app" });
    assert.deepEqual(live(caller, route), { destination, tap, writer: destination });
    assert.equal(live(caller, { ...route, destination: "other/homebrew-tap" }), null);
    if (!review) {
      const other = destination === "uinaf/homebrew-tap" ? "uinaf/homebrew-wax-canary" : "uinaf/homebrew-tap";
      assert.equal(live(caller, { ...route, destination: other }), null);
      assert.equal(live(caller, { ...route, writer: "review" }), null);
      assert.deepEqual(live({ ...caller, event_name: "workflow_dispatch" }, route), { destination, tap, writer: destination });
    }
    if (review) {
      const foreign = repository.startsWith("altaywtf/") ? "uinaf/homebrew-wax-canary" : "altaywtf/homebrew-wax-canary";
      assert.equal(live(caller, { ...route, destination: foreign }), null);
      assert.equal(live({ ...caller, repository: foreign, workflow_ref: caller.workflow_ref.replace(repository, foreign) }, route), null);
    }
    for (const change of [{ repository_id: "1" }, { event_name: "pull_request" }, { ref: "refs/heads/topic" },
      { workflow_ref: "other" }, { repository: "fixture-east/recall" }]) {
      assert.equal(live({ ...caller, ...change }, route), null);
    }
  }
});

test("app writers use only their protected environment and scoped signing step", () => {
  for (const [file, job, keys, environment] of [
    ["sign-app", "sign", ["APPLE_DEVELOPER_ID_CERTIFICATE_P12_BASE64", "APPLE_DEVELOPER_ID_CERTIFICATE_PASSWORD",
      "APPLE_NOTARY_API_KEY_P8_BASE64", "APPLE_NOTARY_API_KEY_P8", "APPLE_NOTARY_API_KEY_ID", "APPLE_NOTARY_API_ISSUER_ID"],
      "${{ inputs.environment }}"],
    ["update-cask", "write", ["HOMEBREW_APP_PRIVATE_KEY"], "release"],
  ] as const) {
    const source = readFileSync(join(import.meta.dirname, `../.github/workflows/${file}.yml`), "utf8");
    const workflow = load(source);
    assert(workflow && typeof workflow === "object" && "on" in workflow && "jobs" in workflow);
    const trigger = workflow.on;
    assert(trigger && typeof trigger === "object" && "workflow_call" in trigger);
    const call = trigger.workflow_call;
    assert(call && typeof call === "object");
    const declared = Object.fromEntries(keys.map(key => [key, { required: key.startsWith("APPLE_DEVELOPER_ID_") }]));
    const secrets = ("secrets" in call ? call.secrets : {}) as Record<string, { required: boolean }>;
    assert.deepEqual(Object.fromEntries(Object.entries(secrets).map(([key, { required }]) => [key, { required }])), declared);
    assert(workflow.jobs && typeof workflow.jobs === "object");
    for (const [name, value] of Object.entries(workflow.jobs)) {
      const refs = [...JSON.stringify(value).matchAll(/secrets\.(\w+)/g)].map(match => match[1]);
      assert.deepEqual(refs.sort(), name === job ? [...keys].sort() : []);
      if (refs.length) {
        const { steps } = value as { steps: { run?: string }[] };
        assert.deepEqual(steps.filter(step => JSON.stringify(step).includes("secrets.")).map(step => step.run ?? (step as { id?: string }).id),
          [file === "sign-app" ? "./signer sign" : "token"]);
      }
    }
    assert.partialDeepStrictEqual(workflow.jobs, { [job]: { environment: { name: environment } } });
  }
});

test("only release writers get a tap-scoped token after staging, and only external owners may use a key", () => {
  for (const kind of ["formula", "cask"]) {
    const source = readFileSync(join(import.meta.dirname, `../.github/workflows/update-${kind}.yml`), "utf8");
    const workflow = load(source) as { on: { workflow_call: { secrets?: Record<string, { required: boolean }> } }; jobs: Record<string, {
      permissions: Record<string, string>; steps: { id: string; if: string; uses: string; run: string; with: Record<string, string>; env: Record<string, string> }[];
    }> };
    const key = "${{ github.repository_owner != 'uinaf' && secrets.HOMEBREW_APP_PRIVATE_KEY || '' }}";
    const { secrets = {} } = workflow.on.workflow_call;
    assert.deepEqual(Object.keys(secrets), ["HOMEBREW_APP_PRIVATE_KEY"]);
    assert.equal(secrets.HOMEBREW_APP_PRIVATE_KEY.required, false);
    assert.equal(source.split("secrets.").length - 1, 1);
    for (const [name, job] of Object.entries(workflow.jobs))
      assert.equal(job.permissions["id-token"], name === "write" ? "write" : undefined);
    const [stage, token, candidate, push, promote, readback, cleanup] = workflow.jobs.write.steps.slice(-7);
    assert.equal(cleanup.if, "always() && steps.candidate.outcome == 'success'");
    assert.equal(cleanup.run, "bash scripts/tap.sh cleanup");
    assert.equal(stage.id, "stage");
    for (const step of [token, candidate, push, promote, readback])
      assert.equal(step.if, "steps.stage.outputs.state == 'changed'");
    assert.match(token.uses, /^actions\/create-github-app-token@[a-f0-9]{40}$/);
    assert.deepEqual(token.with, {
      "client-id": "${{ github.repository_owner == 'uinaf' && vars.UINAF_HOMEBREW_CLIENT_ID || vars.HOMEBREW_CLIENT_ID }}",
      "private-key": key, owner: "${{ github.repository_owner }}",
      repositories: kind === "cask" ? "homebrew-tap"
        : "${{ needs.prepare.outputs.destination == 'uinaf/homebrew-wax-canary' && 'homebrew-wax-canary' || 'homebrew-tap' }}",
      "permission-contents": "write",
    });
    assert.equal(candidate.run, "bash scripts/tap.sh create");
    assert.equal(push.with.branch, "${{ steps.candidate.outputs.branch }}");
    assert.equal(push.with["github-token"], "${{ steps.token.outputs.token }}");
    assert.equal(promote.run, "bash scripts/tap.sh promote");
    assert.equal(promote.env.TAP_OID, readback.env.TAP_OID);
    assert.equal(promote.env.BASE, readback.env.BASE);
  }
});

test("only an audited, freshly staged formula can reach the signed push", () => {
  const source = readFileSync(join(import.meta.dirname, "../.github/workflows/update-formula.yml"), "utf8");
  const workflow = load(source);
  const audit = readFileSync(join(import.meta.dirname, "../.github/workflows/audit-formula.yml"), "utf8");
  const preserve = audit.indexOf('git clone --local --no-hardlinks . "$RUNNER_TEMP/formula-tools"');
  const setup = audit.indexOf("Homebrew/actions/setup-homebrew@");
  assert(preserve >= 0 && preserve < setup);
  assert(audit.indexOf('node "$RUNNER_TEMP/formula-tools/scripts/cask.ts" audit-formula') > setup);
  assert(!audit.includes("id-token") && !audit.includes("secrets."));
  assert(workflow && typeof workflow === "object" && "jobs" in workflow);
  const jobs = workflow.jobs;
  assert(jobs && typeof jobs === "object" && "write" in jobs);
  const write = jobs.write;
  assert(write && typeof write === "object" && "steps" in write && Array.isArray(write.steps));
  assert.partialDeepStrictEqual(write, {
    needs: "prepare",
    permissions: { contents: "read", attestations: "read" },
    environment: { name: "release" },
  });
  assert.partialDeepStrictEqual(jobs, {
    prepare: { uses: "$/.github/workflows/audit-formula.yml", permissions: { contents: "read", attestations: "read" } },
  });
  assert.partialDeepStrictEqual(load(audit), { jobs: {
    prepare: { permissions: { contents: "read", attestations: "read" } },
    audit: { needs: "prepare", permissions: { contents: "read" }, outputs: {
      proposal: "${{ needs.prepare.outputs.proposal }}",
      original: "${{ needs.prepare.outputs.original }}",
    } },
  } });
  const [stage, , , push, , readback] = write.steps.slice(-7);
  assert.equal(stage.run, "node scripts/wax.ts formula stage");
  assert.equal(stage.env.ORIGINAL, "${{ needs.prepare.outputs.original }}");
  assert.equal(stage.env.PROPOSAL, "${{ needs.prepare.outputs.proposal }}");
  assert.equal(push.if, "steps.stage.outputs.state == 'changed'");
  assert.match(push.uses, /^pgaskin\/push-signed-commits@[a-f0-9]{40}$/);
  assert.equal(push.with.repository, "${{ needs.prepare.outputs.destination }}");
  assert.equal(readback.if, push.if);
  assert.equal(readback.run, "node scripts/wax.ts formula readback");
  assert.equal(readback.env.TAP_OID, "${{ steps.commit.outputs.pushed-oid }}");
  assert.equal(readback.env.BASE, "${{ steps.stage.outputs.base }}");
  assert.equal(readback.env.PROPOSAL, stage.env.PROPOSAL);
});

test("npm grants come from the caller's owner and stay fixed through publication", () => {
  const repo = "example/library";
  const env = { GITHUB_REPOSITORY: repo, GITHUB_REPOSITORY_ID: "4321",
    GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/ci.yml@refs/heads/main` };
  const grant = { repo, repositoryId: 4321, workflow: "ci.yml", operation: "npm", track: "stable",
    event: "push", package: "@example/library", signer: "uinaf/.github/.github/workflows/publish-npm.yml" };
  const bytes = Buffer.from(JSON.stringify({ version: 1, grants: [grant] }));
  const result = npmPolicy(env, path => {
    assert.equal(path, "repos/example/.github/contents/release/npm-authority.json?ref=main");
    return bytes;
  });
  assert.equal(result.pin, sha256(bytes));
  const writer = { ...env, EXPECTED_POLICY: result.pin };
  assert.deepEqual(npmPolicy(writer, () => bytes), result);
  assert.throws(() => npmPolicy({ ...env, EXPECTED_POLICY: "" }, () => bytes), /policy changed/);
  assert.deepEqual(npmPolicy({ ...env, PLANNED_POLICY: "" }, () => bytes), result);
  assert.throws(() => npmPolicy({ ...env, PLANNED_POLICY: sha256(Buffer.from("other")) }, () => bytes), /policy changed/);
  const other = { ...grant, repo: "example/other", repositoryId: 4322, package: "@example/other" };
  assert.deepEqual(npmPolicy(writer, () => Buffer.from(JSON.stringify({version: 1, grants: [other, grant]}, null, 2))), result);
  assert.throws(() => npmPolicy(writer, () => Buffer.from(JSON.stringify({
    version: 1, grants: [{ ...grant, package: "@example/changed" }],
  }))), /policy changed/);
  assert.throws(() => npmPolicy({ ...env, GITHUB_REPOSITORY: "example/.GitHub" }, () => bytes), /own its own policy/);
  for (const change of [{ repo: "other/library" }, { repositoryId: 4 }, { workflow: "release.yml" },
    { signer: "other/tools/.github/workflows/publish-npm.yml" }, { event: "pull_request" }]) {
    assert.throws(() => npmPolicy(env, () => Buffer.from(JSON.stringify({ version: 1, grants: [{ ...grant, ...change }] }))));
  }
  const config = (name: string) => ({ version: 1, tracks: [{ name: "stable", package: name }] });
  assert.equal(packageTarget(repo, config(grant.package), bytes).name, grant.package);
  assert.throws(() => packageTarget(repo, config("@other/library"), bytes));
  const internal = JSON.parse(readFileSync(new URL("./npm-authority.json", import.meta.url), "utf8")).grants[0];
  npmPolicy({ GITHUB_REPOSITORY: internal.repo, GITHUB_REPOSITORY_ID: String(internal.repositoryId),
    GITHUB_WORKFLOW_REF: `${internal.repo}/.github/workflows/${internal.workflow}@refs/heads/main` },
    () => assert.fail("Bundled callers must never consult external policy"));
});

test("npm jobs verify the same Wax pin before using the owner's grant and package", () => {
  type Step = { uses?: string; run?: string; with?: { path?: string }; env?: Record<string, string> };
  function jobs(name: string) {
    const source = readFileSync(join(import.meta.dirname, `../.github/workflows/${name}.yml`), "utf8");
    return (load(source) as { jobs: Record<string, { steps: Step[] }> }).jobs;
  }
  const pin = jobs("plan-track").plan.steps.find(s => s.uses?.startsWith("uinaf/wax/setup/pinned@"))?.uses;
  assert(pin);
  const npm = jobs("publish-npm");
  for (const [job, command] of Object.entries({
    package: "plan-track stable project", tag: "reserve-npm", npm: "decide-npm", inspect: "inspect-npm", github: "finalize-npm",
  })) {
    const { steps } = npm[job];
    const install = steps.findIndex(s => s.uses === pin);
    const policy = steps.findIndex(s => s.run === "node tools/release/npm-policy.ts");
    const args = job === "package" ? "" : job === "npm" ? ' "$POLICY" "$BINDING" "$PACKAGE"' : ' "$POLICY" "$BINDING"';
    const run = steps.findIndex(s => s.run === `wax ${command}${args}`);
    assert(install >= 0 && install < run && policy >= 0 && policy < run, job);
    assert.equal(steps.some(s => s.uses?.startsWith("actions/setup-node@")), job === "package" || job === "npm", job);
    assert(!steps.some(s => s.run?.includes("install-preview")));
    if (job !== "package") {
      const payload = steps.findIndex(s => s.with?.path === "payload");
      assert(policy < payload && install < payload && payload < run, job);
      assert.equal(steps[policy].env?.EXPECTED_POLICY, "${{ needs.package.outputs.policy }}");
    }
  }
});

function uploadCommand() {
  const workflow = load(readFileSync(join(import.meta.dirname, "../.github/workflows/publish-npm.yml"), "utf8"));
  assert(workflow && typeof workflow === "object" && "jobs" in workflow && !("env" in workflow));
  const { jobs } = workflow;
  assert(jobs && typeof jobs === "object" && "npm" in jobs);
  for (const [key, name, command] of [
    ["tag", "Reserve npm tag", "reserve-npm"], ["github", "Finalize npm release", "finalize-npm"],
  ]) {
    const writer: unknown = Reflect.get(jobs, key);
    assert(writer && typeof writer === "object" && "permissions" in writer && "steps" in writer && Array.isArray(writer.steps));
    assert.deepEqual(writer.permissions, { contents: "write" });
    const step = writer.steps.at(-1);
    assert.equal(step.name, name);
    assert.equal(step.run, `wax ${command} "$POLICY" "$BINDING"`);
    assert.equal(step.env.BINDING, "${{ needs.package.outputs.binding }}");
    assert.equal(step.env.NOTES_DIGEST, "${{ needs.package.outputs.notes_digest }}");
    if (key === "github") {
      assert("needs" in writer);
      assert.deepEqual(writer.needs, ["package", "inspect"]);
    }
  }
  const job = jobs.npm;
  assert(job && typeof job === "object" && "steps" in job && "env" in job && Array.isArray(job.steps));
  assert.deepEqual(job.env, { RESERVED_ATTEMPT: "${{ needs.tag.outputs.attempt }}" });
  const [decision, upload] = job.steps.slice(-2);
  assert.equal(decision.id, "decide");
  assert.equal(decision.run, 'wax decide-npm "$POLICY" "$BINDING" "$PACKAGE"');
  assert.equal(decision.env.BINDING, "${{ needs.package.outputs.binding }}");
  assert.equal(decision.env.GH_TOKEN, "${{ github.token }}");
  assert.equal(decision.env.PACKAGE, "${{ matrix.package }}");
  assert.deepEqual(upload, {
    name: "Publish tested npm archive",
    if: "steps.decide.outputs.state == 'eligible'",
    run: 'npm publish "./$FILE" --ignore-scripts --access public --provenance',
    env: { FILE: "${{ steps.decide.outputs.file || 'payload/package.tgz' }}" },
  });
  return ["./payload/package.tgz", "--ignore-scripts", "--access", "public", "--provenance"];
}

function runNpm(cwd: string, env: NodeJS.ProcessEnv, policy: string, binding: string) {
  const wax = npmWax ?? preview();
  mkdirSync(join(cwd, "fixture"), { recursive: true });
  for (const program of ["gh", "curl", "sleep", "npm"]) {
    const fixture = program === "gh" && env.OPERATION === "npm" ? "./planner-gh.fixture.ts" : "./npm.fixture.ts";
    const path = join(cwd, program === "gh" ? "fixture/gh" : program);
    copyFileSync(new URL(fixture, import.meta.url), path);
    chmodSync(path, 0o755);
  }
  // Configured writers also read the committed track, repository ID and release title.
  writeFileSync(join(cwd, "gh"), `#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const repo = process.env.GITHUB_REPOSITORY;
const path = args.at(-1);
const get = ["api", "--hostname", "github.com", "--method", "GET"];
if (path === "repos/" + repo + "/contents/wax.json?ref=" + process.env.GITHUB_SHA) {
  assert.deepEqual(args, [...get, "-H", "Accept: application/vnd.github.raw+json", path]);
  process.stdout.write(readFileSync("wax.json"));
} else if (path === "repos/" + repo) {
  assert.deepEqual(args, [...get, path]);
  console.log(JSON.stringify({ full_name: repo, id: Number(process.env.GITHUB_REPOSITORY_ID) }));
} else if (process.env.ARCHIVES && args[0] !== "attestation") {
  const sha = process.env.GITHUB_SHA;
  const tag = "v2.0.0";
  const base = "repos/" + repo;
  const scenario = process.env.SCENARIO;
  const assets = ["tool-2.0.0.zip", "tool-2.0.0.zip.sha256"].map((name, i) => ({
    name, id: i + 1, digest: "sha256:" + String(i + 1).repeat(64), state: "uploaded",
  }));
  const release = { id: 42, tag_name: tag, target_commitish: sha, name: tag, assets,
    draft: false, prerelease: false, immutable: scenario !== "mutable",
    author: { login: "github-actions[bot]" }, body: readFileSync("payload/notes.md", "utf8") };
  const subject = assets.map(a => ({ name: a.name, digest: { sha256: a.digest.slice(7) } }));
  if (scenario === "missing-subject") subject.pop();
  const responses = new Map([
    [base + "/git/ref/tags/" + tag, {object: {sha}}],
    [base + "/commits/tags/" + tag, {sha}],
    [base + "/releases?per_page=100", [[release]]],
    [base + "/releases/latest", release], [base + "/releases/42", release],
  ]);
  if (args[0] === "release") {
    assert.deepEqual(args, ["release", "verify", tag, "-R", "github.com/" + repo, "--format", "json"]);
    console.log(JSON.stringify({verificationResult: {statement: {subject: [
      {uri: "pkg:github/" + repo + "@" + tag, digest: {sha1: sha}}, ...subject,
    ]}}}));
  } else {
    assert.deepEqual(args.slice(0, get.length), get);
    assert(responses.has(path), path);
    console.log(JSON.stringify(responses.get(path)));
  }
} else if (path === "repos/" + repo + "/releases/latest") {
  const release = JSON.parse(execFileSync(join(import.meta.dirname, "fixture/gh"), args, { encoding: "utf8" }));
  console.log(JSON.stringify({ ...release, name: release.tag_name }));
} else {
  await import("./fixture/gh");
}
`, { mode: 0o755 });
  const output = join(cwd, env.OPERATION === "tag" ? "events" : "output");
  if (env.OPERATION !== "tag") writeFileSync(output, "existing=1\n");
  const PATH = `${cwd}:${process.env.PATH}`;
  const wrapper = process.env.WAX_ARCHIVE && ["transient", "tag-new", "github"].includes(env.SCENARIO ?? "");
  const command = env.OPERATION === "tag" ? "reserve-npm" : env.OPERATION === "github" ? "finalize-npm"
    : env.OPERATION === "inspect" ? "inspect-npm" : "decide-npm";
  const args = wrapper ? [join(import.meta.dirname, "../scripts/wax.ts"), command] : [command];
  args.push(policy, binding);
  const result = spawnSync(wrapper ? process.execPath : wax, args, {
    cwd, encoding: "utf8", timeout: 15000, env: {
      ...env, PATH, GITHUB_OUTPUT: output, BASE: `v${env.VERSION}`, BASE_SHA: env.GITHUB_SHA,
      INSTALL_FIXTURE: new URL("./planner-gh.fixture.ts", import.meta.url).href,
      WAX_ARCHIVE: process.env.WAX_ARCHIVE,
    },
  });
  assert(result.stdout, result.stderr);
  const { state } = JSON.parse(result.stdout);
  if (env.OPERATION !== "npm") {
    assert.equal(result.status, ["complete", "reserved", "superseded"].includes(state) ? 0 : 1, result.stderr);
    return result;
  }
  const success = state === "eligible" || state === "complete";
  assert.equal(result.status, success ? 0 : 1, result.stderr);
  assert.equal(readFileSync(output, "utf8"), "existing=1\n" + (success ? `state=${state}\n` : ""));
  if (state !== "eligible") return result;
  return spawnSync(join(cwd, "npm"), uploadCommand(), {
    cwd, encoding: "utf8", timeout: 10000, env: { PATH, SCENARIO: env.SCENARIO },
  });
}

test("inspect the configured npm publication without writing", npmTest, (t) => {
  for (const scenario of ["complete", "changed-binding", "wrong-source"]) {
    const result = finalize(t, scenario, repo, name, "inspect");
    assert.equal(JSON.parse(result.stdout).state, scenario === "complete" ? "complete" : "conflict");
    assert.deepEqual(result.events, []);
  }
});

test("all npm writers reject a changed binding before any write", npmTest, (t) => {
  for (const operation of ["tag", "npm", "github"]) {
    const result = finalize(t, "changed-binding", repo, name, operation);
    assert.equal(JSON.parse(result.stdout).state, "conflict");
    assert.deepEqual(result.events, []);
  }
});

test("stop before reserving a superseded version and reconcile an existing tag", npmTest, (t) => {
  for (const [scenario, expected] of [
    ["tag-new", ["reserve", "attempt=1", "state=reserved"]],
    ["tag-race", ["main advanced", "reserve", "attempt=1", "state=reserved"]],
    ["tag-moved", ["state=superseded"]],
    ["tag-stale", ["reserve", "wait 2000", "attempt=1", "state=reserved"]],
  ] as const) {
    const result = finalize(t, scenario, repo, name, "tag");
    assert.equal(result.status, 0, `${scenario}: ${result.stdout} ${result.stderr} ${result.events}`);
    assert.deepEqual(result.events, expected);
  }
  const existing = finalize(t, "tag-existing", repo, name, "tag", "2", "");
  assert.equal(JSON.parse(existing.stdout).state, "reconcile");
  assert.deepEqual(existing.events, []);
});

test("unsigned commits and altered planner notes stop before any write", npmTest, (t) => {
  const unsigned = finalize(t, "tag-unsigned", repo, name, "tag");
  assert.equal(JSON.parse(unsigned.stdout).state, "conflict");
  assert.deepEqual(unsigned.events, []);
  const cwd = payload(t, name);
  writeFileSync(join(cwd, "payload/notes.md"), "different\n");
  const changed = finalize(t, "github", repo, name, "github", "1", "1", cwd);
  assert.equal(JSON.parse(changed.stdout).state, "conflict");
  assert.deepEqual(changed.events, []);
});

test("a lost GitHub response never repeats the tag or release write", npmTest, (t) => {
  for (const [operation, scenario, event] of [["tag", "tag-lost", "reserve"], ["github", "lost-write", "create"]]) {
    const first = finalize(t, scenario, repo, name, operation);
    assert.equal(first.status, 1);
    assert.deepEqual(first.events, [event]);
    const retry = finalize(t, scenario, repo, name, operation, "2");
    assert.equal(JSON.parse(retry.stdout).state, "reconcile");
    assert.deepEqual(retry.events.filter(e => !e.startsWith("wait")), []);
  }
});

test("a lost npm reply never authorizes a second publish while the registry is stale", npmTest, (t) => {
  const cwd = payload(t, name);
  const tag = finalize(t, "tag-new", repo, name, "tag", "1", "", cwd);
  assert.equal(tag.status, 0, tag.stderr);
  const reserved = tag.events.find(line => line.startsWith("attempt="))?.split("=")[1];
  assert.equal(reserved, "1");
  const lost = finalize(t, "lost", repo, name, "npm", "1", reserved, cwd);
  assert.equal(lost.status, 1);
  assert.match(lost.stderr, /Lost npm reply/);
  assert.deepEqual(lost.events, ["publish"]);
  const delayed = finalize(t, "npm", repo, name, "npm", "2", reserved, cwd);
  assert.equal(delayed.status, 0, delayed.stderr);
  assert(delayed.events.length > 0 && delayed.events.every(e => e.startsWith("wait")));
  const finish = finalize(t, "github", repo, name, "github", "2", reserved, cwd);
  assert.equal(finish.status, 0, finish.stderr);
  assert.deepEqual(finish.events, ["create", "verify", "wait 2000", "verify"]);
  for (const [attempt, prior] of [["2", reserved], ["2", ""], ["", ""], ["1", ""]]) {
    const retry = finalize(t, "expired", repo, name, "npm", attempt, prior, cwd);
    assert.equal(retry.status, 1);
    assert.match(retry.stderr, /npm publication is unconfirmed/);
    assert(retry.events.every(e => e.startsWith("wait")));
    assertLongWait(retry.events);
  }
});

test("archive delivery checks the signed release and never repeats an uncertain npm write", npmTest, (t) => {
  const cwd = payload(t, name);
  const run = (scenario: string, attempt = "1", operation = "npm") =>
    finalize(t, scenario, repo, name, operation, attempt, "", cwd, true);
  for (const scenario of ["mutable", "missing-subject"]) {
    const rejected = run(scenario);
    assert.equal(JSON.parse(rejected.stdout).state, "conflict");
    assert.deepEqual(rejected.events, []);
  }
  for (const operation of ["tag", "github"]) {
    assert.equal(JSON.parse(run("complete", "1", operation).stdout).state, "conflict");
  }
  for (const skipped of ["skipped-call", "skipped-step"]) {
    assert.deepEqual(run(skipped, "2").events, ["publish"]);
  }
  const lost = run("lost");
  assert.match(lost.stderr, /Lost npm reply/);
  assert.deepEqual(lost.events, ["publish"]);
  const retry = run("expired", "2");
  assert.equal(JSON.parse(retry.stdout).state, "reconcile");
  assert(!retry.events.includes("publish"));
  assert.equal(JSON.parse(run("complete", "2").stdout).state, "complete");
});

test("a retry needs a same-run reservation and explicitly skipped npm writers", npmTest, (t) => {
  const late = finalize(t, "tag-new", repo, name, "tag", "2");
  assert.equal(late.status, 0, late.stderr);
  assert.deepEqual(late.events, ["reserve", "attempt=2", "state=reserved"]);
  const first = finalize(t, "npm", repo, name, "npm", "2", "2");
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(first.events, ["publish"]);
  const capped = finalize(t, "skipped-job", repo, name, "npm", "10");
  assert.equal(capped.status, 1);
  assert.match(capped.stderr, /npm publication is unconfirmed/);
  assert(!capped.events.includes("publish"));
  const unowned = finalize(t, "skipped-job", repo, name, "npm", "3", "");
  assert.equal(unowned.status, 1);
  assert.match(unowned.stderr, /npm publication is unconfirmed/);
  assert(!unowned.events.includes("publish"));
  for (const scenario of ["skipped-job", "skipped-step", "partial", "unknown", "mixed"]) {
    const retry = finalize(t, scenario, repo, name, "npm", "3", "1");
    if (scenario.startsWith("skipped")) {
      assert.equal(retry.status, 0, retry.stderr);
      assert.deepEqual(retry.events, ["publish"]);
    } else {
      assert.equal(retry.status, 1);
      assert.match(retry.stderr, /npm publication is unconfirmed/);
      if (scenario === "unknown") assert.match(retry.stderr, /runs\/123\/attempts\/1\/jobs\S*: HTTP 403/);
      assert(!retry.events.includes("publish"));
    }
  }
});

test("publish the tested tarball once and reject mismatched registry bytes", npmTest, (t) => {
  const fresh = finalize(t, "npm", repo, name, "npm");
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.deepEqual(fresh.events, ["publish"]);
  const retry = finalize(t, "complete", repo, name, "npm");
  assert.equal(retry.status, 0, retry.stderr);
  assert.deepEqual(retry.events, []);
  const changed = finalize(t, "digest", repo, name, "npm");
  assert.equal(changed.status, 1);
  assert.deepEqual(changed.events, []);
  const offline = finalize(t, "offline", repo, name, "npm");
  assert.equal(offline.status, 1);
  assert.match(offline.stderr, /HTTP 503/);
  assert(offline.events.every(event => event.startsWith("wait")));
  assertLongWait(offline.events);
  const transient = finalize(t, "transient", repo, name, "npm");
  assert.equal(transient.status, 0, transient.stderr);
  assert.deepEqual(transient.events, ["wait 2000", "publish"]);
  const uncertain = finalize(t, "transient", repo, name, "npm", "2");
  assert.equal(uncertain.status, 1);
  assert(uncertain.events.every(event => event.startsWith("wait")));
  assertLongWait(uncertain.events);
});

test("only uinaf/react-json-logic publishes the unscoped workspace package through CI", npmTest, (t) => {
  const repository = "uinaf/react-json-logic";
  const workspace = { name: "stable", package: "react-json-logic", packageDirectory: "packages/react-json-logic" };
  const config = { version: 1, tracks: [workspace] };
  assert.deepEqual(packageTarget(repository, config), {
    name: "react-json-logic",
    directory: "packages/react-json-logic",
    workflow: ".github/workflows/ci.yml",
  });
  for (const other of ["fork/react-json-logic", "uinaf/react-json-logic-next", "uinaf/React-Json-Logic"]) {
    assert.throws(() => packageTarget(other, config), /npm grant/);
  }
  assert.deepEqual(packageTarget("uinaf/design", { version: 1, tracks: [{ name: "stable", package: "@uinaf/design" }] }),
    { name: "@uinaf/design", directory: ".", workflow: ".github/workflows/release.yml" });
  for (const packageDirectory of ["", ".", "..", "a/../b", "/tmp", "a//b", "a\\b", null]) {
    assert.throws(() => packageTarget(repository, { version: 1, tracks: [{ ...workspace, packageDirectory }] }));
  }
  assert.throws(() => packageTarget("uinaf/design", config));
  const result = finalize(t, "workspace", repository, "react-json-logic");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.events, ["create", "verify"]);
  for (const [source, pkg] of [
    [repository, `@${repository}`],
    ["fork/react-json-logic", "react-json-logic"],
  ]) {
    const mismatch = finalize(t, "workspace", source, pkg);
    assert.equal(mismatch.status, 1);
    assert.equal(JSON.parse(mismatch.stdout).state, "conflict");
    assert.deepEqual(mismatch.events, []);
  }
});

test("npm takes 76 seconds to expose the version", npmTest, (t) => {
  const result = finalize(t, "npm");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    result.events.filter((e) => !e.startsWith("wait")),
    ["create", "verify"],
  );
});

test("GitHub publishes before the release attestation appears", npmTest, (t) => {
  const result = finalize(t, "github");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.events, ["create", "verify", "wait 2000", "verify"]);
});

// npm once listed an upload after 186 seconds. Wax owns the exact limit.
function assertLongWait(events: string[]) {
  assert(Number(events.at(-1)?.replace("wait ", "")) > 186_000, events.at(-1));
}

test("missing npm evidence eventually stops without writing", npmTest, (t) => {
  const result = finalize(t, "expired");
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).state, "reconcile");
  assert(result.events.every((e) => e.startsWith("wait")));
  assertLongWait(result.events);
});

test("missing GitHub evidence stops after one release write", npmTest, (t) => {
  const result = finalize(t, "missing");
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).state, "reconcile");
  assert.equal(result.events.filter((e) => e === "create").length, 1);
  assert.deepEqual(result.events.slice(-2), ["wait 60000", "verify"]);
});

test("a stale latest pointer after creation only retries reads", npmTest, (t) => {
  const result = finalize(t, "latest");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.events, ["create", "wait 2000", "verify"]);
});

test("wait for GitHub to lock the published release without recreating it", npmTest, (t) => {
  const result = finalize(t, "locking");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.events, ["create", "wait 2000", "verify"]);
});

test("an already complete release needs no writes or waits", npmTest, (t) => {
  const result = finalize(t, "complete");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.events, ["verify"]);
});

test("an existing draft blocks a second release even if latest is stale", npmTest, (t) => {
  const result = finalize(t, "draft");
  assert.equal(JSON.parse(result.stdout).state, "reconcile");
  assert(result.events.every(e => e.startsWith("wait")));
  assert.equal(result.events.at(-1), "wait 60000");
});

for (const scenario of ["notes", "notes-retry", "notes-delayed"]) {
  test(`reject a missing final newline in GitHub notes (${scenario})`, npmTest, (t) => {
    const result = finalize(t, scenario);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(JSON.parse(result.stdout).state, "conflict");
    assert.deepEqual(result.events, scenario === "notes-retry" ? [] :
      scenario === "notes-delayed" ? ["create", "verify", "wait 2000"] : ["create"]);
  });
}

for (const [scenario, message] of Object.entries({
  digest: "conflict",
  mutable: "conflict",
  signer: "Wrong signer",
  signature: "Invalid release signature",
})) {
  test(`stop immediately on a ${scenario} mismatch`, npmTest, (t) => {
    const result = finalize(t, scenario);
    assert.equal(result.status, 1);
    if (message === "conflict") assert.equal(JSON.parse(result.stdout).state, message);
    else assert(result.stderr.includes(message), result.stderr);
    assert.deepEqual(result.events, scenario === "signature" ? ["create", "verify"] : []);
  });
}

function history(dir: string, repository?: string, policy: "semver" | "cli" = "semver") {
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.org",
        "-c",
        "commit.gpgSign=false",
        "-c",
        "tag.gpgSign=false",
        ...args,
      ],
      { cwd: dir, env: gitEnv(dir), encoding: "utf8" },
    ).trim();
  function commit(message: string) {
    git("commit", "--allow-empty", "-m", message);
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    return git("rev-parse", "HEAD");
  }
  git("init", "-b", "main");
  if (repository) {
    const file = join(dir, "wax.json");
    if (repository === "uinaf/.github") {
      copyFileSync(join(import.meta.dirname, "../wax.json"), file);
    } else {
      const app = repository === "uinaf/slopwake";
      const angular = ["uinaf/design", "uinaf/workspace-kit", "uinaf/agent-plugin-stuff"].includes(repository);
      writeFileSync(file, JSON.stringify({ version: 1, tracks: [{
        name: "stable", prefix: "v", preset: angular ? "angular" : "conventionalcommits",
        patch: app ? ["refactor"] : [], ...(app && { literalPatch: true, noteTypes: [] }),
        preOne: policy === "cli" && !app, latest: true, title: "{tag}", notes: "commits",
        manifest: "", assets: [], destination: "",
        package: policy === "cli" ? "" : repository === "uinaf/react-json-logic" ? "react-json-logic" : `@${repository}`,
      }] }));
    }
    git("add", "wax.json");
  }
  return { git, commit };
}

test("build the unscoped workspace and install its versioned archive offline", (t) => {
  const cwd = scratch(t);
  const project = join(cwd, "project");
  const root = join(project, "packages/react-json-logic");
  mkdirSync(root, { recursive: true });
  const { git, commit } = history(project);
  commit("feat: initial");
  git("tag", "v1.0.0");
  const sha = commit("fix: package the workspace");
  mkdirSync(join(project, ".github"), { recursive: true });
  writeFileSync(join(project, ".github/test-installed.mjs"), `export default function check(dir, run, version) {
    if (version !== "1.0.1" || run("react-json-logic") !== "") throw Error("Unexpected installation");
  }`);
  writeFileSync(join(project, "wax.json"), JSON.stringify({
    version: 1, tracks: [{ name: "stable", package: "react-json-logic", packageDirectory: "packages/react-json-logic" }],
  }));
  writeFileSync(join(root, "package.json"), JSON.stringify({
    name: "react-json-logic", version: "1.0.0", exports: "./entry.mjs", bin: "./entry.mjs",
    publishConfig: { access: "public" },
    scripts: { prepublishOnly: "node build.mjs", prepack: "node check.mjs" },
  }));
  writeFileSync(join(root, "build.mjs"), `import {writeFileSync} from "node:fs";
    if (process.env.GH_TOKEN) throw Error("Build inherited the planning token");
    writeFileSync("entry.mjs", "#!/usr/bin/env node\\nif (process.env.GH_TOKEN) throw Error('Import inherited the planning token');\\nexport default true;", {mode: 0o755});`);
  writeFileSync(join(root, "check.mjs"), `import "./entry.mjs";`);
  const output = join(cwd, "result");
  const notes = "## 1.0.1\n";
  writeFileSync(join(cwd, "notes.md"), notes);
  const authority = readFileSync(new URL("./npm-authority.json", import.meta.url));
  writeFileSync(join(cwd, "authority.json"), authority);
  const pack = () => execFileSync(process.execPath, [
    "--experimental-import-meta-resolve", "--import", new URL("./pack.fixture.ts", import.meta.url).href,
    join(import.meta.dirname, "package.ts"),
  ], { cwd, timeout: 30000, stdio: "pipe", env: {
    PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd, SCENARIO: "pack", GH_TOKEN: "planning-fixture",
    POLICY: sha256(authority),
    PREVIOUS: "v1.0.0", VERSION: "1.0.1", NOTES_DIGEST: `sha256:${createHash("sha256").update(notes).digest("hex")}`,
    GITHUB_REPOSITORY: "uinaf/react-json-logic", GITHUB_SHA: sha, GITHUB_REF: "refs/heads/main", GITHUB_OUTPUT: output,
    GITHUB_WORKFLOW_REF: "uinaf/react-json-logic/.github/workflows/ci.yml@refs/heads/main",
  } });
  pack();
  assert.equal(readFileSync(join(cwd, "events"), "utf8"), "run prepublishOnly\nrun prepack\npack --ignore-scripts\n");
  assert.equal(readFileSync(output, "utf8"), `digest=${digest(join(cwd, "package.tgz"))}\n`);
  rmSync(output);
  const originalManifest = readFileSync(join(root, "package.json"), "utf8");
  const withTrial = JSON.parse(originalManifest);
  withTrial.scripts["test:archive"] = "node trial.mjs";
  writeFileSync(join(root, "package.json"), JSON.stringify(withTrial));
  writeFileSync(join(root, "trial.mjs"), `import { appendFileSync } from "node:fs";
    if (process.env.GH_TOKEN || !process.argv[2].endsWith("/package.tgz")) throw Error("Unexpected trial");
    appendFileSync(process.argv[2], "changed");`);
  assert.throws(pack, /installation trial changed the archive/);
  assert(!existsSync(output));
  writeFileSync(join(root, "package.json"), originalManifest);
  writeFileSync(join(cwd, "notes.md"), "changed");
  assert.throws(pack, /Release notes changed during packaging/);
  assert(!existsSync(output));
  writeFileSync(join(cwd, "notes.md"), notes);
  rmSync(join(project, ".github/test-installed.mjs"));
  assert.throws(pack, /test-installed\.mjs/);
  assert(!existsSync(output));
  const manifest = join(root, "package.json");
  copyFileSync(manifest, join(cwd, "outside.json"));
  rmSync(manifest);
  symlinkSync(join(cwd, "outside.json"), manifest);
  assert.throws(pack, /Package manifest must stay in the checkout/);
  assert(!existsSync(output));
});

function presetTest(name: string, run: (t: TestContext, repository: string) => Promise<void>) {
  plannerTest(name, async (t) => {
    for (const repository of ["uinaf/design", "uinaf/react-json-logic"]) await run(t, repository);
  });
}

presetTest("both presets list repeated issue references once per action", async (t, repository) => {
  const dir = scratch(t);
  const { git, commit } = history(dir, repository);
  commit("chore: baseline");
  git("tag", "v1.0.0");
  const head = commit("feat: read replies\n\nRefs #69\nRefs #69\nCloses #70\nCloses #70");
  const result = await plan(dir, repository, "v1.0.0", head);
  assert.equal(result?.version, "1.1.0");
  assert.deepEqual(result.notes.match(/\/issues\/\d+/g), ["/issues/70", "/issues/69"]);
});

presetTest("both presets distinguish Git's Reapply from a nested Revert", async (t, repository) => {
  const dir = scratch(t);
  const { git, commit } = history(dir, repository);
  commit("chore: baseline");
  git("tag", "v1.0.0");
  const feature = commit("feat: add switch");
  const revert = commit(`Revert "feat: add switch"\n\nThis reverts commit ${feature}.`);
  const reapply = commit(`Reapply "feat: add switch"\n\nThis reverts commit ${revert}.`);
  const fix = commit("fix: correct path");
  const next = (head: string) => plan(dir, repository, "v1.0.0", head);
  assert.equal(await next(revert), undefined);
  assert.equal(await next(reapply), undefined);
  const patch = await next(fix);
  assert.equal(patch?.version, "1.0.1");
  assert.match(patch.notes, /correct path/);
  assert.doesNotMatch(patch.notes, /add switch/);
  git("switch", "-q", "-c", "nested", revert);
  const restore = commit(`Revert "Revert "feat: add switch""\n\nThis reverts commit ${revert}.`);
  const minor = await plan(dir, repository, "v1.0.0", restore);
  assert.equal(minor?.version, "1.1.0");
  assert.match(minor.notes, /add switch/);
});

test("the production wrapper plans, skips and stops on a mutable release", {
  skip: !process.env.WAX_ARCHIVE && !process.env.RUNNER_TEMP,
}, (t) => {
  assert(process.env.WAX_ARCHIVE);
  for (const [repo, policy, version] of [
    ["uinaf/.github", "cli", "2.0.0"],
    ["uinaf/design", "semver", "1.0.1"],
  ] as const) {
    const dir = scratch(t);
    const { git, commit } = history(dir, repo, policy);
    const base = commit("chore: baseline");
    git("tag", "v1.0.0");
    commit("fix: restore");
    const head = commit("feat!: replace API");
    const run = (sha: string, fault = "") => nativePlan([dir, repo, "v1.0.0", sha, policy], fault, true);
    assert.equal(run(base).state, "skip");
    assert.equal(run(head, "mutable").state, "reconcile");
    assert.equal(run(head).version, version);
  }
});

presetTest("a dashed subject does not block the next fix", async (t, repository) => {
  const dir = scratch(t);
  const { git, commit } = history(dir, repository);
  commit("chore: baseline");
  git("tag", "v1.0.0");
  commit("-wip-");
  const head = commit("fix: restore");
  assert.equal((await plan(dir, repository, "v1.0.0", head))?.version, "1.0.1");
});

presetTest("both presets handle breaking scopes, trailers, Markdown and Git metadata", async (t, repository) => {
  for (const message of [
    "fix(api)!: replace foo(): use bar",
    "fix: change API\n\n* BREAKING CHANGE: remove endpoint",
    "fix: change API\n\nBREAKING CHANGE: removed\n\nCo-authored-by: X <x@example.org>\nCloses #4",
    "fix: see https://example.org/a#1 and `#2` and [#3](https://test.com/#4) then #5",
    "fix: change\n\ngpg: Signature made today",
    "fix: change\n\n-tag-\nmetadata",
    "fix: restore\n\n- see docs -\nBREAKING CHANGE: remove old API",
    "fix: restore\n\nBREAKING CHANGE: config key renamed\nExample: see the migration guide\nmore migration steps",
    "fix: restore\n\nBREAKING CHANGE: config key renamed\n  Example: see the migration guide\nmore migration steps",
  ]) {
    const dir = scratch(t);
    const { git, commit } = history(dir, repository);
    commit("chore: baseline");
    git("tag", "v1.0.0");
    const head = commit(message);
    const result = await plan(dir, repository, "v1.0.0", head);
    assert(result && !result.notes.includes("x@example.org"));
  }
});

plannerTest("native planner comparison includes the second parent", async (t) => {
  if (plannerOnly.skip) return t.skip(plannerOnly.skip);
  const dir = scratch(t);
  const { git, commit } = history(dir, "example/tool", "cli");
  const base = commit("fix: previous release");
  git("tag", "-a", "v1.2.3", "-m", "release");
  const main = commit("fix: main repair");
  git("checkout", "-qb", "side", base);
  const side = commit("feat: side feature");
  git("checkout", "-q", "main");
  const head = git("commit-tree", "HEAD^{tree}", "-p", main, "-p", side, "-m", "fix: merge repair");
  git("update-ref", "refs/remotes/origin/main", head);
  t.diagnostic(`Wax plan-track stable ${head}`);
  const result = await plan(dir, "example/tool", "v1.2.3", head, "cli");
  assert.equal(result?.version, "1.3.0");
  assert.match(result.notes, /^## .* \(2025-01-02\)\n/);
  for (const sha of [main, side, head]) assert(result.notes.includes(`/commit/${sha}`));
  t.diagnostic(`Planned ${result.version}`);
});

test("native planning refuses missing proof and divergent history", plannerOnly, (t) => {
  const dir = scratch(t);
  const { git, commit } = history(dir, repo);
  const root = commit("chore: root");
  commit("fix: baseline");
  git("tag", "v1.0.0");
  const head = commit("fix: candidate");
  assert.equal(nativePlan([dir, repo, "v1.0.0", head], "changed-config").state, "conflict");
  for (const fault of ["mutable", "wrong-tag", "unsigned"]) {
    assert.equal(nativePlan([dir, repo, "v1.0.0", head], fault).state, fault === "unsigned" ? "unresolved" : "reconcile");
  }
  git("checkout", "-qb", "side", root);
  const side = commit("fix: diverged");
  assert.equal(nativePlan([dir, repo, "v1.0.0", side]).state, "reconcile");
  assert.equal(nativePlan([dir, repo, "v1.0.0", head]).state, "reconcile");
});

plannerTest("plan from protected history even when main advances", async (t) => {
  function project(repository: string, policy: "cli" | "semver" = "semver") {
    const dir = scratch(t);
    const { git, commit } = history(dir, repository, policy);
    const first = commit("feat: first release");
    git("tag", "v0.1.0");
    const early = commit("feat!: replace command\n\nBREAKING CHANGE: replaced command");
    const next = (sha: string, tag = "v1.0.0", attempt = "1") => plan(dir, repository, tag, sha, policy, attempt);
    return { git, commit, first, early, next };
  }
  const workflow = project("uinaf/.github", "cli");
  await assert.rejects(workflow.next(workflow.first, "v0.1.0", "2"), /#recover-a-workflow-release$/);

  const cli = project(repo, "cli");
  assert.equal((await cli.next(cli.early, "v0.1.0"))?.version, "0.2.0");
  assert.equal(await cli.next(cli.first, "v0.1.0"), undefined);
  cli.git("tag", "v1.0.0");
  await assert.rejects(cli.next(cli.first, "v1.0.0", "3"), /#inspect-a-published-cli-release$/);

  const app = project("uinaf/slopwake", "cli");
  assert.equal((await app.next(app.early, "v0.1.0"))?.version, "1.0.0");
  app.git("tag", "v1.0.0");

  function changes({ commit }: ReturnType<typeof project>) {
    const docs = commit("docs: explain setup");
    const skipped = commit("feat: hide this change [SKIP release]");
    const reverse = commit("fix: wait [release  skip]");
    const maintenance = ["test", "chore", "build", "ci"].map(type => commit(`${type}: maintain tests`));
    const refactor = commit("refactor: streamline wake checks");
    const fix = commit("fix: correct behavior");
    const feature = commit("feat: add function");
    const breaking = commit("feat!: remove function\n\nBREAKING CHANGE: removed function");
    return { docs, skipped, reverse, maintenance, refactor, fix, feature, breaking };
  }
  const tool = changes(cli);
  assert.equal(await cli.next(tool.refactor), undefined);
  assert.equal((await cli.next(tool.breaking))?.version, "2.0.0");
  const wake = changes(app);
  for (const change of wake.maintenance) assert.equal(await app.next(change), undefined);
  assert.equal((await app.next(wake.refactor))?.version, "1.0.1");
  assert.equal((await app.next(wake.breaking))?.version, "2.0.0");
  app.git("tag", "v2.0.0");
  app.commit("feat!: change the command");
  app.git("tag", "v3.0.0");
  const incompatible = app.commit("refactor!: replace wake policy\n\nBREAKING CHANGE: new wake policy");
  assert.equal((await app.next(incompatible, "v3.0.0"))?.version, "4.0.0");

  const library = project(repo);
  const { git, next, first, early } = library;
  assert.equal((await next(early, "v0.1.0"))?.version, "1.0.0");
  git("tag", "v1.0.0");
  await assert.rejects(next(first, "v1.0.0", "3"), /#release-an-npm-package$/);
  const { docs, skipped, reverse, fix, feature, breaking } = changes(library);
  assert.equal(await next(skipped), undefined);
  assert.equal(await next(reverse), undefined);
  assert.equal(await next(docs), undefined);
  const patch = await next(fix);
  assert.equal(patch?.version, "1.0.1");
  assert.match(patch.notes, /correct behavior/);
  assert.match(patch.notes, /hide this change/);
  assert.equal((await next(feature))?.version, "1.1.0");
  assert.equal((await next(breaking))?.version, "2.0.0");
  git("tag", "v2.0.0");
  library.commit("feat!: change the command");
  await assert.rejects(next(fix), /Reconcile/);
  assert.equal(await next(fix, "v2.0.0"), undefined);
  await assert.rejects(next(fix, "main"), /stable tag/);

  for (const name of ["design", "workspace-kit", "agent-plugin-stuff", "react-json-logic"]) {
    const pkg = project(`uinaf/${name}`);
    pkg.git("tag", "v1.0.0");
    const range = changes(pkg);
    assert.equal((await pkg.next(range.fix))?.version, "1.0.1");
    assert.equal((await pkg.next(range.feature))?.version, "1.1.0");
    assert.equal((await pkg.next(range.breaking))?.version, "2.0.0");
    pkg.git("tag", "v2.0.0");
    const bang = pkg.commit("feat!: change the command");
    const result = await pkg.next(bang, "v2.0.0");
    if (name === "react-json-logic") assert.equal(result?.version, "3.0.0");
    else assert.equal(result, undefined);
  }
});

test("only publish missing versions from the expected baseline", npmTest, (t) => {
  for (const scenario of ["tag-baseline", "tag-published", "tag-malformed"]) {
    const result = finalize(t, scenario, repo, name, "tag");
    assert.equal(result.status, 1);
    assert.deepEqual(result.events, []);
  }
});

test("writers load without installed dependencies", (t) => {
  const dir = scratch(t);
  for (const file of ["archive.ts", "package.ts", "../scripts/wax.ts"]) {
    const script = new URL(file, import.meta.url);
    const name = file.split("/").at(-1);
    assert(name);
    copyFileSync(script, join(dir, name));
    execFileSync(process.execPath, ["--input-type=module", "-e", `await import('./${name}')`], { cwd: dir });
  }
});

test("check the tested bytes, package identity and registry before publishing", (t) => {
  const dir = scratch(t);
  const archive = join(dir, "package.tgz");
  const publishConfig = { access: "public" };
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version: "1.0.1", publishConfig }));
  execFileSync("npm", ["pack", "--ignore-scripts", "--silent"], { cwd: dir });
  const path = join(dir, "example-library-1.0.1.tgz");
  const release = { ...candidate, DIGEST: digest(path) };
  verifyArchive(path, name, release);
  assert.throws(() => verifyArchive(path, "@example/other", release));
  assert.throws(() => verifyArchive(path, name, { ...release, VERSION: "2.0.0" }));
  writeFileSync(archive, "changed");
  assert.throws(() => verifyArchive(archive, name, release), /Artifact changed/);
});

test("import the installed ESM root and explicit subpaths from the consumer", async (t) => {
  for (const exports of [
    "./index.mjs",
    { import: "./index.mjs" },
    { ".": { import: "./index.mjs" }, "./package.json": "./package.json" },
  ]) {
    const dir = scratch(t);
    const root = join(dir, "node_modules", name);
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ name, exports }));
    await assert.rejects(smoke(dir, name, exports), /Cannot find module/);
    writeFileSync(join(root, "index.mjs"), "export default true;");
    await smoke(dir, name, exports);
  }
});

test("check explicit subpaths without requiring a root import", async (t) => {
  const dir = scratch(t);
  const root = join(dir, "node_modules", name);
  mkdirSync(root, { recursive: true });
  const exports = { "./assets/*": "./assets/*", "./guide": "./guide.md", "./meta": "./meta.mjs" };
  writeFileSync(join(root, "package.json"), JSON.stringify({ name, exports }));
  writeFileSync(join(root, "guide.md"), "  ");
  await assert.rejects(smoke(dir, name, exports), /Empty Markdown/);
  writeFileSync(join(root, "guide.md"), "# Guide");
  await assert.rejects(smoke(dir, name, exports), /Cannot find module/);
  writeFileSync(join(root, "meta.mjs"), "export default true;");
  await smoke(dir, name, exports);
  await assert.rejects(smoke(dir, name, { "./assets/*": "./assets/*" }), /explicit export/);
});

test("require nonempty CSS and an installed executable for each command", async (t) => {
  const dir = scratch(t);
  const root = join(dir, "node_modules", name);
  const commands = join(dir, "node_modules/.bin");
  mkdirSync(root, { recursive: true });
  mkdirSync(commands);
  const exports = { ".": "./index.mjs", "./css": "./theme.css" };
  writeFileSync(join(root, "package.json"), JSON.stringify({ name, exports }));
  writeFileSync(join(root, "index.mjs"), "export default true;");
  writeFileSync(join(root, "theme.css"), "");
  await assert.rejects(smoke(dir, name, exports), /Empty CSS/);
  writeFileSync(join(root, "theme.css"), "body { color: red }");
  await smoke(dir, name, exports);
  const bin = { tool: "./cli.mjs" };
  await assert.rejects(smoke(dir, name, undefined, bin), /ENOENT/);
  writeFileSync(join(root, "cli.mjs"), "#!/usr/bin/env node\nexport {};", { mode: 0o755 });
  symlinkSync(join(root, "cli.mjs"), join(commands, "tool"));
  symlinkSync(join(root, "cli.mjs"), join(commands, "library"));
  await smoke(dir, name, undefined, "./cli.mjs");
  symlinkSync(root, `${root}.cli`);
  symlinkSync(join(root, "cli.mjs"), join(commands, "library.cli"));
  await smoke(dir, `${name}.cli`, undefined, "./cli.mjs");
  for (const command of [".", "..", "../tool", "a/b", "a\\b"]) {
    await assert.rejects(smoke(dir, name, undefined, { [command]: "./cli.mjs" }), /Invalid command/);
  }
  await smoke(dir, name, undefined, bin);
  await smoke(dir, name, exports, bin);
  await assert.rejects(smoke(dir, name, undefined, {}));
  await assert.rejects(smoke(dir, name, undefined, { tool: "index.mjs" }));
  writeFileSync(join(root, "../cli.mjs"), "export {};", { mode: 0o755 });
  await assert.rejects(smoke(dir, name, undefined, { tool: "../cli.mjs" }), /outside the package/);
  await assert.rejects(smoke(dir, name, undefined, { ...bin, missing: "other.mjs" }));
});

test("only known package commands run, offline, with the stamped version and real lint inputs", async (t) => {
  const dir = scratch(t);
  const modules = join(dir, "node_modules");
  mkdirSync(join(modules, ".bin"), { recursive: true });
  function cli(pkg: string, command: string, code: string) {
    const root = join(modules, pkg);
    mkdirSync(root, { recursive: true });
    const path = join(root, `${command}.mjs`);
    writeFileSync(path, `#!/usr/bin/env node
      import assert from "node:assert/strict";
      import {readFileSync} from "node:fs";
      assert.equal(process.permission.has("net"), false);
      assert.equal(process.env.GH_TOKEN, undefined);
      ${code}`, { mode: 0o755 });
    symlinkSync(`../${pkg}/${command}.mjs`, join(modules, ".bin", command));
    return { [command]: `${command}.mjs` };
  }
  const workspace = "@uinaf/workspace-kit";
  const bin = cli(workspace, "workspace-kit", `assert.deepEqual(process.argv.slice(2), ["--version"]); console.log("1.2.3");`);
  const versionTrial = (_dir: string, run: (...args: string[]) => string, version: string) => {
    assert.equal(run("workspace-kit", "--version"), version, "Unexpected workspace-kit version");
  };
  await assert.rejects(smoke(dir, workspace, undefined, bin, "1.2.4", versionTrial), /Unexpected workspace-kit version/);
  await smoke(dir, workspace, undefined, bin, "1.2.3", versionTrial);
  const design = "@uinaf/design";
  const help = cli(design, "design-check", `assert.deepEqual(process.argv.slice(2), ["--help"]); console.log("design-check");`);
  const other = cli(design, "other", "process.exit(1);");
  const helpTrial = (_dir: string, run: (...args: string[]) => string) => assert.match(run("design-check", "--help"), /\bdesign-check\b/);
  await smoke(dir, design, undefined, { ...help, ...other }, "1.2.3", helpTrial);
  await assert.rejects(smoke(dir, design, undefined, other, "1.2.3", helpTrial), /design-check/);
  const agent = "@uinaf/agent-plugin-stuff";
  const lint = {
    ...cli(agent, "plugincheck", `assert.equal(process.argv.length, 2); console.log("1 skill(s), 1 rule(s)");`),
    ...cli(agent, "rulecheck", `assert(readFileSync("rules/example.md", "utf8").trim()); console.log("1 rule(s)");`),
    ...cli(agent, "skillcheck", `assert.deepEqual(process.argv.slice(2), ["lint"]);
      assert.match(readFileSync("skills/example/SKILL.md", "utf8"), /name: example/); console.log("1 package(s)");`),
  };
  const lintTrial = (consumer: string, run: (...args: string[]) => string) => {
    mkdirSync(join(consumer, "rules"), { recursive: true });
    mkdirSync(join(consumer, "skills/example"), { recursive: true });
    writeFileSync(join(consumer, "rules/example.md"), "Check the build.\n");
    writeFileSync(join(consumer, "skills/example/SKILL.md"), "---\nname: example\ndescription: Check the build.\n---\nRun the build.\n");
    assert.match(run("plugincheck"), /\b1 skill.*\b1 rule/);
    assert.match(run("rulecheck"), /\b1 rule/);
    assert.match(run("skillcheck", "lint"), /\b1 package/);
  };
  await smoke(dir, agent, undefined, lint, "1.2.3", lintTrial);
  writeFileSync(join(modules, agent, "skillcheck.mjs"), 'console.log("0 package(s)");');
  await assert.rejects(smoke(dir, agent, undefined, lint, "1.2.3", lintTrial), /package/);
});

test("bind npm provenance to the caller workflow, commit and archive", npmTest, (t) => {
  for (const scenario of ["wrong-source", "wrong-repo", "wrong-path", "wrong-archive"]) {
    const result = finalize(t, scenario);
    assert.equal(JSON.parse(result.stdout).state, "conflict");
    assert.deepEqual(result.events, []);
  }
  const legacy = finalize(t, "wrong-path", "uinaf/react-json-logic", "react-json-logic");
  assert.equal(JSON.parse(legacy.stdout).state, "conflict");
  assert.deepEqual(legacy.events, []);
});
