import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

type Grant = {
  repo: string; repositoryId: number; track: string; workflow: string; event: string;
  signer: string; operation: string; target: string; targetId: number; path: string;
};

export function trackPolicy(env: NodeJS.ProcessEnv, read: (path: string) => Buffer) {
  const { GITHUB_REPOSITORY: repo, GITHUB_REPOSITORY_ID: id, GITHUB_WORKFLOW_REF: caller } = env;
  assert(repo && /^[\w-]+\/[\w.-]+$/.test(repo) && id && /^[1-9]\d*$/.test(id));
  const [owner, tool] = repo.split("/");
  const bundled = readFileSync(new URL("./authority.json", import.meta.url));
  const local = owner.toLowerCase() === "uinaf" ||
    JSON.parse(bundled.toString()).grants.some((g: Grant) => g.repo === repo);
  let bytes = bundled;
  let targetId = "";
  if (!local) {
    assert(tool.toLowerCase() !== ".github", "Projects cannot grant themselves publication rights");
    const policy = JSON.parse(read(`repos/${owner}/.github/contents/release/authority.json?ref=main`).toString());
    assert(policy.version === 1 && Array.isArray(policy.grants));
    const grants: Grant[] = policy.grants.filter((g: Grant) => g.repo === repo && g.track === "stable");
    const operations = new Set(grants.map(g => g.operation));
    assert(operations.size === grants.length && operations.has("publish") !== operations.has("empty"));
    for (const g of grants) {
      assert(Number.isSafeInteger(g.repositoryId) && String(g.repositoryId) === id);
      // One track has one trigger. Casks need sign-app, which runs on pushes only.
      assert.equal(g.event, grants[0].event, "All grants of a track need the same event");
      assert(g.event === "push" || (g.event === "workflow_dispatch" && g.operation !== "cask"));
      assert(/^[\w-]+\.yml$/.test(g.workflow));
      const workflow: string = `${repo}/.github/workflows/${g.workflow}`;
      assert.equal(caller, `${workflow}@refs/heads/main`);
      assert(["publish", "empty", "formula", "cask", "npm"].includes(g.operation));
      assert.equal(g.signer, g.operation === "npm" ? "uinaf/.github/.github/workflows/publish-npm.yml"
        : g.operation === "empty" ? "" : workflow);
      if (g.operation === "formula" || g.operation === "cask") {
        assert.equal(g.target, `${owner}/homebrew-tap`);
        assert.equal(g.path, `${g.operation === "cask" ? "Casks" : "Formula"}/${tool}.rb`);
        assert(Number.isSafeInteger(g.targetId) && g.targetId > 0);
        assert(!targetId || targetId === String(g.targetId));
        targetId = String(g.targetId);
      }
    }
    bytes = Buffer.from(JSON.stringify({ version: 1, grants }));
  }
  const pin = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  if (local) assert.equal(pin, env.POLICY);
  if (env.EXPECTED_POLICY !== undefined && (!local || env.EXPECTED_POLICY)) {
    assert.equal(pin, env.EXPECTED_POLICY, "Release grants changed");
  }
  return { bytes, pin, targetId };
}

export function readOwner(path: string) {
  return execFileSync("gh", ["api", "--hostname", "github.com", "-H", "Accept: application/vnd.github.raw+json", path]);
}

if (import.meta.main) {
  const { bytes, pin, targetId } = trackPolicy(process.env, readOwner);
  assert(process.env.GITHUB_OUTPUT && process.env.GITHUB_ENV);
  const path = process.argv[2] ?? "authority.json";
  if (existsSync(path)) assert.deepEqual(readFileSync(path), bytes, "Retained policy differs");
  else writeFileSync(path, bytes, { flag: "wx" });
  appendFileSync(process.env.GITHUB_OUTPUT, `pin=${pin}\ntarget-id=${targetId}\n`);
  appendFileSync(process.env.GITHUB_ENV, `POLICY=${pin}\n`);
}
