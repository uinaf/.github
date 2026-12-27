import { execFileSync } from "node:child_process";
import { analyzeCommits } from "@semantic-release/commit-analyzer";
import { generateNotes } from "@semantic-release/release-notes-generator";
import semver from "semver";

const angular = new Set(["uinaf/design", "uinaf/workspace-kit", "uinaf/agent-plugin-stuff"]);
const stable = /^v\d+\.\d+\.\d+$/;

export function gitEnv(directory: string) {
  return {
    PATH: process.env.PATH, HOME: directory, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_DATE: "2025-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2025-01-01T00:00:00Z", TZ: "UTC", LC_ALL: "C",
  };
}

export async function plan(
  directory: string,
  repository: string,
  gitTag: string,
  gitHead: string,
  policy: "semver" | "cli" = "semver",
  attempt = "1",
) {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, env: gitEnv(directory), encoding: "utf8" }).trim();
  const version = gitTag.slice(1);
  if (!stable.test(gitTag) || !semver.valid(version)) throw new Error(`Expected a stable tag: ${gitTag}`);

  for (const tag of git("tag", "--list").split("\n")) {
    if (stable.test(tag) && semver.gt(tag, version)) {
      throw new Error(`Reconcile ${tag}: inspect the original run, tag and release before retrying`);
    }
  }

  git("merge-base", "--is-ancestor", gitHead, "origin/main");
  const base = git("rev-parse", `refs/tags/${gitTag}^{commit}`);
  const common = git("merge-base", base, gitHead);
  if (common === gitHead) {
    if (attempt !== "1" && git("tag", "--points-at", gitHead).split("\n").some(tag => stable.test(tag))) {
      const guide = repository === "uinaf/.github" ? "recover-a-workflow-release"
        : policy === "cli" ? "inspect-a-published-cli-release" : "release-an-npm-package";
      throw new Error(`Already tagged: use the original artifacts for inspection. See https://github.com/uinaf/.github#${guide}`);
    }
    return;
  }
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
  const preset = { preset: policy === "semver" && angular.has(repository) ? "angular" : "conventionalcommits" };
  const app = policy === "cli" && repository === "uinaf/slopwake";
  const rules = app
    ? { ...preset, releaseRules: [{ breaking: true, release: "major" }, { type: "refactor", release: "patch" }] }
    : preset;
  const type = await analyzeCommits(rules, {
    ...context,
    commits: commits.filter(({ message }) => !/\[skip\s+release]|\[release\s+skip]/i.test(message)),
  });
  if (type === null) return;
  if (type !== "patch" && type !== "minor" && type !== "major") throw new Error("Invalid release type");
  const early = policy === "cli" && !app && semver.major(version) === 0;
  const next = semver.inc(version, early && type === "major" ? "minor" : type);
  if (!next) throw new Error(`Cannot increment ${version}`);
  const nextRelease = { gitTag: `v${next}`, gitHead, version: next };
  const notes = await generateNotes(preset, { ...context, nextRelease });
  return { version: next, notes };
}
