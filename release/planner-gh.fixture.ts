#!/usr/bin/env node
import assert from "node:assert/strict";
import { copyFileSync, writeFileSync } from "node:fs";

const { GITHUB_REPOSITORY: repo, BASE: tag, BASE_SHA: sha, FAULT: fault } = process.env;
const args = process.argv.slice(2);
if (process.argv[1].endsWith("/date")) {
  assert.deepEqual(args, ["-u", "+%Y-%m-%d"]);
  assert(process.env.HEADER_DATE);
  console.log(process.env.HEADER_DATE);
} else if (args[0] === "release" && args[1] === "download") {
  assert(process.env.WAX_ARCHIVE);
  assert.equal(args[4], "uinaf/wax");
  assert.match(args[6], /^wax-\d+\.\d+\.\d+-linux-x64\.tar\.gz$/);
  copyFileSync(process.env.WAX_ARCHIVE, args[6]);
} else if (args[1] === "verify-asset" || args[0] === "attestation") {
  assert(args.includes("uinaf/wax"));
} else if (args[0] === "release") {
  assert.deepEqual(args, ["release", "verify", tag, "-R", repo]);
  if (fault === "unsigned") process.exit(1);
  assert(tag);
  writeFileSync("verified", tag);
} else if (args[5] === "-H") {
  assert.deepEqual(args, ["api", "--hostname", "github.com", "--method", "GET", "-H",
    "Accept: application/vnd.github.raw+json", `repos/${repo}/contents/wax.json?ref=${process.env.GITHUB_SHA}`]);
  assert(process.env.CONFIG);
  process.stdout.write(process.env.CONFIG + (fault === "changed-config" ? "\n" : ""));
} else {
  const path = args.at(-1);
  assert.deepEqual(args, ["api", "--hostname", "github.com", "--method", "GET", path]);
  if (process.env.EXPECTED_TAP && process.env.GITHUB_EVENT_NAME === "workflow_dispatch" && path === "repos/uinaf/wax-canary") {
    console.log(JSON.stringify({
      full_name: fault === "source-name" ? "other/wax-canary" : "uinaf/wax-canary",
      id: fault === "source-id" ? 1 : 1514157219,
    }));
  } else if (process.env.EXPECTED_TAP) {
    assert.equal(path, `repos/${process.env.EXPECTED_TAP}`);
    console.log(JSON.stringify({
      full_name: fault === "tap-name" ? "other/homebrew-tap" : process.env.EXPECTED_TAP,
      id: Number(process.env.TAP_ID),
    }));
  } else if (path === `repos/${repo}`) {
    console.log(JSON.stringify({ full_name: repo, id: fault === "wrong-id" ? 1 : 1328675674 }));
  } else if (path === `repos/${repo}/releases/latest`) {
    console.log(JSON.stringify({ tag_name: tag, immutable: fault !== "mutable", draft: false, prerelease: false }));
  } else {
    assert.equal(path, `repos/${repo}/commits/tags/${tag}`);
    console.log(JSON.stringify({ sha: fault === "wrong-tag" ? "a".repeat(40) : sha }));
  }
}
