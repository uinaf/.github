import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { latest, plan } from "./plan.ts";
import { target } from "./publish.ts";

const { repository, sha } = target("cli");
const previous = latest(repository);
const release = await plan("project", repository, previous, sha, "cli", process.env.GITHUB_RUN_ATTEMPT);
if (release) {
  execFileSync("gh", ["release", "verify", previous, "-R", repository], { stdio: "inherit", timeout: 30_000 });
  assert(process.env.GITHUB_OUTPUT);
  writeFileSync("notes.md", release.notes);
  appendFileSync(process.env.GITHUB_OUTPUT, `version=${release.version}\n`);
}
