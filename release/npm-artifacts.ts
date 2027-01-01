import assert from "node:assert/strict";
import { constants, copyFileSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";

type Kind = "file" | "symlink" | "directory" | "other";
export type ArtifactEntry = { name: string; kind: Kind };

export function checkArtifacts(notes: ArtifactEntry[], packages: ArtifactEntry[]) {
  function names(entries: ArtifactEntry[], label: string) {
    for (const entry of entries) {
      assert.equal(entry.kind, "file", `${label} artifact entry ${entry.name} is not a regular file`);
    }
    return entries.map(entry => entry.name);
  }
  const noteNames = names(notes, "Notes");
  const packageNames = names(packages, "Package");
  const noteSet = new Set(noteNames);
  for (const name of packageNames) {
    assert(!noteSet.has(name), `Artifacts contain colliding file ${name}`);
  }
  for (const name of noteNames) {
    assert(name === "binding.json" || name === "notes.md", `Unexpected file in notes artifact: ${name}`);
  }
  for (const name of ["binding.json", "notes.md"]) {
    assert(noteSet.has(name), `Notes artifact is missing ${name}`);
  }
  const packageSet = new Set(packageNames);
  if (packageSet.has("SHA512SUMS")) {
    for (const name of packageNames) {
      assert(name === "SHA512SUMS" || name.endsWith(".tgz"), `Unexpected file in package artifact: ${name}`);
    }
    assert(packageNames.some(name => name.endsWith(".tgz")), "Package artifact has no .tgz archive");
  } else {
    assert(packageSet.size === 1 && packageSet.has("package.tgz"),
      "Package artifact must contain package.tgz or SHA512SUMS and .tgz files");
  }
  return { notes: noteNames, packages: packageNames };
}

function entries(dir: string): ArtifactEntry[] {
  return readdirSync(dir, { withFileTypes: true }).map(entry => ({
    name: entry.name,
    kind: entry.isFile() ? "file" : entry.isSymbolicLink() ? "symlink" : entry.isDirectory() ? "directory" : "other",
  }));
}

if (import.meta.main) {
  const { notes, packages } = checkArtifacts(entries("plan"), entries("tested"));
  mkdirSync("payload");
  for (const name of notes) copyFileSync(join("plan", name), join("payload", name), constants.COPYFILE_EXCL);
  for (const name of packages) copyFileSync(join("tested", name), join("payload", name), constants.COPYFILE_EXCL);
  copyFileSync("authority.json", join("payload", "authority.json"), constants.COPYFILE_EXCL);
}
