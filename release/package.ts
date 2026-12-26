import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { plan } from "./plan.ts";
import { digest, target, verifyArchive } from "./publish.ts";

export async function smoke(consumer: string, name: string, exports: unknown) {
  assert(typeof exports === "string" || (exports && typeof exports === "object" && !Array.isArray(exports)));
  const keys = Object.keys(exports).filter((key) => key.startsWith("."));
  const parent = pathToFileURL(join(consumer, "index.mjs"));
  for (const entry of new Set([".", ...keys])) {
    if (entry.includes("*")) continue;
    const url = import.meta.resolve(name + entry.slice(1), parent);
    if (url.endsWith(".json")) await import(url, { with: { type: "json" } });
    else await import(url);
  }
}

if (import.meta.main) {
  const { repository, sha, name } = target();
  const previous = execFileSync(
    "gh",
    ["api", `repos/${repository}/releases/latest`, "--jq", "select(.immutable).tag_name"],
    { encoding: "utf8" },
  ).trim();
  const result = await plan("project", repository, previous, sha);
  if (result) {
    execFileSync("gh", ["release", "verify", previous, "-R", repository], { stdio: "inherit" });
    const manifest = JSON.parse(readFileSync("project/package.json", "utf8"));
    assert.equal(manifest.name, name);
    assert(typeof manifest.scripts?.prepublishOnly === "string");
    assert(process.env.GITHUB_OUTPUT);
    writeFileSync(
      "project/package.json",
      JSON.stringify({ ...manifest, version: result.version }, null, 2) + "\n",
    );
    const output = process.cwd();
    const pnpm = (...args: string[]) => execFileSync("pnpm", args, { cwd: "project", stdio: "inherit" });
    pnpm("run", "prepublishOnly");
    pnpm("pack", "--ignore-scripts", "--pack-destination", output);
    const archive = join(output, "package.tgz");
    renameSync(`${name.slice(1).replace("/", "-")}-${result.version}.tgz`, archive);
    const hash = digest(archive);
    const packedExports = verifyArchive(archive, name, {
      PREVIOUS: previous,
      VERSION: result.version,
      DIGEST: hash,
    });
    assert.deepEqual(packedExports, manifest.exports, "Packed exports changed");
    const consumer = mkdtempSync(join(tmpdir(), "consumer-"));
    writeFileSync(join(consumer, "package.json"), '{"private":true}');
    const peer = JSON.parse(readFileSync("project/node_modules/vite-plus/package.json", "utf8")).version;
    assert(typeof peer === "string" && /^\d+\.\d+\.\d+$/.test(peer));
    execFileSync(
      "npm",
      ["install", "--ignore-scripts", "--no-fund", "--no-audit", archive, `vite-plus@${peer}`],
      { cwd: consumer, stdio: "inherit" },
    );
    await smoke(consumer, name, manifest.exports);
    writeFileSync("notes.md", result.notes);
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `previous=${previous}\nversion=${result.version}\ndigest=${hash}\n`,
    );
  }
}
