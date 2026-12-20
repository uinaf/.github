import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("semantic checks reject broken presets regardless of path spelling", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "preset-paths-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const script = join(import.meta.dirname, "resolve-presets.mjs");
  for (const file of ["renovate-config.json", "renovate-vite-plus.json"]) {
    const absolute = join(cwd, file);
    writeFileSync(absolute, "{}");
    for (const arg of [file, `./${file}`, absolute]) {
      const result = spawnSync(process.execPath, [script, arg], { cwd, encoding: "utf8" });
      assert.equal(result.status, 1, `${arg}: ${result.stdout}${result.stderr}`);
      assert.match(result.stderr, /effect patch group/);
    }
  }
});
