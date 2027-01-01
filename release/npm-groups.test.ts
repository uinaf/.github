import assert from "node:assert/strict";
import { data, Evaluator, Lexer, Parser } from "@actions/expressions";
import { load } from "js-yaml";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { packageTarget } from "./archive.ts";
import { delivery } from "./delivery.ts";
import { npmPolicy } from "./npm-policy.ts";

const waxBinary = process.env.WAX_NPM ?? process.env.WAX_PREVIEW;
const waxTest = { skip: !waxBinary && "Set WAX_NPM or WAX_PREVIEW" };

const REPO = "coast/atlas";
const REPO_ID = "789";
const SHA = "a".repeat(40);
const SIGNER = "b".repeat(40);
const VERSION = "1.3.0";
const PREVIOUS = "v1.2.3";
const NOTES = "## Changes\n\nReleased ✓\n";
const WORKFLOW_REF = `${REPO}/.github/workflows/release.yml@refs/heads/main`;
const CONTEXTS = ["github", "inputs", "needs", "steps", "matrix", "job"];

type Step = {
  id?: string;
  name?: string;
  if?: string;
  run?: string;
  uses?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
};
type Job = {
  needs?: string | string[];
  if?: string;
  name?: string;
  permissions?: Record<string, string>;
  environment?: unknown;
  strategy?: Record<string, unknown>;
  outputs?: Record<string, string>;
  env?: Record<string, string>;
  steps?: Step[];
};

function workflow() {
  const source = readFileSync(join(import.meta.dirname, "../.github/workflows/publish-npm.yml"), "utf8");
  return load(source) as {
    on: { workflow_call: { inputs: Record<string, { type?: string; default?: unknown; required?: boolean }> } };
    jobs: Record<string, Job>;
  };
}

function step(job: Job, key: string) {
  const found = job.steps?.find(s => s.id === key || s.name === key || s.run === key);
  assert(found, `Missing step ${key}`);
  return found;
}

function evaluate(expression: string, context: Record<string, any>) {
  const contextData = JSON.parse(JSON.stringify(context), data.reviver);
  const tokens = new Lexer(expression.replace(/^\$\{\{|\}\}$/g, "")).lex().tokens;
  return new Evaluator(new Parser(tokens, CONTEXTS, []).parse(), contextData).evaluate();
}

function resolveExpression(value: unknown, context: Record<string, any>) {
  if (typeof value !== "string") return value;
  const match = value.match(/^\$\{\{([\s\S]*)\}\}$/);
  if (!match) return value;
  return evaluate(match[1], context).coerceString();
}

function resolveEnv(step: Step, context: Record<string, any>) {
  return Object.fromEntries(Object.entries(step.env ?? {}).map(([key, value]) => [key, String(resolveExpression(value, context))]));
}

function jobContext(
  inputs: Record<string, string>,
  steps: Record<string, { outputs: Record<string, string> }> = {},
  needs: Record<string, unknown> = {},
  matrix: Record<string, unknown> = {},
): Record<string, any> {
  return {
    github: {
      token: "fixture", repository: REPO, sha: SHA, ref: "refs/heads/main", event_name: "push",
      run_id: "123", run_attempt: "1", workflow_ref: WORKFLOW_REF,
    },
    inputs: {
      "track-policy": "", policy: "", "notes-id": "", "package-id": "", binding: "",
      version: "", previous: "", "notes-digest": "", digest: "", ...inputs,
    },
    steps: {
      authority: { outputs: {} }, delivery: { outputs: {} }, plan: { outputs: {} },
      pack: { outputs: {} }, prepare: { outputs: {} }, decide: { outputs: {} }, upload: { outputs: {} },
      ...steps,
    },
    needs: {
      package: { result: "success", outputs: {} }, tag: { result: "success", outputs: {} },
      ...needs,
    },
    matrix,
    job: { workflow_sha: SIGNER },
  };
}

function parseOutputs(file: string) {
  const result: Record<string, string> = {};
  if (!existsSync(file)) return result;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) result[line.slice(0, at)] = line.slice(at + 1);
  }
  return result;
}

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "npm-group-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256(bytes: Buffer) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function sha512hex(file: string) {
  return createHash("sha512").update(readFileSync(file)).digest("hex");
}

function manifest(name: string, extra: Record<string, unknown> = {}) {
  return {
    name,
    version: VERSION,
    publishConfig: { access: "public" },
    repository: { type: "git", url: `git+https://github.com/${REPO}.git` },
    ...extra,
  };
}

const chain = ["@grove/fern", "@grove/fern-kit", "moss"];
const groupPackages = [
  { name: "@grove/fern", file: "grove-0-1.3.0.tgz", manifest: manifest("@grove/fern", { dependencies: { left: "^1.0.0" } }) },
  { name: "@grove/fern-kit", file: "grove-1-1.3.0.tgz", manifest: manifest("@grove/fern-kit", { dependencies: { "@grove/fern": VERSION } }) },
  { name: "moss", file: "grove-2-1.3.0.tgz", manifest: manifest("moss", { peerDependencies: { "@grove/fern-kit": VERSION } }) },
];
const singlePackages = [{ name: "moss", file: "package.tgz", manifest: manifest("moss") }];

type Fixture = {
  cwd: string;
  bin: string;
  state: string;
  policyPin: string;
  notesDigest: string;
  bindingDigest: string;
  digest: string;
};

function writeBin(dir: string, name: string, source: string) {
  writeFileSync(join(dir, name), source, { mode: 0o755 });
}

function fixture(t: TestContext, spec: { packages: typeof groupPackages; configNames?: string[]; single?: boolean; first?: boolean }) {
  const cwd = scratch(t);
  const bin = join(cwd, "bin");
  const state = join(cwd, "state");
  mkdirSync(bin);
  mkdirSync(state);
  mkdirSync(join(cwd, "tools/release"), { recursive: true });
  for (const file of ["npm-policy.ts", "track-policy.ts", "npm-artifacts.ts"]) {
    copyFileSync(join(import.meta.dirname, file), join(cwd, "tools/release", file));
  }
  const packageField = spec.single
    ? { package: spec.packages[0].name }
    : { package: "", packages: spec.configNames };
  const config = {
    version: 1,
    tracks: [{
      name: "stable", prefix: "v", preset: "angular", patch: [], preOne: false, latest: true,
      title: "{tag}", notes: "commits", manifest: "", assets: [], destination: "", ...packageField,
      ...(spec.first ? { initialVersion: VERSION } : {}),
    }],
  };
  const grant = {
    repo: REPO, repositoryId: 789, track: "stable", workflow: "release.yml", event: "push",
    signer: "uinaf/.github/.github/workflows/publish-npm.yml", operation: "npm", ...packageField,
    destination: "", target: "", targetId: 0, path: "", ...(spec.first ? { firstRelease: true } : {}),
  };
  const policyText = JSON.stringify({ version: 1, grants: [grant] });
  const configText = JSON.stringify(config);
  writeFileSync(join(state, "wax.json"), configText);
  writeFileSync(join(state, "external-policy.json"), policyText);
  writeFileSync(join(state, "packages.json"), JSON.stringify(spec.packages.map(p => ({
    name: p.name,
    file: spec.single ? "payload/package.tgz" : `payload/${p.file}`,
  }))));
  writeBin(bin, "gh", `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const state = process.env.STATE_DIR;
const args = process.argv.slice(2);
const repo = process.env.GITHUB_REPOSITORY;
const url = args[args.length - 1];
const print = value => process.stdout.write(typeof value === "string" ? value : JSON.stringify(value));
if (url === "repos/" + repo.split("/")[0] + "/.github/contents/release/npm-authority.json?ref=main") {
  print(fs.readFileSync(path.join(state, "external-policy.json"), "utf8"));
} else if (url === "repos/" + repo + "/contents/wax.json?ref=" + process.env.GITHUB_SHA) {
  print(fs.readFileSync(path.join(state, "wax.json"), "utf8"));
} else if (url === "repos/" + repo) {
  print({ full_name: repo, id: Number(process.env.GITHUB_REPOSITORY_ID) });
} else if (url === "repos/" + repo + "/commits/tags/v" + process.env.VERSION) {
  print({ sha: process.env.GITHUB_SHA });
} else if (url === "repos/" + repo + "/git/ref/heads/main") {
  print({ object: { sha: process.env.GITHUB_SHA } });
} else if (url === "repos/" + repo + "/git/matching-refs/tags/v" + process.env.VERSION ||
  url === "repos/" + repo + "/tags?per_page=3" || url === "repos/" + repo + "/releases?per_page=2") {
  print([]);
} else {
  console.error("Unexpected gh call: " + args.join(" "));
  process.exit(1);
}
`);
  writeBin(bin, "curl", `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const state = process.env.STATE_DIR;
const url = process.argv[process.argv.length - 1];
if (!url.startsWith("https://registry.npmjs.org/")) {
  console.error("Unexpected curl " + url);
  process.exit(1);
}
const name = decodeURIComponent(url.slice("https://registry.npmjs.org/".length));
const registryFile = path.join(state, "registry.json");
const registry = fs.existsSync(registryFile) ? JSON.parse(fs.readFileSync(registryFile, "utf8")) : {};
let body;
if (registry[name]) {
  const integrity = "sha512-" + Buffer.from(registry[name], "hex").toString("base64");
  const base = name.split("/").pop();
  const tarball = "https://registry.npmjs.org/" + name + "/-/" + base + "-" + process.env.VERSION + ".tgz";
  body = JSON.stringify({ "dist-tags": { latest: process.env.VERSION },
    versions: { [process.env.VERSION]: { dist: { integrity, tarball } } } });
} else if (!process.env.PREVIOUS) {
  const stage = "0.0.0-stage";
  body = JSON.stringify({ "dist-tags": { latest: stage }, versions: { [stage]: {} }, time: { created: "t", modified: "t", [stage]: "t" } });
} else {
  body = JSON.stringify({ "dist-tags": { latest: process.env.PREVIOUS.replace(/^v/, "") }, versions: {} });
}
process.stdout.write(body + "\\n200");
`);
  writeBin(bin, "sleep", `#!/bin/sh
echo "Unexpected sleep $*" >&2
exit 1
`);
  writeBin(bin, "npm", `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const state = process.env.STATE_DIR;
const args = process.argv.slice(2);
if (args[0] !== "publish") {
  console.error("Unexpected npm " + args.join(" "));
  process.exit(1);
}
if (process.env.GH_TOKEN) {
  console.error("npm upload inherited GH_TOKEN");
  process.exit(1);
}
const file = args[1];
// npm reads payload/x.tgz without ./ as a GitHub repository.
if (!file.startsWith("./")) {
  console.error("Not a local file: " + file);
  process.exit(1);
}
const packages = JSON.parse(fs.readFileSync(path.join(state, "packages.json"), "utf8"));
const entry = packages.find(p => path.normalize(p.file) === path.normalize(file));
if (!entry) {
  console.error("Unexpected upload file " + file);
  process.exit(1);
}
const hash = crypto.createHash("sha512").update(fs.readFileSync(file)).digest("hex");
const registryFile = path.join(state, "registry.json");
const registry = fs.existsSync(registryFile) ? JSON.parse(fs.readFileSync(registryFile, "utf8")) : {};
if (registry[entry.name]) {
  console.error("Second upload of " + entry.name);
  process.exit(1);
}
registry[entry.name] = hash;
fs.writeFileSync(registryFile, JSON.stringify(registry));
fs.appendFileSync(path.join(state, "uploads.jsonl"), JSON.stringify(args) + "\\n");
`);
  if (waxBinary) symlinkSync(resolve(waxBinary), join(bin, "wax"));
  mkdirSync(join(cwd, "plan"));
  writeFileSync(join(cwd, "plan/notes.md"), NOTES);
  const notesDigest = sha256(Buffer.from(NOTES));
  const bindingText = JSON.stringify({
    repo: REPO, sha: SHA, track: "stable", tag: `v${VERSION}`,
    configuration: sha256(Buffer.from(configText)), notes: notesDigest,
    ...(spec.first ? { firstPolicy: sha256(Buffer.from(policyText)) } : {}),
  });
  writeFileSync(join(cwd, "plan/binding.json"), bindingText);
  const bindingDigest = sha256(Buffer.from(bindingText));
  mkdirSync(join(cwd, "tested"));
  for (const p of spec.packages) {
    const dir = mkdtempSync(join(cwd, "pack-"));
    mkdirSync(join(dir, "package"));
    writeFileSync(join(dir, "package/package.json"), JSON.stringify(p.manifest));
    execFileSync("tar", ["-czf", join(cwd, "tested", p.file), "-C", dir, "package"]);
  }
  let digest: string;
  if (spec.single) {
    digest = sha512hex(join(cwd, "tested", spec.packages[0].file));
  } else {
    const rows = spec.packages.map(p => `${sha512hex(join(cwd, "tested", p.file))}  ${p.file}`).join("\n") + "\n";
    writeFileSync(join(cwd, "tested/SHA512SUMS"), rows);
    digest = sha512hex(join(cwd, "tested/SHA512SUMS"));
  }
  return {
    cwd, bin, state, policyPin: sha256(Buffer.from(policyText)), notesDigest, bindingDigest, digest,
  };
}

function inputsFor(f: Fixture, previous = PREVIOUS) {
  return {
    "track-policy": "", policy: f.policyPin, "notes-id": "11", "package-id": "22",
    binding: f.bindingDigest, version: VERSION, previous, "notes-digest": f.notesDigest, digest: f.digest,
  };
}

function baseEnv(f: Fixture, output: string) {
  return {
    PATH: `${f.bin}:${process.env.PATH}`, HOME: f.cwd, STATE_DIR: f.state,
    GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: REPO, GITHUB_REPOSITORY_ID: REPO_ID,
    GITHUB_SHA: SHA, GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "push",
    GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "1", GITHUB_WORKFLOW_REF: WORKFLOW_REF,
    GITHUB_OUTPUT: output, VERSION, PREVIOUS, SIGNER_SHA: SIGNER,
  };
}

function runAuthority(f: Fixture, inputs: Record<string, string>) {
  const pkg = workflow().jobs.package;
  const output = join(f.cwd, "authority-output");
  writeFileSync(output, "");
  const context = jobContext(inputs);
  const env = baseEnv(f, output);
  const validate = step(pkg, "Validate inputs");
  const validated = spawnSync("sh", ["-c", validate.run!], { cwd: f.cwd, encoding: "utf8", env: { ...env, ...resolveEnv(validate, context) } });
  if (validated.status !== 0) return { validated };
  const authority = step(pkg, "authority");
  const auth = spawnSync("sh", ["-c", authority.run!], { cwd: f.cwd, encoding: "utf8", env: { ...env, ...resolveEnv(authority, context) } });
  return { validated, auth };
}

function runPackage(f: Fixture, inputs: Record<string, string>) {
  const pkg = workflow().jobs.package;
  const output = join(f.cwd, "package-output");
  writeFileSync(output, "");
  const context = jobContext(inputs);
  const env = baseEnv(f, output);
  const validate = step(pkg, "Validate inputs");
  const validated = spawnSync("sh", ["-c", validate.run!], { cwd: f.cwd, encoding: "utf8", env: { ...env, ...resolveEnv(validate, context) } });
  assert.equal(validated.status, 0, validated.stderr);
  const authority = step(pkg, "authority");
  const auth = spawnSync("sh", ["-c", authority.run!], { cwd: f.cwd, encoding: "utf8", env: { ...env, ...resolveEnv(authority, context) } });
  assert.equal(auth.status, 0, auth.stderr);
  context.steps.authority.outputs = parseOutputs(output);
  const stage = pkg.steps?.find(s => s.run === "node tools/release/npm-artifacts.ts");
  assert(stage, "Missing ready archive staging step");
  const staged = spawnSync("sh", ["-c", stage.run!], { cwd: f.cwd, encoding: "utf8", env: { ...env, ...resolveEnv(stage, context) } });
  assert.equal(staged.status, 0, staged.stderr);
  const prepare = step(pkg, "prepare");
  const prep = spawnSync("sh", ["-c", prepare.run!], { cwd: f.cwd, encoding: "utf8", env: { ...env, ...resolveEnv(prepare, context) } });
  assert.equal(prep.status, 0, prep.stderr);
  context.steps.prepare.outputs = parseOutputs(output);
  const jobOutputs: Record<string, string> = {};
  for (const [key, value] of Object.entries(pkg.outputs ?? {})) jobOutputs[key] = String(resolveExpression(value, context));
  return { output: parseOutputs(output), jobOutputs };
}

function runNpm(f: Fixture, packageOutputs: Record<string, string>, packageName: string, expectedFile?: string) {
  const job = workflow().jobs.npm;
  const dir = mkdtempSync(join(f.cwd, "npm-"));
  mkdirSync(join(dir, "tools/release"), { recursive: true });
  for (const file of ["npm-policy.ts", "track-policy.ts"]) {
    copyFileSync(join(import.meta.dirname, file), join(dir, "tools/release", file));
  }
  cpSync(join(f.cwd, "payload"), join(dir, "payload"), { recursive: true });
  const output = join(dir, "output");
  writeFileSync(output, "");
  const context = jobContext({}, {}, {
    package: { result: "success", outputs: packageOutputs },
    tag: { result: "success", outputs: { state: "reserved", attempt: "1" } },
  }, { package: packageName });
  const env = { ...baseEnv(f, output), ...resolveEnv({ env: job.env }, context) };
  const authority = job.steps?.find(s => s.run === "node tools/release/npm-policy.ts");
  assert(authority, "Missing npm authority step");
  const auth = spawnSync("sh", ["-c", authority.run!], { cwd: dir, encoding: "utf8", env: { ...env, ...resolveEnv(authority, context) } });
  assert.equal(auth.status, 0, auth.stderr);
  context.steps.authority.outputs = parseOutputs(output);
  const decide = step(job, "decide");
  const decided = spawnSync("sh", ["-c", decide.run!], { cwd: dir, encoding: "utf8", env: { ...env, ...resolveEnv(decide, context) } });
  assert.equal(decided.status, 0, decided.stderr);
  context.steps.decide.outputs = parseOutputs(output);
  assert.equal(context.steps.decide.outputs.state, "eligible", decided.stderr);
  if (expectedFile !== undefined) assert.equal(context.steps.decide.outputs.file, expectedFile);
  else assert.equal(context.steps.decide.outputs.file, undefined);
  const upload = step(job, "Publish tested npm archive");
  const uploaded = spawnSync("sh", ["-c", upload.run!], { cwd: dir, encoding: "utf8", env: { ...env, ...resolveEnv(upload, context) } });
  assert.equal(uploaded.status, 0, uploaded.stderr);
  return { decide: context.steps.decide.outputs, uploaded };
}

test("ready archive inputs reject incomplete and mixed sets before any work", () => {
  const validate = step(workflow().jobs.package, "Validate inputs");
  const run = (inputs: Record<string, string>) =>
    spawnSync("sh", ["-c", validate.run!], { encoding: "utf8", env: resolveEnv(validate, jobContext(inputs)) });
  const empty = {
    "track-policy": "", policy: "", "notes-id": "", "package-id": "", binding: "",
    version: "", previous: "", "notes-digest": "", digest: "",
  };
  const ready = {
    "track-policy": "", policy: `sha256:${"1".repeat(64)}`, "notes-id": "11", "package-id": "22",
    binding: `sha256:${"2".repeat(64)}`, version: "1.3.0", previous: "",
    "notes-digest": `sha256:${"3".repeat(64)}`, digest: "a".repeat(128),
  };
  const text = (result: ReturnType<typeof run>) => result.stdout + result.stderr;
  assert.equal(run(empty).status, 0);
  assert.equal(run({ ...ready, "track-policy": `sha256:${"4".repeat(64)}` }).status, 1);
  assert.match(text(run({ ...ready, "track-policy": `sha256:${"4".repeat(64)}` })), /Use either track-policy or policy/);
  for (const key of ["notes-id", "package-id", "binding", "version", "notes-digest", "digest"]) {
    const result = run({ ...ready, [key]: "" });
    assert.notEqual(result.status, 0, key);
    assert.match(text(result), /Ready archives need/);
  }
  for (const key of ["notes-id", "package-id"]) {
    for (const value of ["x", "0"]) {
      const result = run({ ...ready, [key]: value });
      assert.notEqual(result.status, 0, `${key}=${value}`);
      assert.match(text(result), /positive artifact ID/);
    }
  }
  assert.equal(run({ ...ready, previous: "" }).status, 0);
  assert.equal(run({ ...ready, previous: "v1.2.3" }).status, 0);
  assert.equal(run({ ...ready, "track-policy": "", policy: "" }).status, 1);
  assert.match(text(run({ ...ready, "track-policy": "", policy: "" })), /Archive delivery requires the original track policy/);
  for (const key of ["notes-id", "package-id", "binding", "version", "previous", "notes-digest", "digest"]) {
    const result = run({ ...empty, [key]: "x" });
    assert.notEqual(result.status, 0, key);
    assert.match(text(result), /Archive delivery requires the original track policy/);
  }
  assert.equal(run({ ...ready, "track-policy": `sha256:${"4".repeat(64)}`, policy: "" }).status, 0);
});

test("ready archives accept an empty previous for a first release", () => {
  const f = {
    cwd: "", bin: "", state: "", policyPin: `sha256:${"1".repeat(64)}`,
    notesDigest: `sha256:${"2".repeat(64)}`, bindingDigest: `sha256:${"3".repeat(64)}`, digest: "a".repeat(128),
  };
  const prepare = step(workflow().jobs.package, "prepare");
  const context = jobContext(inputsFor(f, ""), { authority: { outputs: { pin: f.policyPin } } });
  assert.equal(resolveEnv(prepare, context).PREVIOUS, "");
});

test("ready artifacts refuse foreign, colliding, mixed and symlinked files", (t) => {
  const stage = step(workflow().jobs.package, "node tools/release/npm-artifacts.ts");
  const make = () => {
    const cwd = scratch(t);
    mkdirSync(join(cwd, "tools/release"), { recursive: true });
    copyFileSync(join(import.meta.dirname, "npm-artifacts.ts"), join(cwd, "tools/release/npm-artifacts.ts"));
    mkdirSync(join(cwd, "plan"));
    writeFileSync(join(cwd, "plan/binding.json"), "{}\n");
    writeFileSync(join(cwd, "plan/notes.md"), "notes\n");
    mkdirSync(join(cwd, "tested"));
    writeFileSync(join(cwd, "tested/SHA512SUMS"), "sums\n");
    writeFileSync(join(cwd, "tested/a.tgz"), "archive\n");
    writeFileSync(join(cwd, "authority.json"), "{}\n");
    return cwd;
  };
  const run = (cwd: string) => spawnSync("sh", ["-c", stage.run!], { cwd, encoding: "utf8" });
  const valid = make();
  const ok = run(valid);
  assert.equal(ok.status, 0, ok.stderr);
  for (const name of ["binding.json", "notes.md", "SHA512SUMS", "a.tgz", "authority.json"]) {
    assert(existsSync(join(valid, "payload", name)), name);
  }
  const foreignPackage = make();
  writeFileSync(join(foreignPackage, "tested/extra.txt"), "extra\n");
  const foreign = run(foreignPackage);
  assert.notEqual(foreign.status, 0);
  assert.match(foreign.stderr, /Unexpected file in package artifact: extra.txt/);
  const foreignNotes = make();
  writeFileSync(join(foreignNotes, "plan/extra.txt"), "extra\n");
  const notes = run(foreignNotes);
  assert.notEqual(notes.status, 0);
  assert.match(notes.stderr, /Unexpected file in notes artifact: extra.txt/);
  const collision = make();
  writeFileSync(join(collision, "tested/notes.md"), "notes\n");
  const collided = run(collision);
  assert.notEqual(collided.status, 0);
  assert.match(collided.stderr, /Artifacts contain colliding file notes.md/);
  const symlink = make();
  writeFileSync(join(symlink, "outside.tgz"), "archive\n");
  rmSync(join(symlink, "tested/a.tgz"));
  symlinkSync(join(symlink, "outside.tgz"), join(symlink, "tested/a.tgz"));
  const linked = run(symlink);
  assert.notEqual(linked.status, 0);
  assert.match(linked.stderr, /not a regular file/);
  const directory = make();
  mkdirSync(join(directory, "tested/sub"));
  const nested = run(directory);
  assert.notEqual(nested.status, 0);
  assert.match(nested.stderr, /not a regular file/);
  const missing = make();
  rmSync(join(missing, "plan/notes.md"));
  const absent = run(missing);
  assert.notEqual(absent.status, 0);
  assert.match(absent.stderr, /Notes artifact is missing notes.md/);
  const single = make();
  rmSync(join(single, "tested/SHA512SUMS"));
  rmSync(join(single, "tested/a.tgz"));
  writeFileSync(join(single, "tested/package.tgz"), "archive\n");
  assert.equal(run(single).status, 0);
  const mixed = make();
  writeFileSync(join(mixed, "tested/package.tgz"), "archive\n");
  rmSync(join(mixed, "tested/SHA512SUMS"));
  const mixedRun = run(mixed);
  assert.notEqual(mixedRun.status, 0);
  assert.match(mixedRun.stderr, /Package artifact must contain package\.tgz or SHA512SUMS/);
});

test("ready archives change the npm policy only when the expected pin matches", waxTest, (t) => {
  const f = fixture(t, { packages: groupPackages, configNames: [...chain].reverse() });
  const good = runAuthority(f, inputsFor(f));
  assert.equal(good.validated.status, 0, good.validated.stderr);
  assert.equal(good.auth?.status, 0, good.auth?.stderr);
  rmSync(join(f.cwd, "authority.json"));
  const wrong = runAuthority(f, { ...inputsFor(f), policy: `sha256:${"f".repeat(64)}` });
  assert.equal(wrong.validated.status, 0, wrong.validated.stderr);
  assert.notEqual(wrong.auth?.status, 0);
  assert.match(wrong.auth?.stderr ?? "", /npm policy changed/);
});

test("ready archives publish a group in dependency order with one upload each", waxTest, (t) => {
  const f = fixture(t, { packages: groupPackages, configNames: [...chain].reverse() });
  const pkg = runPackage(f, inputsFor(f));
  assert.deepEqual(JSON.parse(pkg.jobOutputs.packages), chain);
  assert.equal(pkg.jobOutputs.policy, f.policyPin);
  assert.equal(pkg.jobOutputs.version, VERSION);
  assert.equal(pkg.jobOutputs.previous, PREVIOUS);
  assert.equal(pkg.jobOutputs.binding, f.bindingDigest);
  assert.equal(pkg.jobOutputs.digest, f.digest);
  assert.equal(pkg.jobOutputs.notes_digest, f.notesDigest);
  assert.deepEqual(
    groupPackages.map(p => readFileSync(join(f.cwd, "payload", p.file)).length > 0),
    [true, true, true],
  );
  for (let i = 0; i < chain.length; i++) {
    runNpm(f, pkg.jobOutputs, chain[i], `payload/${groupPackages[i].file}`);
  }
  const uploads = readFileSync(join(f.state, "uploads.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(uploads.map(args => args[1]), groupPackages.map(p => `./payload/${p.file}`));
  assert.equal(uploads.length, 3);
  const registry = JSON.parse(readFileSync(join(f.state, "registry.json"), "utf8"));
  assert.deepEqual(Object.keys(registry).sort(), [...chain].sort());
});

test("ready archives publish a group for the first time without a previous version", waxTest, (t) => {
  const f = fixture(t, { packages: groupPackages, configNames: [...chain].reverse(), first: true });
  const pkg = runPackage(f, inputsFor(f, ""));
  assert.equal(pkg.jobOutputs.previous, "");
  for (let i = 0; i < chain.length; i++) runNpm(f, pkg.jobOutputs, chain[i], `payload/${groupPackages[i].file}`);
  const uploads = readFileSync(join(f.state, "uploads.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)[1]);
  assert.deepEqual(uploads, groupPackages.map(p => `./payload/${p.file}`));
});

test("ready archives publish a single package with the same npm command", waxTest, (t) => {
  const f = fixture(t, { packages: singlePackages, single: true });
  const pkg = runPackage(f, inputsFor(f));
  assert.deepEqual(JSON.parse(pkg.jobOutputs.packages), ["moss"]);
  assert.equal(pkg.jobOutputs.policy, f.policyPin);
  const result = runNpm(f, pkg.jobOutputs, "moss");
  assert.equal(result.decide.file, undefined);
  const uploads = readFileSync(join(f.state, "uploads.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(uploads, [
    ["publish", "./payload/package.tgz", "--ignore-scripts", "--access", "public", "--provenance"],
  ]);
});

test("npm policy keeps group and first release grants unchanged for bundled and external owners", (t) => {
  const cwd = scratch(t);
  for (const file of ["npm-policy.ts", "track-policy.ts"]) {
    copyFileSync(join(import.meta.dirname, file), join(cwd, file));
  }
  const bundledGrants = [
    { repo: "uinaf/sample-group", repositoryId: 501, track: "stable", workflow: "release.yml", event: "push",
      signer: "uinaf/.github/.github/workflows/publish-npm.yml", operation: "npm", package: "",
      packages: ["@uinaf/a", "@uinaf/b"], destination: "", target: "", targetId: 0, path: "" },
    { repo: "uinaf/sample-first", repositoryId: 502, track: "stable", workflow: "release.yml", event: "push",
      signer: "uinaf/.github/.github/workflows/publish-npm.yml", operation: "npm", package: "@uinaf/first",
      destination: "", target: "", targetId: 0, path: "", firstRelease: true },
  ];
  const bundledText = JSON.stringify({ version: 1, grants: bundledGrants });
  writeFileSync(join(cwd, "npm-authority.json"), bundledText);
  const source = readFileSync(join(cwd, "npm-policy.ts"), "utf8");
  writeFileSync(join(cwd, "npm-policy.ts"), source.replace(/const bundled = "sha256:[0-9a-f]{64}";/, `const bundled = "${sha256(Buffer.from(bundledText))}";`));
  const runBundled = (grant: (typeof bundledGrants)[number]) => spawnSync(process.execPath, [
    "--input-type=module", "-e",
    'import { npmPolicy } from "./npm-policy.ts"; const r = npmPolicy(process.env, () => { throw Error("unexpected owner read"); }); process.stdout.write(JSON.stringify({ pin: r.pin, policy: JSON.parse(r.bytes.toString()) }));',
  ], {
    cwd, encoding: "utf8", env: {
      GITHUB_REPOSITORY: grant.repo, GITHUB_REPOSITORY_ID: String(grant.repositoryId),
      GITHUB_WORKFLOW_REF: `${grant.repo}/.github/workflows/release.yml@refs/heads/main`,
      EXPECTED_POLICY: sha256(Buffer.from(bundledText)),
    },
  });
  for (const grant of bundledGrants) {
    const result = runBundled(grant);
    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.pin, sha256(Buffer.from(bundledText)));
    assert.deepEqual(parsed.policy, { version: 1, grants: bundledGrants });
  }
  const externalGrants = [
    { repo: "example/group", repositoryId: 601, track: "stable", workflow: "release.yml", event: "push",
      signer: "uinaf/.github/.github/workflows/publish-npm.yml", operation: "npm", package: "",
      packages: ["@example/a", "@example/b"], destination: "", target: "", targetId: 0, path: "" },
    { repo: "example/first", repositoryId: 602, track: "stable", workflow: "release.yml", event: "push",
      signer: "uinaf/.github/.github/workflows/publish-npm.yml", operation: "npm", package: "@example/first",
      destination: "", target: "", targetId: 0, path: "", firstRelease: true },
  ];
  const externalBytes = Buffer.from(JSON.stringify({ version: 1, grants: externalGrants }));
  for (const grant of externalGrants) {
    const expected = Buffer.from(JSON.stringify({ version: 1, grants: [grant] }));
    const env = {
      GITHUB_REPOSITORY: grant.repo, GITHUB_REPOSITORY_ID: String(grant.repositoryId),
      GITHUB_WORKFLOW_REF: `${grant.repo}/.github/workflows/release.yml@refs/heads/main`,
    };
    const result = npmPolicy(env, () => externalBytes);
    assert.equal(result.pin, sha256(expected));
    assert.deepEqual(JSON.parse(result.bytes.toString()), { version: 1, grants: [grant] });
    assert.deepEqual(npmPolicy({ ...env, EXPECTED_POLICY: result.pin }, () => externalBytes), result);
    assert.throws(() => npmPolicy({ ...env, EXPECTED_POLICY: `sha256:${"0".repeat(64)}` }, () => externalBytes), /npm policy changed/);
  }
});

test("single-package helpers refuse npm groups with a clear message", (t) => {
  const config = { version: 1, tracks: [{ name: "stable", package: "", packages: ["@example/a", "@example/b"] }] };
  const policy = Buffer.from(JSON.stringify({
    version: 1,
    grants: [{ repo: "example/group", repositoryId: 1, track: "stable", operation: "npm", package: "", packages: ["@example/a", "@example/b"] }],
  }));
  assert.throws(() => packageTarget("example/group", config, policy),
    /packageTarget supports one npm package; use ready archives for a group/);
  const cwd = scratch(t);
  mkdirSync(join(cwd, "plan"));
  mkdirSync(join(cwd, "tested"));
  const notes = "## Notes\n";
  writeFileSync(join(cwd, "plan/notes.md"), notes);
  const binding = JSON.stringify({ repo: "example/group", sha: SHA, tag: `v${VERSION}`, track: "stable", notes: sha256(Buffer.from(notes)) });
  writeFileSync(join(cwd, "plan/binding.json"), binding);
  writeFileSync(join(cwd, "tested/package.tgz"), "archive");
  writeFileSync(join(cwd, "authority.json"), JSON.stringify({
    version: 1, grants: [{ repo: "example/group", operation: "npm", package: "", packages: ["@example/a", "@example/b"] }],
  }));
  const before = process.cwd();
  process.chdir(cwd);
  try {
    assert.throws(() => delivery({
      GITHUB_REPOSITORY: "example/group", GITHUB_SHA: SHA, VERSION, PREVIOUS: "v1.2.3",
      DIGEST: sha512hex(join(cwd, "tested/package.tgz")), BINDING: sha256(Buffer.from(binding)),
      NOTES_DIGEST: sha256(Buffer.from(notes)),
    }, () => assert.fail("unsigned")), /delivery supports one npm package; use ready archives for a group/);
  } finally {
    process.chdir(before);
  }
});

test("publish-npm uploads a matrix and plan-track selects the npm policy", () => {
  const wf = workflow();
  assert.equal(wf.on.workflow_call.inputs.policy.type, "string");
  for (const key of ["track-policy", "policy", "notes-id", "package-id", "binding", "version", "previous", "notes-digest", "digest"]) {
    assert.equal(wf.on.workflow_call.inputs[key]?.required, undefined, key);
  }
  const pkg = wf.jobs.package;
  assert.equal(pkg.steps?.[0].name, "Validate inputs");
  const project = pkg.steps?.find(s => s.uses?.startsWith("actions/checkout@") && s.with?.path === "project");
  assert.equal(project?.if, "inputs.track-policy == '' && inputs.policy == ''");
  const plan = pkg.steps?.find(s => s.run === "wax plan-track stable project");
  assert.equal(plan?.if, "inputs.track-policy == '' && inputs.policy == ''");
  assert.equal(step(pkg, "authority").env?.PLANNED_POLICY, "${{ inputs.policy }}");
  const prepare = step(pkg, "prepare");
  assert.equal(prepare.run, 'wax prepare-npm "$POLICY" "$BINDING"');
  assert.equal(pkg.outputs?.packages, "${{ steps.prepare.outputs.packages }}");
  const upload = step(pkg, "upload");
  assert.equal(upload.with?.path, "payload");
  const npm = wf.jobs.npm;
  assert.equal(npm.name, undefined);
  assert.deepEqual(npm.strategy, {
    "max-parallel": 1,
    "fail-fast": false,
    matrix: { package: "${{ fromJSON(needs.package.outputs.packages) }}" },
  });
  assert.deepEqual(npm.permissions, { contents: "read", "id-token": "write" });
  assert.deepEqual(npm.environment, { name: "release", deployment: false });
  assert.equal(step(npm, "decide").run, 'wax decide-npm "$POLICY" "$BINDING" "$PACKAGE"');
  assert.equal(step(npm, "decide").env?.PACKAGE, "${{ matrix.package }}");
  assert.equal(step(npm, "Publish tested npm archive").run, 'npm publish "./$FILE" --ignore-scripts --access public --provenance');
  assert.equal(step(npm, "Publish tested npm archive").env?.FILE, "${{ steps.decide.outputs.file || 'payload/package.tgz' }}");
  assert.deepEqual(wf.jobs.inspect.needs, ["package", "npm"]);
  assert.match(wf.jobs.inspect.if ?? "", /needs\.npm\.result == 'success'/);
  assert.deepEqual(wf.jobs.github.needs, ["package", "inspect"]);
  const planTrack = load(readFileSync(join(import.meta.dirname, "../.github/workflows/plan-track.yml"), "utf8")) as {
    on: { workflow_call: { inputs: Record<string, { type?: string; default?: unknown }> } };
    jobs: { plan: Job };
  };
  assert.deepEqual(planTrack.on.workflow_call.inputs.npm, {
    description: "Plan an npm package or group with the npm owner policy", type: "boolean", default: false,
  });
  const steps = planTrack.jobs.plan.steps ?? [];
  const track = steps.find(s => s.run === "node tools/release/track-policy.ts");
  const npmPolicyStep = steps.find(s => s.run === "node tools/release/npm-policy.ts");
  assert.equal(track?.if, "${{ !inputs.npm }}");
  assert.equal(npmPolicyStep?.if, "${{ inputs.npm }}");
  assert.equal(steps.find(s => s.run === 'wax plan-track stable project "$POLICY"')?.env?.POLICY,
    "${{ steps.authority.outputs.pin || steps.npm-authority.outputs.pin }}");
  assert.equal(planTrack.jobs.plan.outputs?.policy,
    "${{ steps.authority.outputs.pin || steps.npm-authority.outputs.pin }}");
});

test("the README group example never reuses an artifact name of the shared workflows", () => {
  const uploads = (source: string) => Object.values((load(source) as { jobs: Record<string, Job> }).jobs)
    .flatMap(job => job.steps ?? [])
    .filter(s => s.uses?.startsWith("actions/upload-artifact@"))
    .map(s => String(s.with?.name));
  const readme = readFileSync(join(import.meta.dirname, "../README.md"), "utf8");
  const section = readme.slice(readme.indexOf("## Release a group of npm packages"));
  const example = section.match(/```yaml\n(name: Release\n[\s\S]*?)```/);
  assert(example, "Missing the group example");
  const shared = ["plan-track", "publish-npm"].flatMap(name =>
    uploads(readFileSync(join(import.meta.dirname, `../.github/workflows/${name}.yml`), "utf8")));
  const names = [...uploads(example[1].replaceAll("<sha>", "a".repeat(40))), ...shared];
  assert.equal(names.length, 3);
  assert.equal(new Set(names).size, names.length, names.join(", "));
});

test("the tag waits for the npm check, which has the same identity as the upload", () => {
  const { preflight, tag, npm } = workflow().jobs;
  assert.deepEqual([preflight.environment, preflight.permissions], [npm.environment, npm.permissions]);
  const packages = JSON.stringify(["@grove/fern", "moss"]);
  const runs = (job: Job, inputs: Record<string, string>, version: string, result = "success") =>
    evaluate(job.if!, jobContext(inputs, {}, { package: { outputs: { version, packages } }, preflight: { result } })).coerceString();
  const env = resolveEnv(step(preflight, "node tools/release/npm-check.ts"),
    jobContext({}, {}, { package: { outputs: { packages } } }));
  assert.deepEqual(env, { PACKAGES: packages });
  assert([tag.needs].flat().includes("preflight"));
  for (const job of [preflight, tag]) {
    assert.equal(runs(job, {}, VERSION), "true");
    assert.equal(runs(job, {}, ""), "false");
    assert.equal(runs(job, { "track-policy": "sha256:fixture" }, VERSION), "false");
  }
  for (const result of ["failure", "skipped"]) assert.equal(runs(tag, {}, VERSION, result), "false");
  // Archive delivery skips the check and the tag, and still uploads.
  assert.equal(evaluate(npm.if!.replace("cancelled()", "false"), jobContext({ "track-policy": "sha256:fixture" }, {},
    { tag: { result: "skipped", outputs: {} } })).coerceString(), "true");
});
