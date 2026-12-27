import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export function packageTarget(repository: string) {
  if (repository === "uinaf/react-json-logic") {
    return {
      name: "react-json-logic",
      directory: "packages/react-json-logic",
      workflow: ".github/workflows/ci.yml",
    };
  }
  return { name: `@${repository.toLowerCase()}`, directory: ".", workflow: ".github/workflows/release.yml" };
}

export function target() {
  const { GITHUB_REPOSITORY: repository, GITHUB_SHA: sha } = process.env;
  assert.equal(process.env.GITHUB_REF, "refs/heads/main");
  assert(repository && /^[\w-]+\/[\w-][\w.-]*$/.test(repository));
  assert(sha && /^[a-f0-9]{40}$/.test(sha));
  return { repository, sha, ...packageTarget(repository) };
}

export function stable(version: string) {
  assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
  const parts = version.split(".").map(Number);
  assert(parts.every(Number.isSafeInteger), "Unsafe version component");
  return parts;
}

export function digest(path: string) {
  return createHash("sha512").update(readFileSync(path)).digest("hex");
}

export function verifyArchive(path: string, name: string, release: { PREVIOUS: string; VERSION: string; DIGEST: string }) {
  assert.equal(digest(path), release.DIGEST, "Artifact changed");
  const manifest = execFileSync("tar", ["-xOzf", path, "package/package.json"], { encoding: "utf8" });
  const pkg = JSON.parse(manifest);
  assert.equal(pkg.name, name, "Unexpected archive package name");
  assert.equal(pkg.version, release.VERSION);
  assert.deepEqual(
    { registry: "https://registry.npmjs.org/", ...pkg.publishConfig },
    { access: "public", registry: "https://registry.npmjs.org/" },
  );
  return { exports: pkg.exports, bin: pkg.bin };
}
