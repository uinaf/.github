import { execFileSync } from "node:child_process";
import { analyzeCommits } from "@semantic-release/commit-analyzer";
import { generateNotes } from "@semantic-release/release-notes-generator";
import { Schema } from "effect";
import semver from "semver";

const preset = { preset: "conventionalcommits" };
const bump = Schema.decodeUnknownSync(Schema.NullOr(Schema.Literals(["major", "minor", "patch"])));
const stable = /^v\d+\.\d+\.\d+$/;

export async function plan(directory: string, repository: string, gitTag: string, gitHead: string) {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim();
  const version = gitTag.slice(1);
  if (!stable.test(gitTag) || !semver.valid(version)) throw new Error(`Expected a stable tag: ${gitTag}`);

  for (const tag of git("tag", "--list").split("\n")) {
    if (stable.test(tag) && semver.gt(tag, version)) {
      throw new Error(`Reconcile ${tag}: rerun failed jobs in the original release run`);
    }
  }

  git("merge-base", "--is-ancestor", gitHead, "origin/main");
  const base = git("rev-parse", `refs/tags/${gitTag}^{commit}`);
  const common = git("merge-base", base, gitHead);
  if (common === gitHead) return;
  if (common !== base) throw new Error("Release and candidate histories diverged");

  const fields = git("log", "-z", "--format=%H%x00%cI%x00%B", `${base}..${gitHead}`).split("\0");
  const commits = [];
  for (let i = 0; i < fields.length - 1; i += 3) {
    commits.push({ hash: fields[i], committerDate: new Date(fields[i + 1]), message: fields[i + 2].trim() });
  }
  const context = {
    commits,
    cwd: import.meta.dirname,
    logger: { log() {} },
    lastRelease: { gitTag, version },
    options: { repositoryUrl: `https://github.com/${repository}` },
  };
  const type = bump(await analyzeCommits(preset, context));
  if (!type) return;
  const next = semver.inc(version, type);
  if (!next) throw new Error(`Cannot increment ${version}`);
  const nextRelease = { gitTag: `v${next}`, gitHead, version: next };
  const notes = await generateNotes(preset, { ...context, nextRelease });
  return { version: next, notes };
}
