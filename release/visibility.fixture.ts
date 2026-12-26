import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mock } from "node:test";
import timers from "node:timers/promises";

const { GITHUB_SHA: sha, DIGEST: hash, SCENARIO: scenario } = process.env;
const repository = process.env.GITHUB_REPOSITORY;
let elapsed = 0;
let created = scenario === "complete";
let verified = false;
const log = (event: string) => appendFileSync("events", `${event}\n`);

mock.method(timers, "setTimeout", async (ms: number) => {
  elapsed += ms;
  log(`wait ${elapsed}`);
  if (elapsed > 600_000) throw new Error("Unbounded wait");
});

globalThis.fetch = async (url) => {
  if (scenario === "workspace") {
    const path = String(url).includes("/attestations/")
      ? "-/npm/v1/attestations/react-json-logic@2.0.0"
      : "react-json-logic";
    assert.equal(url, `https://registry.npmjs.org/${path}`);
  }
  if (String(url).includes("/attestations/")) {
    return Response.json({ attestations: [{ predicateType: "https://slsa.dev/provenance/v1", bundle: {} }] });
  }
  if (scenario?.startsWith("tag-") || scenario === "expired" || (scenario === "npm" && elapsed < 76_000)) {
    return Response.json({ "dist-tags": { latest: "1.0.7" }, versions: {} });
  }
  const integrity = "sha512-" + Buffer.from(hash ?? "", "hex").toString("base64");
  return Response.json({
    "dist-tags": { latest: "2.0.0" },
    versions: { "2.0.0": { dist: { integrity: scenario === "digest" ? "wrong" : integrity } } },
  });
};

const exec = childProcess.execFileSync;
mock.method(childProcess, "execFileSync", (program: string, args: string[]) => {
  if (program === "tar") return exec(program, args, { encoding: "utf8" });
  if (program !== "gh") throw new Error(`Unexpected program ${program}`);
  const command = args.slice(0, 2).join(" ");
  switch (command) {
    case `api repos/${repository}/commits/${sha}`:
      return "true";
    case `api repos/${repository}/git/matching-refs/tags/v2.0.0`:
      return scenario === "tag-existing" ? "refs/tags/v2.0.0" : "";
    case `api repos/${repository}/git/ref/heads/main`:
      return scenario === "tag-new" ? sha : "c".repeat(40);
    case `api repos/${repository}/git/refs`:
      log("reserve");
      return "";
    case `api repos/${repository}/commits/tags/v2.0.0`:
      return sha;
    case `api repos/${repository}/releases/latest`:
      if (created && scenario === "latest" && elapsed === 0) return "v1.0.7";
      return created ? "v2.0.0" : "v1.0.7";
    case "attestation verify": {
      if (scenario === "signer") throw new Error("Wrong signer");
      const workflow = {
        repository: `https://github.com/${repository}`,
        ref: "refs/heads/main",
        path: scenario === "workspace" ? ".github/workflows/ci.yml" : ".github/workflows/release.yml",
      };
      const buildDefinition = {
        externalParameters: { workflow },
        resolvedDependencies: [{ digest: { gitCommit: sha } }],
      };
      const statement = { subject: [{ digest: { sha512: hash } }], predicate: { buildDefinition } };
      return JSON.stringify([{ verificationResult: { statement } }]);
    }
    case "release create":
      log("create");
      created = true;
      return "";
    case "release verify":
      log("verify");
      if (scenario === "signature")
        throw Object.assign(new Error("Invalid release signature"), {
          status: 1,
          stderr: "failed to verify attestations for tag v2.0.0: invalid signature",
        });
      if (scenario === "missing" || (!verified && scenario === "github")) {
        verified = true;
        const stderr =
          scenario === "missing"
            ? "no attestations found for release v2.0.0 in library\n"
            : `no attestations for tag v2.0.0 (sha1:${sha})\n`;
        throw Object.assign(new Error(stderr), { status: 1, stderr });
      }
      return "";
    default:
      throw new Error(`Unexpected gh command ${command}`);
  }
});
syncBuiltinESMExports();
