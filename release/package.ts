import { execFileSync } from "node:child_process";
import { accessSync, appendFileSync, constants, mkdtempSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { digest, stable, target, verifyArchive } from "./archive.ts";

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

type Trial = (consumer: string, run: (command: string, ...args: string[]) => string, version: string) => void | Promise<void>;

function trial(consumer: string, targets: ReturnType<typeof commands>, version: string, check: Trial) {
  const run = (command: string, ...args: string[]) => {
    assert(targets && Object.hasOwn(targets, command), `Missing command: ${command}`);
    const installed = join(consumer, "node_modules/.bin", command);
    return execFileSync(process.execPath, ["--permission", `--allow-fs-read=${consumer}`, installed, ...args], {
      cwd: consumer, env: {}, encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
    }).trim();
  };
  return check(consumer, run, version);
}

export async function smoke(consumer: string, name: string, exports: unknown, bin?: unknown, version?: string, check?: Trial) {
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
  if (check) {
    assert(version);
    await trial(realpathSync(consumer), targets, version, check);
  }
  if (targets && exports === undefined) return;
  assert(typeof exports === "string" || (exports && typeof exports === "object" && !Array.isArray(exports)));
  const keys = Object.keys(exports).filter((key) => key.startsWith("."));
  const entries = keys.length ? keys.filter((key) => !key.includes("*")) : ["."];
  assert(entries.length, "Expected at least one explicit export");
  const parent = pathToFileURL(join(consumer, "index.mjs"));
  for (const entry of entries) {
    const url = import.meta.resolve(name + entry.slice(1), parent);
    if (url.endsWith(".css")) assert(readFileSync(new URL(url), "utf8").trim(), "Empty CSS");
    else if (url.endsWith(".md")) assert(readFileSync(new URL(url), "utf8").trim(), "Empty Markdown");
    else if (url.endsWith(".json")) await import(url, { with: { type: "json" } });
    else await import(url);
  }
}

async function pack() {
    const { name, directory } = target();
    const { PREVIOUS, VERSION, NOTES_DIGEST } = process.env;
    assert(PREVIOUS && PREVIOUS.startsWith("v") && VERSION && NOTES_DIGEST);
    stable(PREVIOUS.slice(1));
    stable(VERSION);
    delete process.env.GH_TOKEN;
    const cwd = join("project", directory);
    const path = join(cwd, "package.json");
    assert.equal(realpathSync(path), resolve(path), "Package manifest must stay in the checkout");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(manifest.name, name);
    const hooks = ["prepublishOnly", "prepack"].filter((hook) => typeof manifest.scripts?.[hook] === "string");
    assert(hooks.length > 0, "Missing package build script");
    assert(process.env.GITHUB_OUTPUT);
    const stamped = { ...manifest, version: VERSION };
    writeFileSync(path, JSON.stringify(stamped, null, 2) + "\n");
    const output = process.cwd();
    const pnpm = (...args: string[]) => execFileSync("pnpm", args, { cwd, stdio: "inherit" });
    for (const hook of hooks) pnpm("run", hook);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), stamped, "Build changed the package manifest");
    pnpm("pack", "--ignore-scripts", "--pack-destination", output);
    const archive = join(output, "package.tgz");
    renameSync(`${name.replace(/^@/, "").replace("/", "-")}-${VERSION}.tgz`, archive);
    const hash = digest(archive);
    const packed = verifyArchive(archive, name, {
      PREVIOUS,
      VERSION,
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
    let check: Trial | undefined;
    if (manifest.bin !== undefined) {
      const script = resolve("project/.github/test-installed.mjs");
      assert.equal(realpathSync(script), script);
      check = (await import(pathToFileURL(script).href)).default;
      assert.equal(typeof check, "function");
    }
    await smoke(consumer, name, manifest.exports, manifest.bin, VERSION, check);
    if (typeof manifest.scripts["test:archive"] === "string") {
      pnpm("run", "test:archive", archive);
    }
    assert.equal(digest(archive), hash, "The installation trial changed the archive");
    const notesHash = createHash("sha256").update(readFileSync("notes.md")).digest("hex");
    assert.equal(`sha256:${notesHash}`, NOTES_DIGEST, "Release notes changed during packaging");
    appendFileSync(process.env.GITHUB_OUTPUT, `digest=${hash}\n`);
}

if (import.meta.main) await pack();
