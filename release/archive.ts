import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export function packageTarget(repository: string, config: unknown, policy = readFileSync(new URL("./npm-authority.json", import.meta.url))) {
  assert(config && typeof config === "object" && "version" in config && config.version === 1);
  assert("tracks" in config && Array.isArray(config.tracks));
  const tracks = config.tracks.filter(track => track.name === "stable");
  assert.equal(tracks.length, 1);
  assert(!Array.isArray(tracks[0].packages), "packageTarget supports one npm package; use ready archives for a group");
  const { package: name, packageDirectory: directory = "." } = tracks[0];
  const { grants } = JSON.parse(policy.toString("utf8"));
  const matches = grants.filter((g: Record<string, unknown>) =>
    g.repo === repository && g.track === "stable" && g.operation === "npm");
  assert.equal(matches.length, 1, "Missing or ambiguous npm grant");
  assert(!Array.isArray(matches[0].packages), "packageTarget supports one npm package; use ready archives for a group");
  assert.equal(name, matches[0].package);
  assert(typeof name === "string" && /^(@[a-z0-9_][a-z0-9_.-]*\/)?[a-z0-9_][a-z0-9_.-]*$/.test(name));
  if (Object.hasOwn(tracks[0], "packageDirectory")) {
    assert(typeof directory === "string" && directory.length <= 512 &&
      directory.split("/").every(part => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(part)));
  }
  return { name, directory, workflow: `.github/workflows/${matches[0].workflow}` };
}

export function target() {
  const { GITHUB_REPOSITORY: repository, GITHUB_SHA: sha } = process.env;
  assert.equal(process.env.GITHUB_REF, "refs/heads/main");
  assert(repository && /^[\w-]+\/[\w-][\w.-]*$/.test(repository));
  assert(sha && /^[a-f0-9]{40}$/.test(sha));
  const policy = readFileSync("authority.json");
  assert.equal(`sha256:${createHash("sha256").update(policy).digest("hex")}`, process.env.POLICY);
  const pkg = packageTarget(repository, JSON.parse(readFileSync("project/wax.json", "utf8")), policy);
  assert.equal(process.env.GITHUB_WORKFLOW_REF, `${repository}/${pkg.workflow}@refs/heads/main`);
  return { repository, sha, ...pkg };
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
