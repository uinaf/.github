import { execFileSync } from "node:child_process";
import { accessSync, appendFileSync, constants, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { latest, plan } from "./plan.ts";
import { digest, target, verifyArchive } from "./publish.ts";

function commands(name: string, bin: unknown) {
  if (bin === undefined) return;
  const entries = typeof bin === "string" ? { [name.slice(name.lastIndexOf("/") + 1)]: bin } : bin;
  assert(entries && typeof entries === "object" && !Array.isArray(entries) && Object.keys(entries).length > 0);
  return Object.fromEntries(Object.entries(entries).map(([command, path]) => {
    assert(/^[\w-][\w.-]*$/.test(command), "Invalid command name");
    assert(typeof path === "string" && path.length > 0);
    return [command, path.replace(/^\.\//, "")];
  }));
}

function trial(consumer: string, name: string, targets: ReturnType<typeof commands>, version?: string) {
  const run = (command: string, ...args: string[]) => {
    assert(targets && Object.hasOwn(targets, command), `Missing command: ${command}`);
    const installed = join(consumer, "node_modules/.bin", command);
    return execFileSync(process.execPath, ["--permission", `--allow-fs-read=${consumer}`, installed, ...args], {
      cwd: consumer, env: {}, encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
    }).trim();
  };
  if (name === "@uinaf/design") assert.match(run("design-check", "--help"), /\bdesign-check\b/);
  if (name === "@uinaf/workspace-kit") {
    assert(version && run("workspace-kit", "--version") === version, "Unexpected workspace-kit version");
  }
  if (name === "@uinaf/agent-plugin-stuff") {
    mkdirSync(join(consumer, "rules"), { recursive: true });
    mkdirSync(join(consumer, "skills/example"), { recursive: true });
    writeFileSync(join(consumer, "rules/example.md"), "Check the build.\n");
    writeFileSync(join(consumer, "skills/example/SKILL.md"),
      "---\nname: example\ndescription: Check the build when asked to verify a release.\n---\nRun the build.\n");
    assert.match(run("plugincheck"), /\b1 skill.*\b1 rule/);
    assert.match(run("rulecheck"), /\b1 rule/);
    assert.match(run("skillcheck", "lint"), /\b1 package/);
  }
}

export async function smoke(consumer: string, name: string, exports: unknown, bin?: unknown, version?: string) {
  const targets = commands(name, bin);
  if (targets) {
    const root = realpathSync(join(consumer, "node_modules", name));
    for (const [command, path] of Object.entries(targets)) {
      const target = realpathSync(join(root, path));
      assert(target.startsWith(`${root}/`), "Command points outside the package");
      const installed = join(consumer, "node_modules/.bin", command);
      assert.equal(realpathSync(installed), target);
      accessSync(installed, constants.X_OK);
      execFileSync(process.execPath, ["--check", target]);
    }
  }
  trial(realpathSync(consumer), name, targets, version);
  if (targets && exports === undefined) return;
  assert(typeof exports === "string" || (exports && typeof exports === "object" && !Array.isArray(exports)));
  const keys = Object.keys(exports).filter((key) => key.startsWith("."));
  const parent = pathToFileURL(join(consumer, "index.mjs"));
  for (const entry of new Set([".", ...keys])) {
    if (entry.includes("*")) continue;
    const url = import.meta.resolve(name + entry.slice(1), parent);
    if (url.endsWith(".css")) assert(readFileSync(new URL(url), "utf8").trim(), "Empty CSS");
    else if (url.endsWith(".json")) await import(url, { with: { type: "json" } });
    else await import(url);
  }
}

if (import.meta.main) {
  const { repository, sha, name, directory } = target();
  const previous = latest(repository);
  const result = await plan("project", repository, previous, sha, "semver", process.env.GITHUB_RUN_ATTEMPT);
  if (result) {
    execFileSync("gh", ["release", "verify", previous, "-R", repository], { stdio: "inherit" });
    delete process.env.GH_TOKEN;
    const cwd = join("project", directory);
    const path = join(cwd, "package.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(manifest.name, name);
    const hooks = ["prepublishOnly", "prepack"].filter((hook) => typeof manifest.scripts?.[hook] === "string");
    assert(hooks.length > 0, "Missing package build script");
    assert(process.env.GITHUB_OUTPUT);
    const stamped = { ...manifest, version: result.version };
    writeFileSync(path, JSON.stringify(stamped, null, 2) + "\n");
    const output = process.cwd();
    const pnpm = (...args: string[]) => execFileSync("pnpm", args, { cwd, stdio: "inherit" });
    for (const hook of hooks) pnpm("run", hook);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), stamped, "Build changed the package manifest");
    pnpm("pack", "--ignore-scripts", "--pack-destination", output);
    const archive = join(output, "package.tgz");
    renameSync(`${name.replace(/^@/, "").replace("/", "-")}-${result.version}.tgz`, archive);
    const hash = digest(archive);
    const packed = verifyArchive(archive, name, {
      PREVIOUS: previous,
      VERSION: result.version,
      DIGEST: hash,
    });
    assert.deepEqual(packed.exports, manifest.exports, "Packed exports changed");
    assert.deepEqual(commands(name, packed.bin), commands(name, manifest.bin), "Packed commands changed");
    const consumer = mkdtempSync(join(tmpdir(), "consumer-"));
    writeFileSync(join(consumer, "package.json"), '{"private":true}');
    const peers = [];
    if (manifest.peerDependencies?.["vite-plus"]) {
      const peer = JSON.parse(readFileSync("project/node_modules/vite-plus/package.json", "utf8")).version;
      assert(typeof peer === "string" && /^\d+\.\d+\.\d+$/.test(peer));
      peers.push(`vite-plus@${peer}`);
    }
    execFileSync(
      "npm",
      ["install", "--ignore-scripts", "--no-fund", "--no-audit", archive, ...peers],
      { cwd: consumer, stdio: "inherit" },
    );
    await smoke(consumer, name, manifest.exports, manifest.bin, result.version);
    writeFileSync("notes.md", result.notes);
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `previous=${previous}\nversion=${result.version}\ndigest=${hash}\n`,
    );
  }
}
